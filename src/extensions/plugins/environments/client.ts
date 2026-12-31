// The server's end of one environment tunnel: it dials `./recurse serve` with the
// environment token and this server's secret, checks versions, redials with
// backoff (1 s doubling to 30 s), resumes numbered frames after a drop, and
// answers the agents' own calls that come back up.
import { randomUUID } from "node:crypto";
import {
  decodeFrame,
  encodeFrame,
  HEARTBEAT_MS,
  incompatibility,
  Kind,
  MAX_HTTP_BODY,
  packJson,
  ResendBuffer,
  SILENCE_MS,
  TUNNEL_PATH,
  unpackJson,
  type TunnelFrame,
  type Welcome,
} from "./protocol";

import { parsePiEnvFrame } from "./pi_env_frames";
import { TunnelConnection, type ChannelTransport } from "./tunnel_connection";
import {
  DialError,
  dialWebSocket,
  orLegacyPath,
  parseAddress,
  type EnvironmentAddress,
  type WebSocketLink,
} from "./ws_client";

const FIRST_BACKOFF_MS = 1000;
const CONTROL_TIMEOUT_MS = 60_000;
const MAX_PATH = 4096;

/** What is wrong with the folders an environment reports, or null: each must be
 * an absolute path of at most 4096 characters without control characters. */
function unsafePaths(welcome: Welcome): string | null {
  const paths = {
    "data folder": welcome.data,
    "agents folder": welcome.agents,
    "install folder": welcome.install?.root,
  };
  for (const [name, path] of Object.entries(paths)) {
    const bad =
      typeof path !== "string" ||
      !path.startsWith("/") ||
      path.length > MAX_PATH ||
      /[\u0000-\u001f\u007f]/u.test(path);
    if (bad)
      return `an unusable ${name}: it must be an absolute path of at most ${MAX_PATH} characters without control characters`;
  }
  return null;
}
/** The only headers of an agent's call the server reads. */
const FORWARDED_HEADERS = new Set([
  "content-type",
  "accept",
  "x-loopback-token",
  "x-recurse-agent",
  "x-recurse-bundled-tool",
]);

class HttpStatus extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}
const MAX_BACKOFF_MS = 30_000;

type EnvironmentState =
  | { state: "connecting" }
  | { state: "connected"; welcome: Welcome }
  | { state: "disconnected"; reason: string }
  | { state: "refused"; reason: string };

interface EnvironmentClientOptions {
  label: string;
  /** `https://host:port#sha256=HEX`, or `http://` on loopback. */
  address: string;
  /** Needed only until this server's first tunnel opens. */
  token?: string;
  serverId: string;
  serverSecret: string;
  signal?: AbortSignal;
  /** Answers an agent's call forwarded by the environment `label` (this tunnel). */
  onRequest?: (request: Request, label: string) => Promise<Response>;
  onState?: (state: EnvironmentState) => void;
  /** How long a control waits for the environment's answer (default 60 s). */
  controlTimeoutMs?: number;
  /** Each time a tunnel opens, after what was in flight is resent. */
  onConnected?: () => void;
}

export class EnvironmentClient implements ChannelTransport {
  #options: EnvironmentClientOptions;
  #address: EnvironmentAddress;
  #session = randomUUID();
  #out = new ResendBuffer();
  #link: WebSocketLink | null = null;
  #ready = false;
  #stopped = false;
  #backoff = FIRST_BACKOFF_MS;
  #lastSeen = Date.now();
  #ackDue = false;
  /** The environment token, dropped after the first welcome: the secret suffices then. */
  #token: string | null;
  /** The session the environment last welcomed; a fresh welcome for it means the environment lost it. */
  #welcomed = "";
  #heartbeat: ReturnType<typeof setInterval> | undefined;
  #redial: ReturnType<typeof setTimeout> | undefined;
  #nextChannel = 1;
  #channels = new Map<number, TunnelConnection>();
  #connections = new Map<string, TunnelConnection>();
  #controls = new Map<number, (json: Record<string, unknown>) => void>();
  state: EnvironmentState = { state: "connecting" };
  #final: EnvironmentState | null = null;

  readonly pairing: string;

  constructor(options: EnvironmentClientOptions) {
    this.pairing = new Bun.CryptoHasher("sha256")
      .update("recurse shell pairing:")
      .update(options.serverSecret)
      .digest("hex");
    this.#options = options;
    this.#token = options.token ?? null;
    this.#address = parseAddress(options.address);
  }

