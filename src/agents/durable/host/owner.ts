// Only enter changes an agent's phase. A failed close keeps what is still open.
// A phase change must not wait for a send, a run, or the agent's serial line.
// @tla specs/tla/owner/AgentOwner.tla
import { retire } from "./delete";
import { ERROR } from "../../../observability";
import { modelStep, modelTracing } from "../../../utils";
import {
  idle,
  prepareClear,
  readyToClear,
  retireCleared,
  type ClearState,
} from "./clear";
import { BrokenClose, closeHarness } from "./close";
import type { DurableHost } from "./host";
import { openHarness, openSide, type Opened } from "./open";
import { CONTEXT_RETENTION_MS } from "./registry";

export interface Resources {
  handle?: Opened;
  partial?: () => Promise<void>;
}

type Phase =
  | { is: "closed"; commandsStopped?: boolean }
  | { is: "opening" | "clearing"; done: Promise<Opened> }
  | { is: "open"; handle: Opened }
  | { is: "closing"; done: Promise<void>; resources: Resources }
  | { is: "unclosed"; resources: Resources; broken?: BrokenClose };

export class AgentOwner {
  #phase: Phase = { is: "closed" };
  clear?: ClearState;
  readonly stops = new Set<{ run?: string; stopped?: boolean }>();
  writes = Promise.resolve();
  private readonly end = new AbortController();
  readonly ended = this.end.signal;
  private timer?: ReturnType<typeof setTimeout>;
  readonly trace?: string;

  constructor(
    readonly host: DurableHost,
    readonly cid: string,
  ) {
    host.owners.set(cid, this);
    if (modelTracing) this.trace = `${cid}-${Bun.hash(host.storagePath(cid))}`;
  }

  get phase(): Readonly<Phase> {
    return this.#phase;
  }

  get clearing() {
    return this.clear !== undefined || this.#phase.is === "clearing";
  }

  get current() {
    const p = this.#phase;
    if ("resources" in p) return p.resources.handle;
    return p.is === "opening" || p.is === "clearing" ? p.done : this.handle;
  }

  get handle() {
    return this.#phase.is === "open" ? this.#phase.handle : undefined;
  }

  private enter(next: Phase) {
    this.#phase = next;
    if (next.is === "open") modelStep("AgentOwner", "OpenReady", this.trace);
    this.used();
  }

  async detachSide(side = this.current) {
    const handle = await Promise.resolve(side).catch(() => undefined);
    if (!handle?.parent) return;
    await handle.close();
    if (this.handle === handle) this.enter({ is: "closed" });
  }

  private get refused() {
    return (
      this.ended.aborted || this.host.closing || this.host.deleting(this.cid)
    );
  }

  // Invariant: A reap holds the conversation guards while it waits for this
  // open to settle. Refuse before queuing behind it once deletion is recorded.
  beforeGuard() {
    this.ended.throwIfAborted();
    if (this.host.deleting(this.cid))
      throw new Error(`conversation is being deleted: ${this.cid}`);
  }

  async delete(ms: number) {
    modelStep("AgentOwner", "AskDelete", this.trace);
    this.end.abort(new Error(`conversation is being deleted: ${this.cid}`));
    try {
      if (!(await retire(this, ms))) return false;
      modelStep("AgentOwner", "Retire", this.trace);
      this.host.owners.delete(this.cid);
      return true;
    } finally {
      if (this.host.owners.has(this.cid))
        modelStep("AgentOwner", "Defer", this.trace);
    }
  }

