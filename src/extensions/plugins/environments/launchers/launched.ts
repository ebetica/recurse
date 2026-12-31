// Environments a user's launcher starts for one agent, recorded in launched.json.
import { randomBytes } from "node:crypto";
import { lstat, readdir, realpath } from "node:fs/promises";
import { join, relative } from "node:path";
import { CHECKOUT_ROOT, atomicJson, readJson } from "recurse/files";
import { validEnvironmentLabel, AsyncMutex } from "../storage";
import { maskCredentialTokens } from "./redact";

import type { Idle } from "./run";

async function readRelease() {
  const version =
    (
      await Bun.file(join(CHECKOUT_ROOT, "package.json"))
        .json()
        .catch(() => null)
    )?.version ?? "unknown";
  if (!(await lstat(join(CHECKOUT_ROOT, ".git")).catch(() => null)))
    return { version, commit: null };
  const commit = await Bun.$`git -C ${CHECKOUT_ROOT} rev-parse --short HEAD`
    .quiet()
    .text()
    .catch(() => "");
  return { version, commit: commit.trim() || null };
}

const LAUNCHER_NAME = /^[a-z0-9][a-z0-9-]{0,29}$/u;
const AGENT_ID = /^[A-Za-z0-9_-]{1,64}$/u;
const PAIR_WAIT_MS = 120_000;
const PAIR_RETRY_MS = 2_000;
const ERROR_CHARS = 500;
const RETRY_BASE_MS = 60_000;
const RETRIES = 6;
const READY_POLL_MS = 5_000;
const LONGEST_TIMER_MS = 2 ** 31 - 1;

type Call = "start" | "stop" | "suspend" | "resume" | "idle";
type Choice = "stop" | "suspend" | "keep";

interface Box {
  label: string;
  launcher: string;
  name: string;
  agent: string;
  state: "placed" | "starting" | "running" | "suspended" | "stopping";
  idle?: Idle;
  removing?: true;
  error?: string;
}

export interface LaunchedBox {
  label: string;
  launcher: string;
  agent: string;
  state: Box["state"];
  error?: string;
}

interface Deps {
  dir: string;
  serverId: string;
  run(
    file: string,
    call: Call,
    input: object,
  ): Promise<{ result: unknown; idle: Idle | null }>;
  add(
    label: string,
    address: string,
    token: string,
    launcher: string,
  ): Promise<unknown>;
  remove(label: string): Promise<unknown>;
  suspend(label: string): void;
  resume(label: string, address: string): Promise<void>;
  working(label: string): Promise<boolean>;
  checkName(label: string): void;
  entry(label: string): { launcher?: string } | undefined;
  live(): string[] | null;
  placed(label: string): string[];
  log(event: string, fields: Record<string, unknown>): void;
}

function clean(error: unknown, token?: string): string {
  const message = error instanceof Error ? error.message : String(error);
  const masked =
    token === undefined ? message : message.replaceAll(token, "[redacted]");
  return maskCredentialTokens(masked).slice(0, ERROR_CHARS);
}

