// Give each build (and each open agent) five seconds for cleanup from its own stop.
import { PluginRun } from "../../../shared/extension_points";
import { abortable } from "../../../utils";

export const START_SECONDS = 5;

export class Lifetime extends PluginRun {
  private readonly pending = new Set<Promise<unknown>>();
  private readonly deadline = new AbortController();
  constructor(
    private readonly log: (
      event: string,
      fields: Record<string, unknown>,
    ) => void,
    readonly owner: Record<string, string>,
    private readonly active?: Set<Lifetime>,
  ) {
    super(owner.plugin ?? "");
    this.signal.addEventListener(
      "abort",
      () => {
        setTimeout(() => {
          if (this.pending.size)
            this.log("plugin_cleanup_timed_out", {
              ...owner,
              seconds: START_SECONDS,
            });
          this.deadline.abort();
        }, START_SECONDS * 1000).unref();
      },
      { once: true },
    );
  }
  untilStopped(work: Promise<unknown>) {
    const bounded = abortable(work, this.deadline.signal)
      .catch((error: unknown) => {
        if (!this.deadline.signal.aborted) throw error;
      })
      .finally(() => {
        this.pending.delete(bounded);
        if (!this.pending.size) this.active?.delete(this);
      });
    this.active?.add(this);
    this.pending.add(bounded);
    return bounded;
  }
  track = (work: Promise<unknown>) => {
    void this.untilStopped(work).catch((error: unknown) =>
      this.log("plugin_cleanup_failed", {
        ...this.owner,
        error: error instanceof Error ? error.message : String(error),
      }),
    );
  };
  async drain() {
    while (this.pending.size) await Promise.allSettled(this.pending);
  }
}