  async shutdown(job: typeof closeHarness) {
    if (this.#phase.is === "closed") return;
    modelStep("AgentOwner", "AskShutdown", this.trace);
    return this.close(job);
  }

  async open(background: boolean): Promise<Opened> {
    this.ended.throwIfAborted();
    const { host, cid } = this;
    const phase = this.#phase;
    if (phase.is === "open") {
      this.used();
      return phase.handle;
    }
    if (phase.is === "closed") {
      modelStep("AgentOwner", "OpenStart", this.trace);
      return this.start(background);
    }
    if (phase.is === "closing") {
      await phase.done.catch(() => undefined);
    } else if (phase.is !== "unclosed") return phase.done;
    if (this.#phase.is === "unclosed" && !this.refused) await this.close();
    return host.getOpened(cid, background);
  }

  private start(background: boolean, clear?: ClearState) {
    const resources: Resources = clear ? { handle: this.handle } : {};
    const done = Promise.resolve().then(() =>
      this.run(resources, background, clear),
    );
    this.enter({ is: clear ? "clearing" : "opening", done });
    return done;
  }

  private async run(
    resources: Resources,
    background: boolean,
    clear?: ClearState,
  ) {
    const { host, cid } = this;
    try {
      if (clear) {
        await prepareClear(host, cid, resources.handle!, clear);
        await closeHarness(host, cid, resources);
        delete resources.handle;
        modelStep("AgentOwner", "CloseDone", this.trace);
        this.ended.throwIfAborted();
        modelStep("AgentOwner", "ArchiveBegin", this.trace);
        await retireCleared(host, cid, clear);
        modelStep("AgentOwner", "ArchiveEnd", this.trace);
        host.deps.cwdChanged?.(cid, null);
      }
      this.ended.throwIfAborted();
      const parent = host.deps.load(cid, ["side_of"])?.side_of;
      const handle =
        typeof parent === "string"
          ? await openSide(this, parent)
          : await openHarness(this, background, resources);
      const phase = { is: "open", handle } as const;
      this.enter(phase);
      void handle.harness.closed.then((end) => {
        if (
          end.kind !== "failed" ||
          this.#phase !== phase ||
          handle.parent ||
          this.refused
        )
          return;
        modelStep("AgentOwner", "SessionFails", this.trace);
        this.log("durable_session_failed", end.error);
        void this.close().catch((error) =>
          this.log("durable_recovery_failed", error),
        );
      });
      if (this.clear) void this.tryClear();
      return handle;
    } catch (error) {
      this.failed(resources, !clear || clear.rotated, error);
      this.log(
        clear ? "durable_clear_failed" : "durable_open_failed",
        error,
        ERROR,
      );
      throw error;
    } finally {
      if (clear) host.viewChanged(cid);
    }
  }

  private log(event: string, error: unknown, level?: number) {
    this.host.deps.log(event, { cid: this.cid, error: String(error) }, level);
  }

  private failed(resources: Resources, opening = false, error?: unknown) {
    if (!resources.handle && !resources.partial) {
      if (opening) {
        if (this.ended.aborted)
          modelStep("AgentOwner", "OpenAborted", this.trace);
        else modelStep("AgentOwner", "OpenFails", this.trace);
      } else if (this.#phase.is === "closing")
        modelStep("AgentOwner", "CleanupFails", this.trace);
      else if (!this.ended.aborted)
        modelStep("AgentOwner", "ArchiveFails", this.trace);
      return this.enter({ is: "closed" });
    }
    if (opening) modelStep("AgentOwner", "OpenUnclosed", this.trace);
    else if (error instanceof BrokenClose)
      modelStep("AgentOwner", "CloseBroken", this.trace);
    else if (resources.handle?.end)
      modelStep("AgentOwner", "CloseSealed", this.trace);
    else modelStep("AgentOwner", "CloseFails", this.trace);
    this.enter({
      is: "unclosed",
      resources,
      broken: error instanceof BrokenClose ? error : undefined,
    });
  }

  async tryClear(reported = false) {
    const phase = this.#phase;
    if (!this.clear || phase.is !== "open" || this.refused) return;
    try {
      if (!(await readyToClear(phase.handle, reported))) return;
    } catch (error) {
      if (this.#phase === phase && !this.refused)
        this.log("durable_clear_check_failed", error, ERROR);
      return;
    }
    if (this.#phase !== phase || this.refused) return;
    modelStep("AgentOwner", "ClearCheck", this.trace);
    modelStep("AgentOwner", "ClearStart", this.trace);
    void this.start(false, this.clear).catch(() => undefined);
  }

  async close(job = closeHarness): Promise<void> {
    let phase = this.#phase;
    while (phase.is === "opening" || phase.is === "clearing") {
      await phase.done.catch(() => undefined);
      phase = this.#phase;
    }
    if (phase.is === "closed") {
      if (phase.commandsStopped) return;
      if (this.host.closing && !this.host.deleting(this.cid)) return;
    }
    if (phase.is === "closing") return phase.done.catch(() => this.close(job));
    if (phase.is === "unclosed" && phase.broken) throw phase.broken;
    if (this.refused) modelStep("AgentOwner", "EndClose", this.trace);
    else if (phase.is === "unclosed")
      modelStep("AgentOwner", "CloseAgain", this.trace);
    const resources =
      phase.is === "unclosed" ? phase.resources : { handle: this.handle };
    const done = Promise.resolve()
      .then(() => job(this.host, this.cid, resources))
      .then(
        () => {
          modelStep("AgentOwner", "CloseDone", this.trace);
          this.enter({ is: "closed", commandsStopped: this.ended.aborted });
        },
        (error) => {
          this.failed(resources, false, error);
          throw error;
        },
      );
    this.enter({ is: "closing", done, resources });
    return done;
  }

  used() {
    clearTimeout(this.timer);
    this.timer = undefined;
    const { host, cid, handle } = this;
    if (!handle || handle.parent || this.clear || this.refused) return;
    const timer = setTimeout(() => {
      void host
        .serial(cid, () => this.expire(handle, timer))
        .catch((error) => {
          this.log("durable_idle_close_failed", error);
          this.used();
        });
    }, host.deps.harnessIdleMs ?? CONTEXT_RETENTION_MS);
    this.timer = timer.unref();
  }

  private async expire(handle: Opened, timer: ReturnType<typeof setTimeout>) {
    const { host, cid } = this;
    if (timer !== this.timer) return;
    if (
      handle.attached.size ||
      host.titleTasks.has(cid) ||
      handle.reporter?.caughtUp === false
    )
      return this.used();
    const quiet = await idle(handle, false);
    if (timer !== this.timer || this.refused || this.clear) return;
    if (!quiet || handle.attached.size) return this.used();
    modelStep("AgentOwner", "IdleClose", this.trace);
    await this.close();
    host.deps.log("durable_idle_close", { cid });
  }
}
