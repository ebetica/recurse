// Background codemode scripts. A conversation-owned recurse.script task runs
// the codemode tool through Pi's executeToolInTask, so every nested call is a
// pi.tool task with every hook. The model's call waits bash's foreground
// window; one commit decides whether it returns the result or the task posts it.

import { randomUUID } from "node:crypto";
import { type Context, withAbortSignal } from "@earendil-works/chord/context";
import { copyJson } from "@earendil-works/chord/json";
import {
  defineDoc,
  defineTask,
  executeToolInTask,
  LiveDoc,
  type JsonObject,
  type TaskId,
  type TaskRuntime,
  ToolTask,
  type ToolExecutionApi,
  type ToolExecutionResult,
  type ToolRegistration,
  type Tx,
} from "@earendil-works/pi-durable";
import { CODEMODE_CALLS_MAX, codemodeOverflow } from "../../../tool_projection";
import { delayMsForStep, fmtWait } from "./backoff.ts";
import { middleElide } from "./status.ts";

export const SCRIPT_TASK = "recurse.script";
const SCRIPT_MEMO = "recurse.script";
const MAX_TIMER_MS = 3_600_000;

export type ScriptInput = {
  key: string;
  scriptId: string;
  /** The model's codemode tool task, which waits for the script. */
  caller: TaskId;
  callId: string;
  code: string;
  startedAt: number;
};

type Running = { phase: "run"; step: number; noticeAt: number | null };
type ScriptCheckpoint =
  | Running
  | { phase: "deliver" }
  | { phase: "notify"; message: string };

type ScriptResult = { event: "exit" | "stopped"; gone: true };

// The handoff between the waiting call and the task. Retires with the task.
const ScriptDoc = defineDoc<{
  /** Set by the call's first check, so the call can watch the document. */
  waiting?: true;
  /** Set by the call when it returns without the result. */
  backgroundedAt?: number;
  /** Set by the task when the call is still to return it. */
  result?: JsonObject;
}>({
  kind: "recurse.script",
  version: 1,
  scope: "task",
  initial: () => ({}),
  checkpointWhen: () => false,
});

type Watch = {
  input: ScriptInput;
  stop: AbortController;
  backgrounded: boolean;
  waitStep?: number;
  wake?: () => void;
};

type Runtime = TaskRuntime<ScriptInput, ScriptCheckpoint, ScriptResult, object>;

type ScriptsOptions = {
  /** The codemode tool the task runs. */
  tool(): ToolRegistration | undefined;
  /** Submit a notice once per request id; `endsWait` ends a `wait`. */
  notice(
    runtime: Runtime,
    key: string,
    requestId: string,
    text: string,
    endsWait: boolean,
    context: Context,
  ): Promise<void>;
  schedule(key: string): readonly number[] | undefined;
};

/** Whether a script task's checkpoint shows it backgrounded: it has a
 * still-running deadline or a completion notice to post. */
export function scriptBackgrounded(checkpoint: unknown): boolean {
  const state = checkpoint as ScriptCheckpoint | undefined;
  return (
    state?.phase === "notify" ||
    (state?.phase === "run" && state.noticeAt !== null)
  );
}

/** A script's first line of code, bounded, to name it in notices and lists. */
export function scriptLabel(code: string): string {
  const line =
    code
      .split("\n")
      .map((each) => each.trim())
      .find((each) => each && !each.startsWith("// @options")) ?? "";
  return middleElide(line, 200);
}

function resultText(result: ToolExecutionResult): string {
  const text = (result.output ?? []).flatMap((part) =>
    part.type === "text" ? [part.text] : [],
  );
  const diagnostics = (result.diagnostics ?? []).map(
    (diagnostic) => `[${diagnostic.severity}] ${diagnostic.message}`,
  );
  return [...text, ...diagnostics].join("\n");
}

function textResult(text: string, isError = false): ToolExecutionResult {
  return { output: [{ type: "text", text }], ...(isError && { isError }) };
}

const backgrounded = (id: string, after = "") =>
  textResult(
    `Script still running${after} — backgrounded as script \`${id}\`. End your message; you will be notified with its result.`,
  );

/** Remove the live slots of the calls a script task made, as a settling
 * tool call removes those below it. */