  start(): void {
    if (this.#stopped) return;
    this.#heartbeat = setInterval(() => this.#beat(), HEARTBEAT_MS);
    void this.#dial();
  }

  /** The agent's pi-env connection on this environment; `token` is its per-agent
   * token. A new token replaces a connection opened without it (or with an
   * older one), so the environment always gets it; the old one is closed. */
  connection(agent: string, token?: string): TunnelConnection {
    let connection = this.#connections.get(agent);
    if (
      connection !== undefined &&
      token !== undefined &&
      connection.token !== token
    ) {
      connection.close();
      connection = undefined;
    }
    if (connection === undefined) {
      connection = new TunnelConnection(agent, token, this);
      this.#connections.set(agent, connection);
    }
    return connection;
  }

  /** Detach the agent's connection, cancelling its pending requests. */
  release(agent: string): void {
    this.#connections.get(agent)?.close();
    this.#connections.delete(agent);
  }

  /** This server's commands on the environment, with exit codes once known. */
  async commands(): Promise<Record<string, unknown>[]> {
    const reply = await this.#control({ op: "commands" });
    return reply.commands as Record<string, unknown>[];
  }

  /** Stop the agent's commands, drop its token and retire its folder there. */
  async reap(agent: string): Promise<void> {
    await this.#control({ op: "reap", agent });
  }

  /** Stop a group this server left running there; false when it isn't one of its commands. */
  async stopGroup(pgid: number, agent?: string): Promise<boolean> {
    return (await this.#control({ op: "stop", pgid, agent })).stopped === true;
  }

  /** Reap every agent of this server there not named in `agents` and not
   * changed since shortly before the list arrived; only on the current
   * tunnel. False when refused or not connected. */
  async keepOnly(agents: string[]): Promise<boolean> {
    const state = this.state;
    if (state.state !== "connected" || !state.welcome.link) return false;
    const reply = await this.#control({
      op: "live",
      agents,
      link: state.welcome.link,
    });
    return Array.isArray(reply.retired);
  }

  /** Start a sweep of the worktrees in this server's data folder there,
   * keeping what live `conversations` hold; only on the current tunnel. */
  async sweepWorktrees(
    conversations: { id: string; workdir?: string }[],
    signal?: AbortSignal,
  ): Promise<boolean> {
    const state = this.state;
    if (!this.#ready || state.state !== "connected" || !state.welcome.link)
      return false;
    const reply = await this.#control(
      {
        op: "worktrees",
        conversations,
        link: state.welcome.link,
      },
      signal,
    );
    return reply.started === true;
  }

  /** Stop this server's commands and retire its folders on the environment. */
  async forget(signal?: AbortSignal): Promise<void> {
    await this.#control({ op: "forget" }, signal);
    this.close();
  }

  async shutdown() {
    try {
      if (!this.#ready) return;
      for (const connection of this.#connections.values())
        void connection.close();
      const until = Date.now() + 2000;
      while (this.#ready && this.#out.unacknowledged && Date.now() < until)
        await Bun.sleep(20);
    } finally {
      this.close();
    }
  }

  close(reason?: string): void {
    this.#stopped = true;
    // Nothing more is written to a closing tunnel.
    this.#ready = false;
    clearInterval(this.#heartbeat);
    clearTimeout(this.#redial);
    this.#link?.close();
    this.#reset("environment client closed");
    if (reason !== undefined) {
      this.#final = { state: "disconnected", reason };
      this.#setState(this.#final);
    }
  }

  open(connection: TunnelConnection): number {
    const channel = this.#nextChannel++;
    if (this.#stopped) {
      // A closed client fails new requests instead of holding them.
      queueMicrotask(() => connection.lose("environment client closed"));
      return channel;
    }
    this.#channels.set(channel, connection);
    this.#send(
      Kind.open,
      channel,
      packJson({ agent: connection.agent, token: connection.token }),
    );
    return channel;
  }

  send(channel: number, frame: Uint8Array): void {
    if (this.#channels.has(channel)) this.#send(Kind.data, channel, frame);
  }

  detach(channel: number): void {
    this.#channels.delete(channel);
  }

  stop(channel: number): void {
    if (this.#channels.delete(channel))
      this.#send(Kind.close, channel, new Uint8Array(0));
  }

  /** Send a control; `signal` or the control deadline stops waiting and
   * forgets the pending reply. */
  #control(
    json: Record<string, unknown>,
    caller?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const channel = this.#nextChannel++;
    if (this.#stopped)
      return Promise.reject(new Error("environment client closed"));
    if (caller?.aborted) return Promise.reject(new Error("control aborted"));
    const ms = this.#options.controlTimeoutMs ?? CONTROL_TIMEOUT_MS;
    const deadline = AbortSignal.timeout(ms);
    const signals = caller ? [caller, deadline] : [deadline];
    return new Promise((resolve, reject) => {
      const abort = () => {
        for (const signal of signals)
          signal.removeEventListener("abort", abort);
        this.#controls.delete(channel);
        reject(
          new Error(
            deadline.aborted
              ? `${this.#options.label} did not answer ${String(json.op)} within ${ms / 1000} s`
              : "control aborted",
          ),
        );
      };
      for (const signal of signals)
        signal.addEventListener("abort", abort, { once: true });
      this.#controls.set(channel, (reply) => {
        for (const signal of signals)
          signal.removeEventListener("abort", abort);
        if (typeof reply.error === "string") reject(new Error(reply.error));
        else resolve(reply);
      });
      this.#send(Kind.control, channel, packJson(json));
    });
  }

  #send(kind: number, channel: number, body: Uint8Array): void {
    const frame = this.#out.number(kind, channel, body);
    if (!this.#ready && this.#out.overflowing) {
      this.#reset(
        `${this.#options.label} buffered too much while disconnected`,
      );
      this.#link?.close();
      return;
    }
    if (this.#ready) this.#write(frame);
  }

  #write(frame: TunnelFrame): void {
    this.#ackDue = false;
    try {
      this.#link?.send(encodeFrame({ ...frame, ack: this.#out.received }));
    } catch {
      this.#failed();
    }
  }

  #failed() {
    console.warn(
      `[environments] ${this.#options.label} tunnel failed; disconnecting`,
    );
    this.#link?.close();
  }

  #setState(state: EnvironmentState): void {
    this.state = this.#final ?? state;
    try {
      this.#options.onState?.(state);
    } catch {
      this.#failed();
    }
  }

