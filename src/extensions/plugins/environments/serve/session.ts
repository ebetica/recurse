// Everything `serve` holds for one server: its tunnel, unacknowledged frames,
// channels and daemons. A tunnel reaches only its own server's session; this
// is bookkeeping, not isolation: servers on one environment share its OS user, so
// their agents can reach each other's files and processes.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lstat, mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { AsyncMutex } from "../storage";
import {
  encodeFrame,
  Kind,
  packJson,
  ResendBuffer,
  unpackJson,
  type TunnelFrame,
  type Welcome,
} from "../index";
import { AgentDaemon, type CommandRecord } from "./daemon";
import { ID_PATTERN, writePrivate, type EnvironmentStore } from "./store";

const STOP_AFTER_MS = 24 * 60 * 60 * 1000;
const MAX_RECORDS = 500;
const CALL_TIMEOUT_MS = 60_000;
const MAX_CALLS = 64;
const STOP_GRACE_MS = 5000;
const WORKTREE_TOOL = fileURLToPath(
  new URL("../../../../../tools/worktree.ts", import.meta.url),
);
const MAX_LIVE = 100_000;
const SWEEP_LATE_MS = 10_000;
const SWEEP_MARGIN_MS = 40_000;

interface Arrival {
  at: number;
  link: string;
  /** It may have waited while this environment was paused. */
  late: boolean;
}

export interface TunnelLink {
  send(data: Uint8Array): void;
  close(): void;
}

interface SessionContext {
  retire(path: string, root: string): boolean;
  store: EnvironmentStore;
  now: () => number;
  version: Omit<Welcome, "resumed" | "received">;
  /** The environment daemons start with, without the environment token. */
  env: Record<string, string>;
  /** The loopback port agents' Recurse tools call. */
  agentPort: () => number;
  /** Remember which server and agent a per-agent token belongs to. */
  registerToken: (token: string, server: string, agent: string) => void;
  /** Drop the agent's per-agent token. */
  forgetToken: (server: string, agent: string) => void;
}

export class ServerSession {
  #nonce = "";
  #linkId = "";
  #out = new ResendBuffer();
  #link: TunnelLink | null = null;
  #channels = new Map<number, AgentDaemon>();
  #daemons = new Map<string, AgentDaemon>();
  #records: CommandRecord[] = [];
  #calls = new Map<number, (response: Response) => void>();
  #nextCall = 1;
  readonly #saving = new AsyncMutex();
  readonly #queue = new AsyncMutex();
  disconnectedAt: number | null = null;
  revoked = false;

  constructor(
    readonly id: string,
    readonly context: SessionContext,
  ) {}

  owns(link: TunnelLink): boolean {
    return this.#link === link;
  }

