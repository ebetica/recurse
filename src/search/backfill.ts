// Startup catch-up runs through one owned child process, pages live then
// archived stores 16 at a time with one file in flight, and yields to focused
// opens and queued queries. Replies carry counters only; closing verifies the
// process group is gone. Existing archive transcripts are done-markers.
import { fileURLToPath } from "node:url";
import { slowSpan } from "../observability/slow-span";
import type { AgentArchive } from "../agents/durable/archive";
import type { ProcessLifecycle } from "../process_lifecycle";
import type { MessageSearch } from "./service";
import { archiveTarget } from "./targets";
import type { SearchTarget, SyncStats } from "./types";

export type BackfillWork =
  | { op: "start" }
  | { op: "sync"; target: SearchTarget }
  | { op: "warm"; paths: string[] };
export type BackfillReply =
  | { id: number; value?: SyncStats | number }
  | { id: number; error: string };
type Child = ReturnType<typeof Bun.spawn>;
/** Far above the slowest read seen (2.7 s), so only a stuck child reaches it. */
const WARM_DEADLINE_MS = 10_000;

/** One child, started by the first request, that reads stores in order: for
 * search catch-up, or to warm them before the server's recovery check. */
export class StartupReader {
  private starting?: Promise<Child>;
  private child?: Child;
  private failure?: Error;
  /** Set once a warm() has reported that the child is gone. */
  failed = false;
  private next = 0;
  private waiting = new Map<
    number,
    PromiseWithResolvers<SyncStats | number | undefined>
  >();
  private shutdown?: Promise<void>;
  private readonly gaveUp = Promise.withResolvers<void>();

  constructor(
    private readonly processes: ProcessLifecycle,
    private readonly kind: "message-search" | "store-warm",
    private readonly warmDeadlineMs = WARM_DEADLINE_MS,
  ) {}

  private async spawn(): Promise<Child> {
    const [child] = await this.processes.spawnTracked<Child>(
      [
        process.execPath,
        fileURLToPath(new URL("./backfill.worker.ts", import.meta.url)),
      ],
      this.kind,
      {
        spawn: {
          stdin: "ignore",
          stdout: "ignore",
          stderr: "inherit",
          ipc: (reply: BackfillReply) =>
            slowSpan("search_backfill_reply", undefined, () => {
              const waiter = this.waiting.get(reply.id);
              if (!waiter) return;
              this.waiting.delete(reply.id);
              if ("error" in reply) waiter.reject(new Error(reply.error));
              else waiter.resolve(reply.value);
            }),
        },
      },
    );
    this.child = child;
    void child.exited.then((code) => {
      this.failure ??= new Error(
        `Startup process ${this.kind} exited (${code})`,
      );
      for (const waiter of this.waiting.values()) waiter.reject(this.failure);
      this.waiting.clear();
    });
    return child;
  }

  private async request(
    work: BackfillWork,
  ): Promise<SyncStats | number | undefined> {
    if (this.shutdown) throw new Error(`Startup process ${this.kind} closed`);
    if (this.failure) throw this.failure;
    const child = await (this.starting ??= this.spawn());
    if (this.failure) throw this.failure;
    const id = this.next++;
    const waiter = Promise.withResolvers<SyncStats | number | undefined>();
    this.waiting.set(id, waiter);
    try {
      slowSpan("search_backfill_send", undefined, () =>
        child.send({ ...work, id }),
      );
    } catch (error) {
      this.waiting.delete(id);
      throw error;
    }
    return waiter.promise;
  }

  async start(): Promise<void> {
    await this.request({ op: "start" });
  }

  async sync(target: SearchTarget): Promise<SyncStats> {
    const stats = await this.request({ op: "sync", target });
    if (typeof stats !== "object")
      throw new Error("Missing startup search progress");
    return stats;
  }

  /** Bring files the server is about to read into the page cache; returns the
   * blocks read. A child that misses the deadline is given up for good. */
  async warm(paths: string[]): Promise<number> {
    const timer = setTimeout(() => {
      this.failure ??= new Error(
        `Startup process ${this.kind} did not answer in ${this.warmDeadlineMs} ms`,
      );
      this.gaveUp.resolve();
      void this.close();
    }, this.warmDeadlineMs);
    try {
      const blocks = await Promise.race([
        this.request({ op: "warm", paths }),
        this.gaveUp.promise.then(() => {
          throw this.failure;
        }),
      ]);
      return Number(blocks);
    } catch (error) {
      this.failed = this.failure !== undefined;
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Stops the child; does not wait for one that was given up. */
  close(): Promise<void> {
    return (this.shutdown ??= Promise.race([
      this.stopChild(),
      this.gaveUp.promise,
    ]));
  }

  private async stopChild(): Promise<void> {
    const child = this.child ?? (await this.starting?.catch(() => undefined));
    if (child && (await this.processes.cleanupProcessObject(child)) === false)
      throw new Error(`Startup process ${this.kind} survived shutdown`);
  }
}

export async function backfillMessageSearch(options: {
  processes: ProcessLifecycle;
  search: MessageSearch;
  archive: AgentArchive;
  live(): SearchTarget[];
  yieldToFocus(): Promise<boolean>;
  signal: AbortSignal;
  log(event: string, fields: Record<string, unknown>): void;
}): Promise<void> {
  const finish = options.search.backfillStarted();
  const child = new StartupReader(options.processes, "message-search");
  const abort = () => void child.close().catch(() => {});
  options.signal.addEventListener("abort", abort, { once: true });
  let complete = false;
  try {
    if (options.signal.aborted) return;
    await child.start();
    const yieldToFocus = async () => {
      while (!options.signal.aborted) {
        if (
          !options.search.hasQueries &&
          (await options.yieldToFocus()) &&
          !options.search.hasQueries
        )
          return !options.signal.aborted;
        await Bun.sleep(100);
      }
      return false;
    };
    let phase: "live" | "archive" | "done" = "live";
    let after = "";
    let done = 0;
    while (phase !== "done" && !options.signal.aborted) {
      if (!(await yieldToFocus())) return;
      const started = performance.now();
      const live = slowSpan("search_backfill_targets", undefined, () =>
        options.live().sort((a, b) => a.cid.localeCompare(b.cid)),
      );
      const targets: SearchTarget[] =
        phase === "live"
          ? slowSpan("search_backfill_page", undefined, () =>
              live.filter((target) => target.cid > after).slice(0, 16),
            )
          : (await options.archive.page(after, 16)).map((row) =>
              archiveTarget(options.archive, row),
            );
      let bytes = 0;
      for (const target of targets) {
        if (!(await yieldToFocus())) return;
        const stats = await options.search.sync(
          target,
          async (target, owned) => owned ?? child.sync(target),
        );
        if (options.signal.aborted) return;
        bytes += stats.bytes;
        done++;
        after = phase === "live" ? target.cid : target.agent!;
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      if (options.signal.aborted) return;
      if (targets.length < 16) {
        phase = phase === "live" ? "archive" : "done";
        after = "";
      }
      const remaining =
        (phase === "live"
          ? live.filter((target) => target.cid > after).length
          : 0) +
        (phase === "done"
          ? 0
          : await options.archive.count(phase === "archive" ? after : ""));
      options.log("search_backfill", {
        done,
        remaining,
        bytes,
        page_ms: performance.now() - started,
      });
    }
    complete = !options.signal.aborted;
  } catch (error) {
    if (!options.signal.aborted) throw error;
  } finally {
    options.signal.removeEventListener("abort", abort);
    try {
      await child.close();
    } finally {
      finish(complete);
    }
  }
}