  /** Forget the session: everything in flight fails as lost. */
  #reset(reason: string, newSession = true): void {
    if (newSession) this.#session = randomUUID();
    this.#out = new ResendBuffer();
    const channels = [...this.#channels.values()];
    this.#channels.clear();
    for (const connection of channels) connection.lose(reason);
    const controls = [...this.#controls.values()];
    this.#controls.clear();
    for (const answer of controls) answer({ error: reason });
  }

  async #dial(): Promise<void> {
    if (this.#stopped) return;
    this.#setState({ state: "connecting" });
    let link: WebSocketLink | null = null;
    try {
      link = await orLegacyPath(TUNNEL_PATH, (path) =>
        dialWebSocket(
          this.#address,
          path,
          {
            ...(this.#token === null
              ? {}
              : { authorization: `Bearer ${this.#token}` }),
            "x-recurse-server-id": this.#options.serverId,
            "x-recurse-server-secret": this.#options.serverSecret,
            "x-recurse-session": this.#session,
            "x-recurse-received": String(this.#out.received),
          },
          {
            onMessage: (data) => {
              if (link !== null && this.#link === link) this.#onMessage(data);
            },
            onClose: () => {
              if (link === null || this.#link !== link) return;
              this.#link = null;
              this.#ready = false;
              if (this.state.state === "refused") return;
              this.#setState({
                state: "disconnected",
                reason: "tunnel closed",
              });
              this.#scheduleRedial();
            },
          },
          undefined,
          this.#options.signal,
        ),
      );
    } catch (error) {
      let reason = error instanceof Error ? error.message : String(error);
      if (error instanceof DialError && error.status === 403)
        reason = `${reason}: run \`recurse serve forget ${this.#options.serverId}\` on ${this.#options.label}, then remove and add it again`;
      if (error instanceof DialError && error.permanent) {
        this.#setState({ state: "refused", reason });
        // While pairing the token decides; once paired, a refusal may be
        // someone else's write to the environment's files, so keep redialing.
        if (this.#token !== null) return;
        this.#scheduleRedial();
        return;
      }
      this.#setState({ state: "disconnected", reason });
      this.#scheduleRedial();
      return;
    }
    if (this.#stopped) {
      link.close();
      return;
    }
    this.#link = link;
    this.#lastSeen = Date.now();
  }

  #scheduleRedial(): void {
    if (this.#stopped) return;
    const delay = this.#backoff;
    this.#backoff = Math.min(this.#backoff * 2, MAX_BACKOFF_MS);
    this.#redial = setTimeout(() => void this.#dial(), delay);
  }

  #beat(): void {
    if (this.#link === null) return;
    if (Date.now() - this.#lastSeen > SILENCE_MS) {
      this.#link.close();
      return;
    }
    if (this.#ready)
      this.#write({
        kind: Kind.ping,
        seq: 0,
        ack: 0,
        channel: 0,
        body: new Uint8Array(0),
      });
  }

  #onWelcome(welcome: Welcome): void {
    const incompatible = incompatibility(welcome);
    const unsafe = incompatible === null ? unsafePaths(welcome) : null;
    if (incompatible !== null || unsafe !== null) {
      this.#setState({
        state: "refused",
        reason:
          incompatible !== null
            ? `update ${this.#options.label}: ${incompatible}`
            : `${this.#options.label} reported ${unsafe}`,
      });
      this.#link?.close();
      return;
    }
    if (!welcome.resumed && this.#welcomed === this.#session)
      this.#reset(`${this.#options.label} lost this server's session`, false);
    this.#welcomed = this.#session;
    this.#token = null;
    this.#ready = true;
    this.#backoff = FIRST_BACKOFF_MS;
    for (const frame of this.#out.pending(welcome.received)) this.#write(frame);
    this.#setState({ state: "connected", welcome });
    this.#options.onConnected?.();
  }

  // A frame the environment got wrong drops the tunnel; it must never throw out of
  // the socket's data listener, which would end the server process.
  #onMessage(data: Uint8Array): void {
    try {
      this.#onFrame(data);
    } catch (error) {
      console.warn(
        `[environments] ${this.#options.label} sent a bad frame:`,
        error,
      );
      this.#link?.close();
    }
  }