async function dropSlots(runtime: Runtime, tx: Tx): Promise<void> {
  const live = await tx.doc(LiveDoc, runtime.conversationId);
  const nested = live.nestedTools;
  if (!nested) return;
  const removed = new Set<unknown>([runtime.taskId]);
  for (const slot of nested)
    if (removed.has(slot.parentTaskId)) removed.add(slot.taskId);
  for (let index = nested.length - 1; index >= 0; index--)
    if (removed.has(nested[index]!.parentTaskId)) nested.splice(index, 1);
  if (nested.length === 0) delete live.nestedTools;
}

/** Abort the nested calls a script left running, as a settling call does. */
async function abortCalls(runtime: Runtime, context: Context): Promise<void> {
  const owned = (await runtime.ownedTasks(context)).filter(
    (record) => record.kind === ToolTask.definition.name,
  );
  await Promise.all(
    owned.map((record) => runtime.abortOwned(record.id, context)),
  );
}

/** Resolve when `caller` is terminal; never when the wait itself fails, so
 * a Harness close leaves the task to resume. */
function callerEnded(runtime: Runtime, caller: TaskId, context: Context) {
  return runtime.waitForTask(caller, context).then(
    () => "caller" as const,
    () => new Promise<never>(() => {}),
  );
}

/** Resolve at `until` or on wake(); reject when the task is aborted. */
function wakeup(
  watch: Watch,
  until: number | null,
  runtime: Runtime,
): Promise<"wake"> {
  return new Promise((resolve, reject) => {
    const signal = runtime.signal;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (error?: unknown) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      if (watch.wake === done) watch.wake = undefined;
      if (error === undefined) resolve("wake");
      else reject(error);
    };
    const done = () => finish();
    const abort = () => finish(signal.reason ?? new Error("aborted"));
    if (signal.aborted) return abort();
    if (until !== null)
      timer = setTimeout(
        done,
        Math.min(MAX_TIMER_MS, Math.max(0, until - runtime.now())),
      );
    watch.wake = done;
    signal.addEventListener("abort", abort, { once: true });
  });
}