  /** A new tunnel for this server; the old one, if any, is closed. */
  attach(link: TunnelLink, nonce: string, received: number): void {
    const old = this.#link;
    this.#link = link;
    old?.close();
    this.disconnectedAt = null;
    const resumed = nonce === this.#nonce;
    if (!resumed) this.#fresh(nonce);
    this.#linkId = randomBytes(16).toString("hex");
    const welcome: Welcome = {
      ...this.context.version,
      resumed,
      received: this.#out.received,
      agents: join(this.context.store.serverDir(this.id), "agents"),
      data: this.#data,
      link: this.#linkId,
    };
    link.send(
      encodeFrame({
        kind: Kind.welcome,
        seq: 0,
        ack: 0,
        channel: 0,
        body: packJson(welcome),
      }),
    );
    for (const frame of this.#out.pending(resumed ? received : 0))
      this.#write(frame);
    this.#release();
    void this.context.store.recordContact(this.id, this.context.now());
  }

  detach(link: TunnelLink): void {
    if (this.#link !== link) return;
    this.#link = null;
    this.disconnectedAt = this.context.now();
    void this.context.store.recordContact(this.id, this.disconnectedAt);
  }

  /** Stop every command of this server whose tunnel has been gone for 24 h. */
  sweep(): void {
    if (this.disconnectedAt === null || this.#daemons.size === 0) return;
    if (this.context.now() - this.disconnectedAt < STOP_AFTER_MS) return;
    void this.stopAll().catch(() => {});
  }

  async stopAll(): Promise<void> {
    await Promise.all(
      [...this.#daemons.values()].map((daemon) => daemon.stop()),
    );
  }

  /** The server was forgotten: stop its commands and close its tunnel. */
  async revoke(): Promise<void> {
    this.revoked = true;
    const link = this.#link;
    this.#fresh("");
    link?.close();
    await this.stopAll();
  }

  /** Forward an agent's call up the tunnel; 503 while the server is away. */
  async call(request: Request, agent: string): Promise<Response> {
    if (this.#link === null)
      return Response.json({ detail: "server not connected" }, { status: 503 });
    if (this.#calls.size >= MAX_CALLS)
      return Response.json({ detail: "too many calls" }, { status: 429 });
    const url = new URL(request.url);
    if (url.pathname.startsWith("//"))
      return Response.json({ detail: "bad path" }, { status: 400 });
    const headers: Record<string, string> = {};
    for (const [name, value] of request.headers)
      if (
        /^(content-type|accept|x-loopback-token|x-recurse-agent|x-recurse-bundled-tool)$/u.test(
          name,
        )
      )
        headers[name] = value;
    const body = new Uint8Array(await request.arrayBuffer());
    const call = this.#nextCall++;
    const answer = new Promise<Response>((resolve) => {
      const timer = setTimeout(() => {
        this.#calls.delete(call);
        resolve(
          Response.json({ detail: "server did not answer" }, { status: 504 }),
        );
      }, CALL_TIMEOUT_MS);
      this.#calls.set(call, (response) => {
        clearTimeout(timer);
        resolve(response);
      });
    });
    this.#send(
      Kind.httpRequest,
      call,
      packJson(
        {
          method: request.method,
          path: url.pathname + url.search,
          headers,
          agent,
        },
        body,
      ),
    );
    return await answer;
  }

  /** A frame from this server's tunnel, handled in arrival order. */
  receive(frame: TunnelFrame, late: boolean): void {
    this.#out.acknowledge(frame.ack);
    this.#release();
    if (frame.seq === 0) return;
    const order = this.#out.accept(frame.seq);
    if (order === "gap") this.#link?.close();
    if (order !== "next") return;
    const arrived = { at: Date.now(), link: this.#linkId, late };
    void this.#queue.run(() => this.#handle(frame, arrived)).catch(() => {});
  }

  async #handle(frame: TunnelFrame, arrived: Arrival): Promise<void> {
    switch (frame.kind) {
      case Kind.open:
        await this.#open(frame.channel, unpackJson(frame.body).json);
        return;
      case Kind.data:
        this.#channels.get(frame.channel)?.write(frame.body);
        return;
      case Kind.close: {
        const daemon = this.#channels.get(frame.channel);
        this.#channels.delete(frame.channel);
        daemon?.stop();
        return;
      }
      case Kind.httpResponse: {
        const { json, payload } = unpackJson(frame.body);
        const resolve = this.#calls.get(frame.channel);
        this.#calls.delete(frame.channel);
        resolve?.(
          new Response(payload, {
            status: Number(json.status),
            headers: json.headers as Record<string, string>,
          }),
        );
        return;
      }
      case Kind.control:
        await this.#control(
          frame.channel,
          unpackJson(frame.body).json,
          arrived,
        );
        return;
    }
  }

  /** Answer a ping or anything numbered with an acknowledgement. */
  acknowledge(): void {
    this.#write({
      kind: Kind.ping,
      seq: 0,
      ack: 0,
      channel: 0,
      body: new Uint8Array(0),
    });
  }

  /** Stop this server's commands, retire its folders and forget it. */
  async forget(): Promise<void> {
    const { store } = this.context;
    this.context.retire(store.serverDir(this.id), store.trash);
    await this.revoke();
  }