  #onFrame(data: Uint8Array): void {
    this.#lastSeen = Date.now();
    const frame = decodeFrame(data);
    if (frame === null) return;
    if (frame.kind === Kind.welcome) {
      this.#onWelcome(unpackJson(frame.body).json as unknown as Welcome);
      return;
    }
    if (!this.#ready) return;
    this.#out.acknowledge(frame.ack);
    if (frame.seq !== 0) {
      const order = this.#out.accept(frame.seq);
      if (order === "gap") this.#link?.close();
      if (order !== "next") return;
      if (!this.#ackDue) {
        this.#ackDue = true;
        queueMicrotask(() => {
          if (this.#ackDue && this.#ready)
            this.#write({
              kind: Kind.ping,
              seq: 0,
              ack: 0,
              channel: 0,
              body: new Uint8Array(0),
            });
        });
      }
    }
    switch (frame.kind) {
      case Kind.data:
        this.#channels.get(frame.channel)?.receive(parsePiEnvFrame(frame.body));
        return;
      case Kind.close: {
        const connection = this.#channels.get(frame.channel);
        this.#channels.delete(frame.channel);
        connection?.lose(`pi-env on ${this.#options.label} exited`);
        return;
      }
      case Kind.control: {
        const answer = this.#controls.get(frame.channel);
        this.#controls.delete(frame.channel);
        answer?.(unpackJson(frame.body).json);
        return;
      }
      case Kind.httpRequest:
        void this.#answer(frame.channel, frame.body).catch(() =>
          this.#failed(),
        );
        return;
    }
  }

  async #answer(channel: number, body: Uint8Array): Promise<void> {
    let bytes: Uint8Array;
    let status: number;
    let type: string;
    try {
      const { json, payload } = unpackJson(body);
      const handler = this.#options.onRequest;
      if (handler === undefined)
        throw new Error("this server takes no calls from environments");
      const method = String(json.method);
      if (payload.length > MAX_HTTP_BODY)
        throw new HttpStatus(413, "request too large");
      const headers: Record<string, string> = {};
      for (const [name, value] of Object.entries(
        (json.headers ?? {}) as Record<string, unknown>,
      ))
        if (FORWARDED_HEADERS.has(name.toLowerCase()))
          headers[name] = String(value);
      const response = await handler(
        new Request(routedUrl(String(json.path)), {
          method,
          // The environment's agent name is never trusted: the token says who.
          headers,
          body: method === "GET" || method === "HEAD" ? undefined : payload,
        }),
        this.#options.label,
      );
      bytes = new Uint8Array(await response.arrayBuffer());
      status = response.status;
      type = response.headers.get("content-type") ?? "application/json";
    } catch (error) {
      bytes = new TextEncoder().encode(
        JSON.stringify({
          detail: error instanceof Error ? error.message : String(error),
        }),
      );
      status = error instanceof HttpStatus ? error.status : 502;
      type = "application/json";
    }
    if (bytes.length > MAX_HTTP_BODY) {
      bytes = new TextEncoder().encode(
        JSON.stringify({ detail: "response too large" }),
      );
      status = 502;
    }
    this.#send(
      Kind.httpResponse,
      channel,
      packJson(
        {
          status,
          headers: { "content-type": type },
        },
        bytes,
      ),
    );
  }
}

/** A forwarded call's URL: the path must start with exactly one "/". */
function routedUrl(path: string): string {
  if (!path.startsWith("/") || path.startsWith("//"))
    throw new Error("a forwarded call needs an absolute path");
  const url = new URL(`http://environment.invalid${path}`);
  if (url.host !== "environment.invalid")
    throw new Error("a forwarded call needs an absolute path");
  return url.href;
}
