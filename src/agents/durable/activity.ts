// A fresh marker means unfinished Durable work, not merely an open SQLite owner.
// Writes serialize; idle removes the marker. A close with unfinished work leaves
// it freshly written, so a stopped server is started again to resume that work.
import { writeFile, unlink } from "node:fs/promises";
import {
  CompactionTask,
  type AnyTask,
  type CommitPublication,
  type TaskInspection,
  type Harness,
} from "@earendil-works/pi-durable";
import { taskQuestions } from "../../extensions/plugins/own";
import { SHELL_TASK } from "../../extensions/core/shells/index.ts";

export class DurableActivity {
  private readonly tasks = new Map<
    number,
    { kind: string; sleeping: boolean } | null
  >();
  private timer?: ReturnType<typeof setInterval>;
  private tail = Promise.resolve();
  private started = false;
  private closed = false;

  constructor(
    private readonly path: string,
    private readonly definition: (kind: string) => AnyTask | undefined,
    private readonly busy: () => boolean,
    private readonly failed: (error: unknown) => void,
  ) {}

  private track({ id, kind, state, background }: TaskInspection["record"]) {
    if (
      state.status === "terminal" ||
      (background &&
        (kind === CompactionTask.definition.name ||
          (kind === SHELL_TASK
            ? (state.checkpoint as { left?: string } | undefined)?.left ===
              "quiet"
            : state.status === "sleeping" && state.until === undefined)))
    )
      this.tasks.delete(Number(id));
    else
      this.tasks.set(
        Number(id),
        background ? { kind, sleeping: state.status === "sleeping" } : null,
      );
  }

  start(inspection: Awaited<ReturnType<Harness["inspect"]>>): void {
    for (const { record } of inspection.tasks) this.track(record);
    this.started = true;
    this.refresh();
  }

  committed(publication: CommitPublication): void {
    for (const change of publication.changes) {
      if (change.type !== "task") continue;
      this.track(change.value);
    }
    queueMicrotask(() => this.refresh());
  }

  private active(): boolean {
    if (this.busy()) return true;
    for (const task of this.tasks.values()) {
      if (!task) return true;
      const definition = this.definition(task.kind);
      if (definition && !(task.sleeping && taskQuestions(definition)))
        return true;
    }
    return false;
  }

  pluginsChanged(): void {
    if (this.tasks.size) this.refresh();
  }

  refresh(): void {
    if (!this.started || this.closed) return;
    const active = this.active();
    if (active) {
      if (this.timer) return;
      this.timer = setInterval(() => {
        if (this.active()) this.persist(true);
        else this.refresh();
      }, 60_000);
      this.timer.unref();
    } else {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    this.persist(active);
  }

  private persist(active: boolean): void {
    this.tail = this.tail
      .then(async () => {
        if (active) await writeFile(this.path, "active\n", { mode: 0o600 });
        else
          await unlink(this.path).catch((error) => {
            if (error.code !== "ENOENT") throw error;
          });
      })
      .catch(this.failed);
  }

  /** `discard`: the storage is being deleted or cleared, whatever is left. An
   * open that failed before start() leaves an earlier server's marker to age. */
  async close(discard: boolean): Promise<void> {
    this.closed = true;
    clearInterval(this.timer);
    if (discard) this.persist(false);
    else if (this.started) this.persist(this.active());
    await this.tail;
  }
}