function origin(call: Call, address: unknown): string {
  if (typeof address !== "string" || !address)
    throw new Error(`${call} returned no address`);
  // Stored and listed to agents, so it may carry nothing but the pin.
  const url = URL.canParse(address) ? new URL(address) : null;
  const pin = url?.hash ?? "";
  const base = url?.origin ?? "";
  if (
    !url ||
    !["http:", "https:"].includes(url.protocol) ||
    !/^(#sha256=[0-9A-Fa-f]{64})?$/u.test(pin) ||
    ![base + pin, base + "/" + pin].includes(address)
  )
    throw new Error(
      `${call} returned an address that is not scheme://host:port with an optional #sha256= pin`,
    );
  return base + pin;
}

class Failure extends Error {
  constructor(
    message: string,
    readonly detail: string,
  ) {
    super(message);
  }
}

export class LaunchedEnvironments {
  #path: string;
  #deps: Deps;
  #boxes = new Map<string, Box>();
  #busy = new Map<string, Promise<void>>();
  #pending = new Map<string, string>();
  #timers = new Map<string, ReturnType<typeof setTimeout>>();
  #used = new Map<string, number>();
  #asked = new Map<string, number>();
  #next = new Map<string, number>();
  #closed = false;
  readonly #saving = new AsyncMutex();

  private constructor(path: string, deps: Deps) {
    this.#path = path;
    this.#deps = deps;
  }

  static async load(
    directory: string,
    deps: Deps,
  ): Promise<LaunchedEnvironments> {
    const launched = new LaunchedEnvironments(
      join(directory, "launched.json"),
      deps,
    );
    const file = (await readJson(launched.#path, 256 * 1024)) as {
      environments?: unknown;
    } | null;
    if (file === null && (await Bun.file(launched.#path).exists()))
      throw new Error(`${launched.#path} is unreadable: fix or remove it`);
    const records = file?.environments ?? [];
    if (!Array.isArray(records))
      throw new Error(`${launched.#path} is invalid: fix or remove it`);
    for (const record of records as Box[])
      if (launched.#acceptable(record))
        launched.#boxes.set(record.label, record);
      else
        deps.log("launched_environment_record_dropped", {
          label: String((record as Box | null)?.label),
        });
    for (const box of launched.#boxes.values()) {
      if (box.state === "starting" && launched.#paired(box))
        box.state = "running";
      // A running box whose entry is gone may still be up.
      const up = box.state === "running" || box.state === "suspended";
      if (box.removing || (up && !launched.#paired(box)))
        box.state = "starting";
      if (box.state === "starting" || box.state === "stopping")
        launched.#cleanUp(box.label, 0);
      launched.#awake(box);
    }
    launched.#sweepWhenReady();
    return launched;
  }

  launcherOf(label: string): string | undefined {
    return this.#boxes.get(label)?.launcher;
  }

  boxes(): LaunchedBox[] {
    return [...this.#boxes.values()]
      .sort((a, b) => a.label.localeCompare(b.label))
      .map((box) => ({
        label: box.label,
        launcher: box.launcher,
        agent: box.agent,
        state: box.removing ? "stopping" : box.state,
        ...(box.error === undefined ? {} : { error: box.error }),
      }));
  }

  async launchers(): Promise<string[]> {
    const names = (await readdir(this.#deps.dir).catch(() => []))
      .filter((file) => file.endsWith(".ts"))
      .map((file) => file.slice(0, -".ts".length))
      .filter((name) => LAUNCHER_NAME.test(name))
      .sort();
    const files = await Promise.all(names.map((name) => this.#file(name)));
    return names.filter((_, index) => files[index] !== null);
  }

  suspended(label: string): boolean {
    return this.#boxes.get(label)?.state === "suspended";
  }

  usable(label: string): boolean {
    const box = this.#boxes.get(label);
    return box !== undefined && box.state !== "stopping";
  }

  async launcher(spec: string): Promise<string | undefined> {
    const launcher = spec.slice("new:".length);
    return spec.startsWith("new:") &&
      LAUNCHER_NAME.test(launcher) &&
      (await this.#file(launcher)) !== null
      ? launcher
      : undefined;
  }

  async place(spec: string, agent: string): Promise<string> {
    if (!spec.startsWith("new:")) {
      // Checked and set without a pause, so a retirement can't interleave.
      if (!this.usable(spec))
        throw new Error(`environment ${spec} is being stopped`);
      this.#pending.set(agent, spec);
      return spec;
    }
    const launcher = await this.launcher(spec);
    if (launcher === undefined)
      throw new Error(`no launcher ${spec}: the user adds launchers/<name>.ts`);
    const label = this.#label(launcher, agent);
    if (!AGENT_ID.test(agent) || !validEnvironmentLabel(label))
      throw new Error(`${label} is not a usable environment label`);
    // Checked and set without a pause, so no add or retirement interleaves.
    const box = this.#boxes.get(label);
    if (box?.launcher === launcher && box.agent === agent) {
      if (box.state === "stopping")
        throw new Error(`environment ${label} is being stopped`);
      this.#pending.set(agent, label);
      return label;
    }
    if (box !== undefined || this.#deps.entry(label) !== undefined)
      throw new Error(`environment ${label} already exists`);
    this.#deps.checkName(label);
    this.#boxes.set(label, {
      label,
      launcher,
      name: this.#name(agent),
      agent,
      state: "placed",
    });
    this.#pending.set(agent, label);
    await this.#save();
    return label;
  }

  settle(agent: string): void {
    if (this.#pending.delete(agent)) this.stopUnused();
  }

  canStart(label: string): boolean {
    const box = this.#boxes.get(label);
    return (
      !!box &&
      !box.removing &&
      box.state !== "stopping" &&
      (box.state !== "running" || !this.#paired(box))
    );
  }

  async ready(label: string): Promise<void> {
    const known = this.#boxes.get(label);
    if (known === undefined) return;
    this.#used.set(label, performance.now());
    if (
      known.state === "running" &&
      !this.#busy.has(label) &&
      this.#paired(known)
    )
      return;
    const waited = this.#busy.has(label) ? performance.now() : null;
    if (waited !== null)
      this.#deps.log("launched_environment_waiting", { label });
    await this.#exclusive(label, async () => {
      if (waited !== null)
        this.#deps.log("launched_environment_waited", {
          label,
          ms: Math.round(performance.now() - waited),
        });
      const box = this.#boxes.get(label);
      if (box === undefined || box.state === "stopping")
        throw new Error(`environment ${label} was stopped`);
      if (box.state === "running" && this.#paired(box)) return;
      if (box.state === "suspended" && this.#paired(box))
        return await this.#resume(box);
      await this.#start(box);
    });
  }

  stopUnused(): void {
    for (const label of this.#boxes.keys())
      void this.#exclusive(label, async () => {
        const box = this.#boxes.get(label);
        if (this.#closed || box === undefined || !this.#unused(box)) return;
        if (!box.idle?.decides || !this.#up(box))
          return await this.#retire(box);
        const asked = this.#asked.get(label);
        if (
          asked !== undefined &&
          performance.now() - asked < box.idle.seconds * 1000
        )
          return;
        await this.#decide(box, []);
        this.#watchIdle(label);
      }).catch(() => this.#cleanUp(label, 1));
  }

  owns(label: string): boolean {
    return this.#boxes.has(label);
  }

  async remove(label: string): Promise<boolean> {
    const box = this.#boxes.get(label);
    if (box === undefined || !this.#paired(box)) return false;
    box.removing = true;
    await this.#save();
    this.#cleanUp(label, 0);
    return true;
  }

  async close() {
    this.#closed = true;
    for (const timer of this.#timers.values()) clearTimeout(timer);
    this.#timers.clear();
    await this.#saving.idle;
  }

  #sweepWhenReady(): void {
    if (this.#boxes.size === 0) return;
    if (this.#deps.live() !== null) return this.stopUnused();
    this.#later("", READY_POLL_MS, () => this.#sweepWhenReady());
  }

  #cleanUp(label: string, attempt: number): void {
    const retry = () => {
      if (attempt < RETRIES && !this.#timers.has(label))
        this.#later(label, RETRY_BASE_MS * 2 ** attempt, () =>
          this.#cleanUp(label, attempt + 1),
        );
    };
    void this.#exclusive(label, async () => {
      const box = this.#boxes.get(label);
      if (box === undefined) return;
      if (box.state === "stopping") return await this.#retire(box);
      if (box.removing) box.state = "starting";
      if (box.state === "starting") await this.#reset(box);
    }).catch(retry);
  }

  #later(key: string, ms: number, work: () => void): void {
    if (this.#closed) return;
    const timer = setTimeout(() => {
      this.#timers.delete(key);
      try {
        work();
      } catch {
        this.#deps.log("launched_environment_timer_failed", { label: key });
      }
    }, ms);
    timer.unref?.();
    this.#timers.set(key, timer);
  }

  #acceptable(box: Box | undefined): box is Box {
    if (
      typeof box?.agent !== "string" ||
      !AGENT_ID.test(box.agent) ||
      !LAUNCHER_NAME.test(String(box.launcher)) ||
      box.label !== this.#label(box.launcher, box.agent) ||
      !validEnvironmentLabel(box.label) ||
      box.name !== this.#name(box.agent) ||
      !["placed", "starting", "running", "suspended", "stopping"].includes(
        box.state,
      ) ||
      !(
        box.idle === undefined ||
        (typeof box.idle?.seconds === "number" &&
          box.idle.seconds > 0 &&
          typeof box.idle.suspends === "boolean" &&
          typeof box.idle.decides === "boolean")
      ) ||
      this.#boxes.has(box.label)
    )
      return false;
    const entry = this.#deps.entry(box.label);
    return entry === undefined || entry.launcher === box.launcher;
  }

  #label(launcher: string, agent: string): string {
    return `${launcher}-${agent}`.toLowerCase();
  }

  #name(agent: string): string {
    return `recurse-${this.#deps.serverId.slice(0, 8)}-${agent}`;
  }

  #unused(box: Box): boolean {
    const live = this.#deps.live();
    if (live === null || [...this.#pending.values()].includes(box.label))
      return false;
    return this.#agents(box, live).length === 0;
  }

  #agents(box: Box, live: string[]): string[] {
    const alive = new Set(live);
    return [...new Set([box.agent, ...this.#deps.placed(box.label)])].filter(
      (id) => alive.has(id),
    );
  }

  #up(box: Box): boolean {
    return box.state === "running" || box.state === "suspended";
  }

  #paired(box: Box): boolean {
    return this.#deps.entry(box.label)?.launcher === box.launcher;
  }

  async #file(launcher: string): Promise<string | null> {
    const dir = this.#deps.dir;
    const path = join(dir, `${launcher}.ts`);
    const [folder, file] = await Promise.all([
      lstat(dir).catch(() => null),
      lstat(path).catch(() => null),
    ]);
    if (!folder?.isDirectory() || !file?.isFile()) return null;
    const [realDir, real] = await Promise.all([realpath(dir), realpath(path)]);
    return relative(realDir, real) === `${launcher}.ts` ? real : null;
  }

  async #run(box: Box, call: Call, input: object) {
    const file = await this.#file(box.launcher);
    if (file === null)
      throw new Error(`launcher ${box.launcher} is missing or a link`);
    return await this.#deps.run(file, call, input);
  }

  async #start(box: Box): Promise<void> {
    const token = `rmt_${randomBytes(32).toString("base64url")}`;
    try {
      if (box.state === "starting") await this.#reset(box);
      box.state = "starting";
      delete box.error;
      await this.#save();
      const input = {
        name: box.name,
        label: box.label,
        token,
        release: await readRelease(),
        agent: { id: box.agent },
      };
      const { address, idle } = await this.#call(box, "start", input, token);
      await this.#pair(box, address, token);
      this.#idle(box, idle);
    } catch (error) {
      const message = clean(error, token);
      this.#deps.log("launched_environment_start_failed", {
        label: box.label,
        error: message,
      });
      const stopped = await this.#reset(box).then(
        () => true,
        () => false,
      );
      box.error = error instanceof Failure ? error.detail : message;
      await this.#save();
      if (!stopped) this.#cleanUp(box.label, 1);
      throw new Error(`environment ${box.label} could not start: ${message}`);
    }
    box.state = "running";
    await this.#save();
    this.#deps.log("launched_environment_started", { label: box.label });
    this.#awake(box);
  }

  async #resume(box: Box): Promise<void> {
    try {
      const input = {
        name: box.name,
        label: box.label,
        release: await readRelease(),
      };
      const { address, idle } = await this.#call(box, "resume", input);
      await this.#deps.resume(box.label, address);
      this.#idle(box, idle);
    } catch (error) {
      const message = clean(error);
      this.#deps.log("launched_environment_resume_failed", {
        label: box.label,
        error: message,
      });
      box.error = error instanceof Failure ? error.detail : message;
      await this.#save();
      throw new Error(`environment ${box.label} could not resume: ${message}`);
    }
    box.state = "running";
    delete box.error;
    await this.#save();
    this.#deps.log("launched_environment_resumed", { label: box.label });
    this.#awake(box);
  }

  async #call(
    box: Box,
    call: "start" | "resume",
    input: object,
    token?: string,
  ): Promise<{ address: string; idle: Idle | null }> {
    const { result, idle } = await this.#run(box, call, input).catch(
      (error: unknown) => {
        throw new Failure(
          `launcher ${box.launcher} failed; its error is in launched.json`,
          clean(error, token),
        );
      },
    );
    const reply = result as { address?: unknown; error?: unknown } | null;
    if (typeof reply?.error === "string")
      throw new Error(clean(reply.error, token));
    return { address: origin(call, reply?.address), idle };
  }

  #idle(box: Box, idle: Idle | null): void {
    if (idle === null) delete box.idle;
    else box.idle = idle;
  }

  #awake(box: Box): void {
    this.#used.set(box.label, performance.now());
    this.#next.delete(box.label);
    this.#watchIdle(box.label);
  }

  #watchIdle(label: string): void {
    const key = `idle ${label}`;
    clearTimeout(this.#timers.get(key));
    this.#timers.delete(key);
    const box = this.#boxes.get(label);
    if (box?.idle === undefined || !this.#up(box)) return;
    const due = Math.max(
      this.#next.get(label) ?? 0,
      (this.#used.get(label) ?? 0) + box.idle.seconds * 1000,
    );
    this.#later(
      key,
      Math.min(Math.max(due - performance.now(), 0), LONGEST_TIMER_MS),
      () => this.#idleCheck(label),
    );
  }

  #idleCheck(label: string): void {
    const after = (ms: number) =>
      void this.#next.set(label, performance.now() + ms);
    void this.#exclusive(label, async () => {
      const box = this.#boxes.get(label);
      if (this.#closed || box?.idle === undefined || !this.#up(box)) return;
      const seconds = box.idle.seconds * 1000;
      const used = this.#used.get(label) ?? 0;
      const now = performance.now();
      if (now - used < seconds || now < (this.#next.get(label) ?? 0)) return;
      const agents = this.#members(box);
      if (agents === null) return after(READY_POLL_MS);
      if (agents.length > 0 && box.state === "suspended") return after(seconds);
      if (agents.length > 0) {
        const working = await this.#deps.working(label);
        if (this.#closed || this.#used.get(label) !== used) return;
        if (working) return after(seconds);
      }
      await this.#decide(box, agents);
    })
      .catch(() => {
        after(RETRY_BASE_MS);
        this.#cleanUp(label, 1);
      })
      .finally(() => this.#watchIdle(label));
  }

  #members(box: Box): string[] | null {
    const live = this.#deps.live();
    if (live === null || [...this.#pending.values()].includes(box.label))
      return null;
    return this.#agents(box, live);
  }

  async #decide(box: Box, agents: string[]): Promise<void> {
    const idle = box.idle!;
    const label = box.label;
    const used = this.#used.get(label);
    this.#asked.set(label, performance.now());
    this.#next.set(label, performance.now() + idle.seconds * 1000);
    const fallback: Choice =
      agents.length === 0 ? "stop" : idle.suspends ? "suspend" : "keep";
    const choice = idle.decides
      ? await this.#ask(box, agents, fallback)
      : fallback;
    if (this.#closed) return;
    const now = this.#members(box);
    if (
      now === null ||
      now.join() !== agents.join() ||
      this.#used.get(label) !== used
    ) {
      this.#next.set(label, performance.now() + READY_POLL_MS);
      return;
    }
    this.#deps.log("launched_environment_idle", {
      label,
      agents: agents.length,
      choice,
    });
    if (choice === "stop" && agents.length === 0)
      return await this.#retire(box);
    if (choice === "stop") {
      box.state = "starting";
      await this.#save();
      await this.#reset(box);
    } else if (choice === "suspend" && idle.suspends && box.state === "running")
      await this.#suspend(box);
  }

  async #ask(box: Box, agents: string[], fallback: Choice): Promise<Choice> {
    const since = performance.now() - (this.#used.get(box.label) ?? 0);
    try {
      const { result } = await this.#run(box, "idle", {
        name: box.name,
        label: box.label,
        agents,
        idleSeconds: box.idle!.seconds,
        lastUsedAt: new Date(Date.now() - since).toISOString(),
      });
      if (result === "stop" || result === "suspend" || result === "keep")
        return result;
      throw new Error(`idle returned ${String(JSON.stringify(result))}`);
    } catch (error) {
      box.error = `idle failed: ${clean(error)}`;
      await this.#save();
      this.#deps.log("launched_environment_idle_failed", {
        label: box.label,
        error: `launcher ${box.launcher} could not decide for ${box.label}; its error is in launched.json`,
      });
      return fallback;
    }
  }

  async #suspend(box: Box): Promise<void> {
    box.state = "suspended";
    await this.#save();
    this.#deps.suspend(box.label);
    try {
      await this.#run(box, "suspend", { name: box.name, label: box.label });
      this.#deps.log("launched_environment_suspended", { label: box.label });
    } catch (error) {
      box.error = `suspend failed: ${clean(error)}`;
      await this.#save();
      this.#deps.log("launched_environment_suspend_failed", {
        label: box.label,
        error: `launcher ${box.launcher} could not suspend ${box.label}; its error is in launched.json`,
      });
    }
  }

  async #pair(box: Box, address: string, token: string): Promise<void> {
    const deadline = performance.now() + PAIR_WAIT_MS;
    for (;;) {
      try {
        await this.#deps.add(box.label, address, token, box.launcher);
        return;
      } catch (error) {
        if (
          (error as { code?: string }).code !== "unreachable" ||
          performance.now() > deadline
        )
          throw error;
      }
      await Bun.sleep(PAIR_RETRY_MS);
    }
  }

  async #reset(box: Box): Promise<void> {
    await this.#stopBox(box);
    box.state = "placed";
    delete box.removing;
    await this.#save();
  }

  async #retire(box: Box): Promise<void> {
    box.state = "stopping";
    await this.#save();
    await this.#stopBox(box);
    if (this.#boxes.get(box.label) === box) {
      this.#boxes.delete(box.label);
      this.#used.delete(box.label);
      this.#asked.delete(box.label);
      this.#next.delete(box.label);
      this.#watchIdle(box.label);
    }
    await this.#save();
    this.#deps.log("launched_environment_stopped", { label: box.label });
  }

  async #stopBox(box: Box): Promise<void> {
    if (this.#paired(box)) await this.#deps.remove(box.label);
    try {
      await this.#run(box, "stop", { name: box.name, label: box.label });
    } catch (error) {
      box.error = `stop failed: ${clean(error)}`;
      await this.#save();
      const message = `launcher ${box.launcher} could not stop ${box.label}; its error is in launched.json`;
      this.#deps.log("launched_environment_stop_failed", {
        label: box.label,
        error: message,
      });
      throw new Error(message);
    }
  }

  async #exclusive(label: string, work: () => Promise<void>): Promise<void> {
    const previous = this.#busy.get(label);
    const task = (async () => {
      await previous;
      await work();
    })();
    const settled = task.catch(() => {});
    this.#busy.set(label, settled);
    void settled.then(() => {
      if (this.#busy.get(label) === settled) this.#busy.delete(label);
    });
    return task;
  }

  #save(): Promise<unknown> {
    if (this.#closed) return Promise.resolve();
    return this.#saving.run(() =>
      atomicJson(this.#path, { environments: [...this.#boxes.values()] }),
    );
  }
}