export function createScripts(options: ScriptsOptions) {
  const watches = new Map<string, Watch>();
  let closing = false;
  // Scripts started by then may not background, and stop if they did.
  let heldAt = -Infinity;
  const held = (input: ScriptInput) => input.startedAt <= heldAt;

  // Post a due still-running notice, or move the schedule after a wait
  // timeout, as for background shells; returns the next checkpoint.
  async function remind(
    runtime: Runtime,
    watch: Watch,
    state: Running,
    since: number,
    context: Context,
  ): Promise<Running> {
    const schedule = options.schedule(watch.input.key);
    const now = runtime.now();
    const at = (step: number, from = now) => ({
      phase: "run" as const,
      step,
      noticeAt: from + delayMsForStep(step, schedule),
    });
    if (watch.waitStep !== undefined) {
      const step = Math.max(state.step, watch.waitStep + 1);
      watch.waitStep = undefined;
      return at(step);
    }
    if (state.noticeAt === null) return at(0, since);
    if (now < state.noticeAt) return state;
    const { scriptId, code, key } = watch.input;
    const seconds = Math.round((now - since) / 1000);
    await options.notice(
      runtime,
      key,
      `script:${scriptId}:running:${state.step}`,
      `Script \`${scriptId}\` (${scriptLabel(code)}) still running after ${fmtWait(seconds < 60 ? seconds : Math.round(seconds / 60) * 60)}; you will be notified with its result.`,
      false,
      context,
    );
    return at(state.step + 1);
  }

  async function run(
    input: ScriptInput,
    initial: Running,
    runtime: Runtime,
    context: Context,
  ): Promise<void> {
    const tool = options.tool();
    if (!tool) throw new Error("codemode is not installed");
    const stop = new AbortController();
    const watch: Watch = { input, stop, backgrounded: false };
    watches.set(input.scriptId, watch);
    const quit = () => stop.abort(runtime.signal.reason);
    runtime.signal.addEventListener("abort", quit, { once: true });
    const call = {
      type: "toolCall" as const,
      id: input.callId,
      name: "codemode",
      arguments: { code: input.code },
    };
    const running = executeToolInTask(
      runtime,
      call,
      tool,
      { code: input.code },
      withAbortSignal(stop.signal, context),
    ).then(
      (result) => ({ result }),
      (error: unknown) => ({ error }),
    );
    try {
      let state = initial;
      const backgroundedAt = async () =>
        (await runtime.snapshot(ScriptDoc, runtime.taskId, context))
          ?.backgroundedAt;
      let since = await backgroundedAt();
      // Invariant: Until backgrounded, a script lives only as long as the
      // call that waits for it.
      let caller =
        since === undefined
          ? callerEnded(runtime, input.caller, context)
          : undefined;
      let ended = false;
      for (;;) {
        if (since !== undefined && held(input)) {
          ended = true;
          stop.abort(new Error("the safety circuit breaker opened"));
          break;
        }
        if (since !== undefined) {
          watch.backgrounded = true;
          const next = await remind(runtime, watch, state, since, context);
          if (next !== state) {
            state = next;
            await runtime.commit(
              () => ({ status: "running", checkpoint: next }),
              context,
            );
          }
        }
        const woke = await Promise.race([
          running,
          ...(caller ? [caller] : []),
          wakeup(watch, since === undefined ? null : state.noticeAt, runtime),
        ]);
        watch.wake?.();
        if (typeof woke === "object") break;
        if (woke !== "caller") continue;
        caller = undefined;
        since = await backgroundedAt();
        if (since === undefined) {
          ended = true;
          stop.abort(new Error("its codemode call ended"));
          break;
        }
      }
      const settled = await running;
      // Invariant: A script halted for shutdown decides nothing; the Harness
      // close aborts runtime.signal, ending this invocation, and the next
      // open resumes it (the restart case of the background-script test).
      if (closing && !ended)
        await new Promise((_resolve, reject) => {
          const signal = runtime.signal;
          if (signal.aborted) reject(signal.reason);
          signal.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          });
        });
      await abortCalls(runtime, context);
      if (ended && watches.get(input.scriptId) === watch)
        watches.delete(input.scriptId);
      const result =
        "error" in settled
          ? textResult(`Script failed: ${String(settled.error)}`, true)
          : "kind" in settled.result
            ? textResult("Script failed: codemode cannot park", true)
            : (copyJson(settled.result, {
                omitUndefinedProperties: true,
              }) as ToolExecutionResult);
      await runtime.commit(async (tx) => {
        await dropSlots(runtime, tx);
        if (ended)
          return {
            status: "terminal",
            outcome: {
              status: "completed",
              result: { event: "stopped", gone: true },
            },
          };
        const doc = await tx.doc(ScriptDoc, runtime.taskId);
        if (doc.backgroundedAt === undefined) {
          doc.result = result as JsonObject;
          return { status: "running", checkpoint: { phase: "deliver" } };
        }
        const details = result.details as JsonObject | undefined;
        if (Array.isArray(details?.calls))
          await tx.appendEntry(runtime.conversationId, {
            kind: "recurse.script-calls",
            data: {
              caller: input.caller,
              calls: details.calls.slice(0, CODEMODE_CALLS_MAX),
              overflow: codemodeOverflow(details.calls) as JsonObject | null,
            },
          });
        const verb = result.isError ? "failed" : "finished";
        const message = `Script \`${input.scriptId}\` (${scriptLabel(input.code)}) ${verb}:\n${resultText(result)}`;
        return {
          status: "running",
          checkpoint: {
            phase: "notify",
            message,
          },
        };
      }, context);
    } finally {
      runtime.signal.removeEventListener("abort", quit);
      if (watches.get(input.scriptId) === watch) watches.delete(input.scriptId);
    }
  }

  const done = (event: ScriptResult["event"]) => ({
    status: "terminal" as const,
    outcome: {
      status: "completed" as const,
      result: { event, gone: true as const },
    },
  });

  const ScriptTask = defineTask<ScriptInput, ScriptCheckpoint, ScriptResult>({
    name: SCRIPT_TASK,
    version: 1,
    initial: () => ({ phase: "run", step: 0, noticeAt: null }),
    phases: {
      run: (task, runtime, context) =>
        run(task.input, task.state.checkpoint as Running, runtime, context),
      // The call reads the result from the handoff document; it retires
      // with this task once the call has ended.
      deliver: async (task, runtime, context) => {
        await callerEnded(runtime, task.input.caller, context);
        await runtime.commit(() => done("exit"), context);
      },
      notify: async (task, runtime, context) => {
        const { message } = task.state.checkpoint as Extract<
          ScriptCheckpoint,
          { phase: "notify" }
        >;
        await options.notice(
          runtime,
          task.input.key,
          `script:${task.input.scriptId}:exit`,
          message,
          true,
          context,
        );
        await runtime.commit(() => done("exit"), context);
      },
    },
    abort: async (task, runtime, context) => {
      watches.delete(task.input.scriptId);
      await abortCalls(runtime, context);
      await runtime.commit(async (tx) => {
        await dropSlots(runtime, tx);
        return {
          status: "terminal",
          outcome: {
            status: "aborted",
            reason: "stopped",
            result: { event: "stopped", gone: true },
          },
        };
      }, context);
    },
  });

  /** Run a script for the model's codemode call: its result when it ends
   * within `waitMs`, else, when `slot()` allows, a backgrounded notice. */
  async function call(
    key: string,
    code: string,
    api: ToolExecutionApi,
    waitMs: number,
    slot: () => boolean,
    context: Context,
  ): Promise<ToolExecutionResult> {
    const memo = await api.memo<{ id: string; at: number }>(
      SCRIPT_MEMO,
      { id: randomUUID().slice(0, 8), at: api.now() },
      context,
    );
    const input: ScriptInput = {
      key,
      scriptId: memo.id,
      caller: api.taskId,
      callId: api.callId,
      code,
      startedAt: memo.at,
    };
    const id = await api.createTask(
      ScriptTask,
      input,
      { key: "script", ownership: { kind: "conversation" }, background: true },
      context,
    );
    // Invariant: One commit reads both the task's result and the
    // background mark, so exactly one of the call and the task delivers.
    const decide = (late: boolean) =>
      api.commit(async (tx) => {
        const current = await tx.task(id);
        // Invariant: `deliver` ends the task only after this call ends, so a
        // terminal task seen here posted (or stopped) the result itself.
        if (current?.state.status === "terminal") {
          const outcome = current.state.outcome;
          const event =
            outcome.status === "completed"
              ? (outcome.result as ScriptResult).event
              : "stopped";
          return event === "exit"
            ? backgrounded(input.scriptId)
            : textResult(`Script \`${input.scriptId}\` was stopped.`, true);
        }
        const doc = await tx.doc(ScriptDoc, id);
        if (!doc.waiting) doc.waiting = true;
        if (doc.result)
          return copyJson(doc.result) as unknown as ToolExecutionResult;
        if (
          !late ||
          (doc.backgroundedAt === undefined && (!slot() || held(input)))
        )
          return undefined;
        doc.backgroundedAt ??= api.now();
        return backgrounded(
          input.scriptId,
          ` after ${Math.round(waitMs / 1000)}s`,
        );
      }, context);
    const early = await decide(false);
    if (early) return early;
    let changed = false;
    let wake = () => {};
    const handoff = await api.watchDoc(ScriptDoc, id, context);
    handoff?.start(async () => {
      changed = true;
      wake();
    });
    try {
      let deadline = Date.now() + waitMs;
      for (;;) {
        changed = false;
        const late = Date.now() >= deadline;
        const decided = await decide(late);
        if (decided) {
          const watch = watches.get(input.scriptId);
          if (watch && late) watch.backgrounded = true;
          return decided;
        }
        if (late) deadline = Date.now() + waitMs;
        if (changed) continue;
        await new Promise<void>((resolve) => {
          const signal = context.abortSignal;
          const timer = setTimeout(done, Math.max(0, deadline - Date.now()));
          function done() {
            clearTimeout(timer);
            signal?.removeEventListener("abort", done);
            resolve();
          }
          wake = done;
          signal?.addEventListener("abort", done, { once: true });
        });
        context.abortSignal?.throwIfAborted();
      }
    } finally {
      await handoff?.stop();
    }
  }

  /** Backgrounded scripts this process runs for `key`. */
  function running(key: string): ScriptInput[] {
    return [...watches.values()]
      .filter((watch) => watch.backgrounded && watch.input.key === key)
      .map((watch) => watch.input);
  }

  return {
    task: ScriptTask,
    call,
    running,
    active: () => watches.size > 0,
    /** A wait timeout used `step`: move each script's next notice later. */
    waited(key: string, step: number): void {
      for (const watch of watches.values()) {
        if (!watch.backgrounded || watch.input.key !== key) continue;
        watch.waitStep = Math.max(watch.waitStep ?? 0, step);
        watch.wake?.();
      }
    },
    /** Keep scripts started so far from backgrounding, and stop those that
     * did: a safety circuit breaker opened. */
    hold(): void {
      heldAt = Date.now();
      for (const watch of watches.values()) watch.wake?.();
    },
    /** Halt running scripts before shells close, without deciding them. */
    shutdown(): void {
      closing = true;
      for (const watch of watches.values())
        watch.stop.abort(new Error("the server is shutting down"));
    },
    release(key: string): void {
      for (const [id, watch] of watches)
        if (watch.input.key === key) watches.delete(id);
    },
  };
}
