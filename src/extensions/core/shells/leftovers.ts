// What a local command leaves running when it ends: processes still in its group
// or, in a group of their own, carrying its launch id.
import { readlink } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { alive, findLaunched, type Launched } from "./launch_sweep.ts";

/** Processes ending this soon after their command are not left running. */
const ENDING_MS = 200;
const ENDING_POLL_MS = 20;
const POLL_MS = 1000;

export class Leftovers {
  running: Launched[] = [];

  /** `wrapper`: the command's shell process, never left over itself. `pgid`:
   * the command's group while it is known to be its own. */
  constructor(
    private readonly launch: string,
    private readonly wrapper: number,
    private readonly pgid: () => number | undefined,
    private readonly stop: AbortSignal,
  ) {}

  private pause(): Promise<void> {
    return sleep(POLL_MS, undefined, { signal: this.stop }).catch(() => {});
  }

  /** Invariant: While processes can't be read, none count as ended. */
  private async find(): Promise<boolean> {
    for (;;)
      try {
        this.running = await findLaunched(new Set([this.launch]), {
          pgid: this.pgid(),
          wrapper: this.wrapper,
        });
        return this.running.length > 0;
      } catch (error) {
        if (this.stop.aborted) throw error;
        await this.pause();
      }
  }

  /** Whether any still runs; looks for new ones only once the known ended. */
  private async remain(): Promise<boolean> {
    for (const known of this.running)
      if (await alive(known).catch(() => true)) return true;
    return this.find();
  }

  /** Whether the command left something running. */
  async any(): Promise<boolean> {
    const deadline = Date.now() + ENDING_MS;
    let remain = await this.find();
    while (remain && Date.now() < deadline) {
      await sleep(ENDING_POLL_MS);
      remain = await this.remain();
    }
    return remain && this.find();
  }

  /** Quiet ones end without a notice: helpers a tool starts for itself run in
   * their own group or write nowhere. */
  async kind(): Promise<"notify" | "quiet"> {
    for (const { pid, pgid } of this.running) {
      if (pgid !== this.pgid()) continue;
      if (process.platform !== "linux") return "notify";
      for (const fd of [1, 2]) {
        const file = await readlink(`/proc/${pid}/fd/${fd}`).catch(() => "");
        if (file && file !== "/dev/null") return "notify";
      }
    }
    return "quiet";
  }

  /** Resolves when all ended or, once stopping, those in the group. */
  async ended(): Promise<void> {
    while (await this.remain()) {
      if (this.stop.aborted) {
        await this.find();
        if (!this.running.some(({ pgid }) => pgid === this.pgid())) return;
        await sleep(ENDING_POLL_MS);
      } else await this.pause();
    }
  }
}