  #fresh(nonce: string): void {
    this.#nonce = nonce;
    this.#out = new ResendBuffer();
    this.#release();
    for (const daemon of this.#channels.values()) daemon.detach();
    this.#channels.clear();
    const calls = [...this.#calls.values()];
    this.#calls.clear();
    for (const resolve of calls)
      resolve(
        Response.json({ detail: "server not connected" }, { status: 503 }),
      );
  }

  async #open(channel: number, json: Record<string, unknown>): Promise<void> {
    const agent = String(json.agent);
    if (!ID_PATTERN.test(agent)) {
      this.#send(Kind.close, channel, new Uint8Array(0));
      return;
    }
    const { store } = this.context;
    if (this.revoked || (await store.serverSecret(this.id)) === null) {
      this.#send(Kind.close, channel, new Uint8Array(0));
      return;
    }
    const dir = store.agentDir(this.id, agent);
    for (const [other, daemon] of this.#channels)
      if (daemon === this.#daemons.get(agent)) this.#channels.delete(other);
    let daemon = this.#daemons.get(agent);
    if (daemon === undefined || daemon.exited) {
      await mkdir(join(dir, "tmp"), { recursive: true, mode: 0o700 });
      await mkdir(this.#data, { recursive: true, mode: 0o700 });
      const started: AgentDaemon = new AgentDaemon({
        agent,
        cwd: dir,
        // The folder, never the token: Recurse tools find .recurse/server.json there.
        env: { ...this.context.env, RECURSE_ENVIRONMENT_AGENT_DIR: dir },
        now: this.context.now,
        onCommand: (record) => this.#record(record),
        onExit: () => {
          if (this.#daemons.get(agent) === started) this.#daemons.delete(agent);
          for (const [number, owner] of this.#channels)
            if (owner === started) {
              this.#channels.delete(number);
              this.#send(Kind.close, number, new Uint8Array(0));
            }
        },
      });
      daemon = started;
      this.#daemons.set(agent, daemon);
    }
    this.#channels.set(channel, daemon);
    daemon.attach((frame) => {
      if (this.#channels.get(channel) !== daemon) return;
      this.#send(Kind.data, channel, frame);
      if (this.#out.overflowing) daemon.hold(true);
    });
    if (typeof json.token === "string" && json.token !== "") {
      this.context.registerToken(json.token, this.id, agent);
      await mkdir(join(dir, ".recurse"), { recursive: true, mode: 0o700 });
      await writePrivate(
        join(dir, ".recurse", "server.json"),
        JSON.stringify({ port: this.context.agentPort(), token: json.token }),
      );
    }
  }

  async #control(
    channel: number,
    json: Record<string, unknown>,
    arrived: Arrival,
  ): Promise<void> {
    if (json.op === "forget") {
      this.#send(Kind.control, channel, packJson({}));
      await this.forget();
      return;
    }
    if (json.op === "stop") {
      const stopped = await this.#stopGroup(json.pgid, json.agent);
      this.#send(Kind.control, channel, packJson({ stopped }));
      return;
    }
    if (json.op === "worktrees") {
      const started = await this.#sweepWorktrees(json, arrived);
      this.#send(Kind.control, channel, packJson({ started }));
      return;
    }
    if (json.op === "reap" || json.op === "live") {
      const reply =
        json.op === "reap"
          ? await this.#reap([String(json.agent)])
          : await this.#keepOnly(json, arrived);
      this.#send(Kind.control, channel, packJson(reply));
      return;
    }
    const reply =
      json.op === "commands"
        ? { commands: this.#records }
        : { error: `unknown control ${String(json.op)}` };
    this.#send(Kind.control, channel, packJson(reply));
  }

  /**
   * Stop a group a restarted server left behind (TERM, then KILL after 5 s),
   * only if it is a running command of this server's; else report false.
   */
  async #stopGroup(pgid: unknown, agent: unknown): Promise<boolean> {
    if (!Number.isInteger(pgid) || (pgid as number) <= 1) return false;
    const owned = this.#records.some(
      (record) =>
        record.pid === pgid &&
        record.endedAt === null &&
        (agent === undefined || record.agent === agent),
    );
    if (!owned) return false;
    const signal = (name: NodeJS.Signals | 0) => {
      try {
        process.kill(-(pgid as number), name);
        return true;
      } catch {
        return false;
      }
    };
    if (!signal("SIGTERM")) return true;
    const deadline = this.context.now() + STOP_GRACE_MS;
    while (this.context.now() < deadline && signal(0))
      await new Promise((resolve) => setTimeout(resolve, 100));
    signal("SIGKILL");
    return true;
  }

  /** This server's data folder, used when the environment is its default one. */
  get #data(): string {
    return join(this.context.store.serverDir(this.id), "data");
  }

  /** Where this server's retired agent folders wait for the minute sweep. */
  get trash(): string {
    return join(this.context.store.serverDir(this.id), ".trash");
  }

  /** Stop each agent's commands, drop its token and retire its folder, plus
   * its mirrored conversation folder and cleared-history archives in this
   * server's data folder (home's copies of a deleted agent's history). */
  async #reap(
    agents: string[],
    old: (path: string) => Promise<boolean> = async () => true,
  ): Promise<{ retired: string[] }> {
    const retired: string[] = [];
    const archives = join(this.#data, "agent-archive");
    const archived = await readdir(archives).catch(() => [] as string[]);
    for (const agent of agents) {
      if (!ID_PATTERN.test(agent)) continue;
      const folder = this.context.store.agentDir(this.id, agent);
      const history = join(this.#data, "conversations", agent);
      if (!(await old(folder)) || !(await old(history))) continue;
      const daemon = this.#daemons.get(agent);
      this.#daemons.delete(agent);
      for (const [number, owner] of this.#channels)
        if (owner === daemon) this.#channels.delete(number);
      await daemon?.stop();
      this.context.forgetToken(this.id, agent);
      try {
        this.context.retire(history, this.trash);
        for (const name of archived)
          if (
            name.startsWith(`${agent}.clear-`) &&
            (await old(join(archives, name)))
          )
            this.context.retire(join(archives, name), this.trash);
      } catch {
        // The next reap or connection retries this agent's history.
      }
      if (this.context.retire(folder, this.trash)) retired.push(agent);
    }
    return { retired };
  }

  /** Sweep this server's worktrees here; false if malformed, from an earlier
   * tunnel or late. Membership counts as read a margin before arrival, on this
   * environment's clock (as holder times are). */
  async #sweepWorktrees(
    json: Record<string, unknown>,
    arrived: Arrival,
  ): Promise<boolean> {
    const { conversations, link } = json;
    if (
      arrived.late ||
      link !== arrived.link ||
      Date.now() - arrived.at > SWEEP_LATE_MS
    )
      return false;
    if (
      !Array.isArray(conversations) ||
      conversations.length > MAX_LIVE ||
      !conversations.every(
        (row) =>
          typeof row?.id === "string" &&
          (row.workdir === undefined || typeof row.workdir === "string"),
      )
    )
      return false;
    const observedAt = (arrived.at - SWEEP_MARGIN_MS) / 1000;
    const markers = join(this.#data, "worktrees", ".markers");
    await mkdir(markers, { recursive: true, mode: 0o700 });
    const file = join(markers, ".membership.json");
    await writePrivate(
      file,
      JSON.stringify({
        observed_at: observedAt,
        complete: true,
        conversations,
      }),
    );
    const child = spawn(
      process.execPath,
      [WORKTREE_TOOL, "--root", this.#data, "sweep"],
      {
        detached: true,
        stdio: "ignore",
        env: { ...this.context.env, WORKTREE_MEMBERSHIP_FILE: file },
      },
    );
    child.on("error", () => {});
    child.unref();
    return true;
  }

  /** Reap unlisted agents with a folder or mirrored history here; refused
   * (null) from an earlier tunnel or late. The list counts as read a margin
   * before arrival, and a folder changed since is kept (a newer agent's). */
  async #keepOnly(
    json: Record<string, unknown>,
    arrived: Arrival,
  ): Promise<{ retired: string[] } | { retired: null }> {
    const { agents: live, link } = json;
    if (
      !Array.isArray(live) ||
      arrived.late ||
      link !== arrived.link ||
      Date.now() - arrived.at > SWEEP_LATE_MS
    )
      return { retired: null };
    const observedAt =
      this.context.now() - (Date.now() - arrived.at) - SWEEP_MARGIN_MS;
    const old = async (path: string) => {
      try {
        const info = await lstat(path);
        return info.mtimeMs <= observedAt && info.ctimeMs <= observedAt;
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === "ENOENT";
      }
    };
    const keep = new Set(live.map(String));
    const list = (dir: string) => readdir(dir).catch(() => [] as string[]);
    const names = new Set([
      ...(await list(join(this.context.store.serverDir(this.id), "agents"))),
      ...(await list(join(this.#data, "conversations"))),
    ]);
    return await this.#reap(
      [...names].filter((name) => !keep.has(name)),
      old,
    );
  }

  #record(record: CommandRecord): void {
    if (!this.#records.includes(record)) this.#records.push(record);
    while (this.#records.length > MAX_RECORDS) {
      const finished = this.#records.findIndex((item) => item.endedAt !== null);
      if (finished === -1) break;
      this.#records.splice(finished, 1);
    }
    const snapshot = [...this.#records];
    void this.#saving
      .run(() => this.context.store.writeCommands(this.id, snapshot))
      .catch(() => {});
  }

  #send(kind: number, channel: number, body: Uint8Array): void {
    this.#write(this.#out.number(kind, channel, body));
  }

  /** Read again from the held daemons once the server has caught up. */
  #release(): void {
    if (this.#out.overflowing) return;
    for (const daemon of this.#daemons.values()) daemon.hold(false);
  }

  #write(frame: TunnelFrame): void {
    this.#link?.send(encodeFrame({ ...frame, ack: this.#out.received }));
  }
}
