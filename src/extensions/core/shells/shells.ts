// Shell tasks use only agent env/private overrides; notices are checkpointed
// before idempotent submission. Commands die with the Harness's pi-env daemon,
// so a resumed task reports its command lost. Run abort stops only foreground;
// background abort/Stop processes stop tasks. ShellHandoff steps.

import { Type } from "typebox";
import { randomUUID } from "node:crypto";
import { readdir, rmdir, stat } from "node:fs/promises";
import type { Context } from "@earendil-works/chord/context";
import type { Connection } from "@earendil-works/pi-env";
import {} from "@earendil-works/pi-ai";
import {
  type ConversationId,
  defineExtension,
  defineTask,
  defineTool,
  type DocumentReader,
  type Extension,
  InboxDoc,
  type Harness,
  type HarnessInspection,
  type SubmissionId,
  type JsonObject,
  type TaskId,
  type TaskRuntime,
  type ToolExecutionApi,
  type ToolExecutionResult,
  type ToolRegistration,
  UsageDoc,
} from "@earendil-works/pi-durable";
import { RecurseUsageDoc } from "../context/durable-compaction.ts";
import { delayMsForStep, fmtWait } from "./backoff.ts";
import { fileSize, readRange } from "./fileio.ts";
import {
  MonitorWakeCoalescer,
  type MonitorWakeConfig,
} from "./monitor-notifications.ts";
import {
  type Notifier,
  type Shell,
  type ShellConfig,
  type ShellEnvironment,
  ShellRegistry,
} from "./registry.ts";
import { TOOL_CALL_ID_ENV } from "./launch.ts";
import {
  LAUNCH_ENV,
  type LaunchSweep,
  sweepLocalLaunches,
} from "./launch_sweep.ts";
import { RegistryStore } from "./persist.ts";
import { maskedStream, modelStep } from "../../../utils";
import { LOG_ENVIRONMENT, logRef, middleElide } from "./status.ts";
import {
  createScripts,
  SCRIPT_TASK,
  type ScriptInput,
  scriptLabel,
} from "./scripts.ts";

export const SHELL_TASK = "recurse.shell";
/** The tool-task memo holding a bash call's launch id. */
const LAUNCH_MEMO = "recurse.shell";
const REMOTE_LAUNCH_MEMO = "recurse.shell.remote";

// Call-specific run and publish ownership ids. The launch's 32 hex digits
// form a stable, unique run id across resume.
function callEnvironment(
  call: { launch: string; callId: string } | undefined,
): Record<string, string> {
  if (call === undefined) return { [LAUNCH_ENV]: "" };
  return {
    [LAUNCH_ENV]: call.launch,
    [TOOL_CALL_ID_ENV]: call.callId,
    RECURSE_RUN_ID: call.launch.replaceAll("-", ""),
  };
}
const OUTPUT_CHUNK_BYTES = 256 * 1024;
const MAX_TIMER_MS = 3_600_000;
const WAIT_POLL_MS = 2_000;
/** A wait this long no longer holds the waiting agent's ancestors' reports. */
const LONG_WAIT_SECONDS = 3600;

type DurableShellScope = {
  /** Stable per Recurse conversation; one registry per key. */
  key: string;
  cwd: string;
  /** The whole environment shells start with. */
  env: Record<string, string>;
  // Registry settings captured when the scope's registry is created.
  config?: Partial<ShellConfig>;
  /** A credential masked in streamed (partial) output before it is reported. */
  hidden?: string;
};

export type ShellsOptions = {
  scope(
    api: { conversationId: ConversationId } & DocumentReader,
    context: Context,
  ): Promise<DurableShellScope>;
  // Exclusive shell-store directory, stable across restarts.
  stateDir: string;
  /** The environment commands run on; without it each registry owns a local daemon. */
  connection?: () => Connection;
  /** The remote environment (absent: current) a call runs on, and its cwd there. */
  environmentFor?(
    api: { conversationId: ConversationId } & DocumentReader,
    label: string | undefined,
    context: Context,
  ): Promise<{ environment: ShellEnvironment; cwd: string } | undefined>;
  /** Kills setsid descendants by launch id; the local process table by default. */
  sweepLaunches?: LaunchSweep;
  /** Stop a group left on `environment`; false keeps the record for a retry. */
  stopRemote?(environment: string, pgid: number): Promise<boolean>;
  monitor?: Partial<MonitorWakeConfig>;
  report?(error: unknown): void;
  /** The codemode tool background scripts run. */
  script?(): ToolRegistration | undefined;
  /** A wait of at least LONG_WAIT_SECONDS started (true) or ended (false). */
  longWait?(waiting: boolean): void;
};

type Ownership = {
  shellId: string;
  pid: number;
  pgid: number;
  logPath: string;
  command: string;
  startedAt: number;
  /** Ran on a remote environment; absent in tasks of earlier versions. */
  remote?: boolean;
};

type ShellInput = Ownership & {
  key: string;
  mode: "background" | "monitor";
  /** First still-running notice; null for monitors, which get none. */
  noticeAt: number | null;
  backgroundedAt: number;
  inactivityMs: number;
  /** The bash call's launch id; absent in tasks of earlier versions. */
  launch?: string;
};

type ShellCheckpoint =
  | {
      phase: "watch";
      step: number;
      noticeAt: number | null;
      quietSince: number;
      reminders: number;
      batches: number;
    }
  | { phase: "notify"; message: string }
  | { phase: "stop" };

type ShellResult = { event: "exit" | "lost" | "stopped"; gone: boolean };

type Watch = {
  registry: ShellRegistry;
  shell: Shell;
  exit?: string;
  monitor?: MonitorWakeCoalescer;
  batches: { id: string; message: string; chatty: boolean }[];
  wake?: () => void;
  // Wait timeout step; move the next still-running notice one step later.
  waitStep?: number;
};

const bashSchema = Type.Object({
  command: Type.String(),
  monitor: Type.Optional(
    Type.Boolean({
      description: "Stream progress batches; set at launch.",
    }),
  ),
  background: Type.Optional(
    Type.Boolean({
      description: "Return immediately with a shell id.",
    }),
  ),
  inactivityReminderSeconds: Type.Optional(
    Type.Integer({
      minimum: 0,
      maximum: 86_400,
      description:
        "No-output reminder delay in seconds (default 1800); 0 disables.",
    }),
  ),
  limit: Type.Optional(
    Type.Integer({
      minimum: 1,
      maximum: 2000,
      description: "Max output lines (default 2000).",
    }),
  ),
});

const BASH_DESCRIPTION =
  "Run a shell command; long calls auto-background. Output: 2000 lines, 50 KiB foreground or 16 KiB on background/monitor exit; read full logs with read. Monitor batches cost turns: print state changes, not heartbeats; identical lines are suppressed. For reminders, use a monitored sleep loop with dated output; for goals, print only while unmet. Stop unneeded process groups with kill -- -<pgid>. At the live-shell limit, wait, read logs or stop a group; don't launch polling shells.";

const WAIT_DESCRIPTION =
  "Wait for background shells; wait/notice intervals: 5m, 10m, 30m, 1h, 3h, then 6h.";

/** Wait-interrupt notice: user input arrived, so the wait ends at once while
 * still-live shells keep their completion notification guarantee. */
function userInputWaitText(count: number): string {
  return `User message arrived — ending the wait. ${count} backgrounded shell${count === 1 ? "" : "s"} still running; their completion will still notify.`;
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

function ownershipOf(shell: Shell & { pid: number }): Ownership {
  return {
    shellId: shell.id,
    pid: shell.pid,
    pgid: shell.pid,
    logPath: shell.logPath,
    command: shell.command,
    startedAt: shell.startedAt,
    ...(shell.environment ? { remote: true } : {}),
  };
}

function inactivityMs(seconds: number | undefined, fallbackMs: number): number {
  if (seconds === 0) return 0;
  return Math.max(0, (seconds ?? fallbackMs / 1000) * 1000);
}

/** Conversation growth so far: new input, cache-write and output tokens of
 * every model response, Pi's and Recurse's compaction summaries included. */
async function conversationTokens(
  reader: DocumentReader,
  conversationId: ConversationId,
  context: Context,
): Promise<number> {
  const [pi, recurse] = await Promise.all([
    reader.snapshot(UsageDoc, conversationId, context),
    reader.snapshot(RecurseUsageDoc, conversationId, context),
  ]);
  const models = [
    ...Object.values(pi?.models ?? {}),
    ...Object.values(recurse?.models ?? {}),
  ] as Partial<Record<"input" | "cacheWrite" | "output", unknown>>[];
  let tokens = 0;
  for (const usage of models)
    for (const value of [usage.input, usage.cacheWrite, usage.output])
      if (typeof value === "number") tokens += value;
  return tokens;
}

function lostText(input: ShellInput): string {
  return `Shell \`${input.shellId}\` (${middleElide(input.command, 300)}) was stopped because the server restarted; its exit status is unknown.\nLog: ${logRef(input)}`;
}

/** Resolve at `until`, on wake(), or reject when the invocation is signaled. */
function nextEvent(
  watch: Watch,
  until: number | undefined,
  now: number,
  signal: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (error?: unknown) => {
      if (timer) clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      if (watch.wake === done) watch.wake = undefined;
      if (error === undefined) resolve();
      else reject(error);
    };
    const done = () => finish();
    const abort = () => finish(signal.reason ?? new Error("aborted"));
    if (until !== undefined)
      timer = setTimeout(
        done,
        Math.min(MAX_TIMER_MS, Math.max(0, until - now)),
      );
    watch.wake = done;
    signal.addEventListener("abort", abort, { once: true });
  });
}

export function createShells(host: ShellsOptions) {
  const registries = new Map<string, ShellRegistry>();
  const envs = new Map<string, Record<string, string>>();
  const watches = new Map<string, Watch>();
  // Invariant: Non-timeout wait outcomes reset the per-scope timeout count.
  const waitCalls = new Map<string, number>();
  // Invariant: Scope-owned notices retain wait-ending flags and in-flight
  // posts.
  const notices = new Map<
    string,
    { ids: Map<SubmissionId, boolean>; posting: Set<Promise<unknown>> }
  >();
  const noticesOf = (key: string) => {
    let entry = notices.get(key);
    if (!entry)
      notices.set(key, (entry = { ids: new Map(), posting: new Set() }));
    return entry;
  };
  // Count queued inbox items, dropping notices already removed.
  async function queued(
    reader: DocumentReader,
    key: string,
    conversationId: ConversationId,
    context: Context,
  ) {
    const entry = noticesOf(key);
    await Promise.all(entry.posting);
    const items =
      (await reader.snapshot(InboxDoc, conversationId, context))?.items ?? [];
    const present = new Set(items.map((item) => item.id));
    for (const id of entry.ids.keys())
      if (!present.has(id)) entry.ids.delete(id);
    let answers = 0;
    let others = 0;
    for (const item of items) {
      const ends = entry.ids.get(item.id);
      if (ends === undefined && item.mode !== "write") others++;
      else if (ends) answers++;
    }
    return { answers, others };
  }
  // Invariant: registry.run spawns synchronously with these launch/call ids.
  let launching: { launch: string; callId: string } | undefined;
  let closing = false;
  const report = (error: unknown) => {
    try {
      host.report?.(error);
    } catch {}
  };

  // Invariant: Tasks own notices; drop registry ticks/recovery notices.
  // Acknowledge completions immediately because the task, not the store,
  // delivers them.
  const notifier = (key: string): Notifier => ({
    send(text, opts) {
      if (opts.completion) {
        const id = opts.completion.id;
        queueMicrotask(() => {
          void registries.get(key)?.acknowledgeCompletions([id]).catch(report);
        });
        const watch = watches.get(id);
        if (!watch) return;
        watch.exit = text;
        watch.monitor?.dispose();
        watch.wake?.();
      } else if (opts.monitor) {
        watches
          .get(opts.monitor.shellId)
          ?.monitor?.send(opts.monitor.shellId, opts.monitor.lines);
      }
    },
    error: (message) => report(new Error(`[pi-bg-shell] ${message}`)),
  });

  function registryFor(scope: DurableShellScope): ShellRegistry {
    if (closing)
      throw new Error("Shells are shutting down; no new commands can start.");
    envs.set(scope.key, scope.env);
    let registry = registries.get(scope.key);
    if (!registry) {
      const key = scope.key;
      registry = new ShellRegistry(
        notifier(key),
        {
          // Invariant: Use only the conversation override file, never the
          // host's.
          environmentFile: scope.env.RECURSE_AGENT_ENV_FILE,
          agentTempDir: scope.env.RECURSE_AGENT_TMPDIR,
          ...scope.config,
          shell: "/usr/bin/env",
          // On an environment: only the agent's remote environment over the
          // environment's own HOME and PATH, never the server's variables.
          shellArgs: (command, env, remote) => [
            ...(remote ? [] : ["-i"]),
            ...Object.entries({
              ...(remote ? {} : envs.get(key)),
              ...callEnvironment(launching),
              ...(remote ? env : {}),
            })
              .filter(
                ([name, value]) => ENV_NAME.test(name) && value !== undefined,
              )
              .map(([name, value]) => `${name}=${value}`),
            "bash",
            "-c",
            command,
          ],
        },
        new RegistryStore(host.stateDir, key, { keepTerminated: 0 }),
        {
          ownerId: key,
          environment: () => envs.get(key) ?? {},
          scripts: () => scripts.running(key).length,
          connection: host.connection?.(),
        },
      );
      registries.set(key, registry);
    }
    return registry;
  }

  function watch(registry: ShellRegistry, shell: Shell): Watch {
    const entry: Watch = { registry, shell, batches: [] };
    if (shell.mode === "monitor") {
      entry.monitor = new MonitorWakeCoalescer((message, details) => {
        entry.batches.push({
          id: details.monitorBatchId,
          message,
          chatty: details.chatty,
        });
        entry.wake?.();
      }, host.monitor);
    }
    watches.set(shell.id, entry);
    modelStep("ShellHandoff", "Watch", shell.id);
    return entry;
  }

  // closing: abort, shutdown or release drops the watch.
  function unwatch(shellId: string, closing = false): void {
    const entry = watches.get(shellId);
    if (!entry) return;
    entry.monitor?.dispose();
    watches.delete(shellId);
    modelStep("ShellHandoff", "Unwatch", shellId, { params: { c: closing } });
  }

  type Runtime = TaskRuntime<ShellInput, ShellCheckpoint, ShellResult, object>;

  async function post(
    runtime: Runtime,
    input: ShellInput,
    event: string,
    content: string,
    context: Context,
  ) {
    // Spec: Still-running/inactivity notices do not end a wait.
    await notice(
      runtime,
      input.key,
      `shell:${input.shellId}:${event}`,
      content,
      !/^(running|idle):/.test(event),
      context,
    );
    modelStep("ShellHandoff", "Post", input.shellId);
  }

  async function notice(
    runtime: Pick<Runtime, "conversation" | "conversationId"> & DocumentReader,
    key: string,
    requestId: string,
    content: string,
    endsWait: boolean,
    context: Context,
  ) {
    const conversation = await runtime.conversation(
      runtime.conversationId,
      context,
    );
    if (!conversation)
      throw new Error(`conversation ${runtime.conversationId} is gone`);
    const entry = noticesOf(key);
    // Spec: shellNotice marks stored text through pi-messages; provider
    // adapters rebuild text without that mark.
    const part = { type: "text" as const, text: content, shellNotice: true };
    const posting = conversation
      .submit(
        { type: "input", content: [part], whenBusy: "steer", requestId },
        context,
      )
      .then((submission) => entry.ids.set(submission.id, endsWait));
    entry.posting.add(posting);
    try {
      await posting;
    } finally {
      entry.posting.delete(posting);
    }
    await queued(runtime, key, runtime.conversationId, context);
  }

  const scripts = createScripts({
    tool: () => host.script?.(),
    notice,
    schedule: (key) => registries.get(key)?.cfg.scheduleSeconds,
  });

  const done = (event: ShellResult["event"], gone: boolean) => ({
    status: "terminal" as const,
    outcome: { status: "completed" as const, result: { event, gone } },
  });

  const ShellTask = defineTask<ShellInput, ShellCheckpoint, ShellResult>({
    name: SHELL_TASK,
    version: 1,
    initial: (input): ShellCheckpoint => {
      modelStep("ShellHandoff", "Handoff", input.shellId);
      return {
        phase: "watch",
        step: 0,
        noticeAt: input.noticeAt,
        quietSince: input.backgroundedAt,
        reminders: 0,
        batches: 0,
      };
    },
    phases: {
      watch: async (task, runtime, context) => {
        const input = task.input;
        const entry = watches.get(input.shellId);
        if (!entry) {
          // Invariant: A shell unknown to this process ran in a departed
          // host's daemon, which killed its group when it exited.
          await post(runtime, input, "lost", lostText(input), context);
          await runtime.commit(() => {
            modelStep("ShellHandoff", "Lost", input.shellId);
            return done("lost", true);
          }, context);
          return;
        }
        const { registry, shell } = entry;
        const withReminder = async (text: string, chatty = false) => {
          registry.reminders.advance(
            await conversationTokens(runtime, runtime.conversationId, context),
          );
          const notes = [
            chatty ? registry.reminders.advice("chatty-monitor") : undefined,
            registry.backgroundShellReminder(),
          ];
          return [text, ...notes.filter((note) => note)].join("\n\n");
        };
        let state = task.state.checkpoint;
        const advance = async (next: typeof state) => {
          state = next;
          await runtime.commit(
            () => ({ status: "running", checkpoint: next }),
            context,
          );
        };
        for (;;) {
          if (entry.exit !== undefined) {
            const message = await withReminder(entry.exit);
            await runtime.commit(() => {
              modelStep("ShellHandoff", "Checkpoint", input.shellId);
              return {
                status: "running",
                checkpoint: { phase: "notify", message },
              };
            }, context);
            return;
          }
          const batch = entry.batches.shift();
          if (batch) {
            await post(
              runtime,
              input,
              `monitor:${state.batches}`,
              await withReminder(batch.message, batch.chatty),
              context,
            );
            entry.monitor?.turnEnded(new Set([batch.id]));
            await advance({ ...state, batches: state.batches + 1 });
            continue;
          }
          const now = runtime.now();
          if (entry.waitStep !== undefined && state.noticeAt !== null) {
            const step = Math.max(state.step, entry.waitStep + 1);
            entry.waitStep = undefined;
            await advance({
              ...state,
              step,
              noticeAt:
                now + delayMsForStep(step, registry.cfg.scheduleSeconds),
            });
            continue;
          }
          if (state.noticeAt !== null && now >= state.noticeAt) {
            const running = await registry.stillRunningText(shell);
            if (entry.exit !== undefined) continue;
            await post(
              runtime,
              input,
              `running:${state.step}`,
              await withReminder(running),
              context,
            );
            const step = state.step + 1;
            await advance({
              ...state,
              step,
              noticeAt:
                now + delayMsForStep(step, registry.cfg.scheduleSeconds),
            });
            continue;
          }
          const quietUntil =
            input.inactivityMs > 0
              ? state.quietSince + input.inactivityMs
              : undefined;
          if (quietUntil !== undefined && now >= quietUntil) {
            let changedAt = state.quietSince;
            try {
              changedAt = Math.max(
                changedAt,
                (await stat(input.logPath)).mtimeMs,
              );
            } catch {}
            if (changedAt > state.quietSince) {
              await advance({ ...state, quietSince: changedAt });
              continue;
            }
            const reminders = state.reminders + 1;
            const text = `[shell ${input.shellId}] still running; no new output for ${Math.floor((now - changedAt) / 1000)}s (reminder ${reminders}). Stop it (whole group): kill -- -${input.pgid}`;
            await post(
              runtime,
              input,
              `idle:${state.reminders}`,
              await withReminder(text),
              context,
            );
            await advance({ ...state, reminders, quietSince: now });
            continue;
          }
          const deadlines = [
            state.noticeAt ?? Infinity,
            quietUntil ?? Infinity,
          ];
          const until = Math.min(...deadlines);
          await nextEvent(
            entry,
            Number.isFinite(until) ? until : undefined,
            now,
            runtime.signal,
          );
        }
      },
      notify: async (task, runtime, context) => {
        const state = task.state.checkpoint;
        await post(runtime, task.input, "exit", state.message, context);
        unwatch(task.input.shellId);
        await runtime.commit(() => {
          modelStep("ShellHandoff", "FinishTask", task.input.shellId);
          return done("exit", true);
        }, context);
      },
      // Invariant: The group of an earlier version's stop retry died with
      // that host's daemon.
      stop: async (_task, runtime, context) => {
        await runtime.commit(() => done("lost", true), context);
      },
    },
    abort: async (task, runtime, context) => {
      const entry = watches.get(task.input.shellId);
      unwatch(task.input.shellId, true);
      // Invariant: A shell this process does not watch died with the daemon
      // that ran it; its setsid descendants still go by launch id.
      await entry?.registry.stop(entry.shell);
      const { launch } = task.input;
      const gone =
        launch === undefined ||
        (await (host.sweepLaunches ?? sweepLocalLaunches)(new Set([launch])))
          .length === 0;
      await runtime.commit(() => {
        modelStep("ShellHandoff", "Abort", task.input.shellId);
        return {
          status: "terminal",
          outcome: {
            status: "aborted",
            reason: gone ? "stopped" : "launch descendants survived",
            result: { event: "stopped", gone },
          },
        };
      }, context);
    },
  });

  const bash = defineTool({
    name: "bash",
    description: BASH_DESCRIPTION,
    parameters: bashSchema,
    async execute(args, api, context): Promise<ToolExecutionResult> {
      const started = performance.now();
      let advisories: string[] = [];
      const result = (
        message: string,
        details: JsonObject = {},
      ): ToolExecutionResult => ({
        output: [
          {
            type: "text",
            text: advisories.length
              ? `${message ? `${message}\n` : ""}${advisories.join("\n")}`
              : message,
          },
        ],
        details: {
          ...details,
          recurseCommandTiming: {
            version: 1,
            commandMs: Math.max(1, Math.round(performance.now() - started)),
          },
        },
      });
      const command = args.command;
      if (typeof command !== "string" || command.trim() === "") {
        return result("Error: `command` must be a non-empty string.");
      }
      const scope = await host.scope(api, context);
      const registry = registryFor(scope);
      const requested = (args as { environment?: unknown }).environment;
      const remote = await host.environmentFor?.(
        api,
        typeof requested === "string" ? requested : undefined,
        context,
      );
      const cwd = remote?.cwd ?? scope.cwd;
      registry.reminders.advance(
        await conversationTokens(api, api.conversationId, context),
      );
      advisories = registry.commandAdvisories(command);
      const mode = args.monitor
        ? "monitor"
        : args.background
          ? "background"
          : "foreground";
      // Invariant: Memoize before spawn so recovery can find setsid descendants
      // by launch id. A remote call's id is kept apart: the local process
      // table never holds its processes, so it is never swept here.
      const launch = await api.memo<string>(
        remote ? REMOTE_LAUNCH_MEMO : LAUNCH_MEMO,
        randomUUID(),
        context,
      );
      // Invariant: Tasks own inactivity reminders; keep the registry timer off.
      launching = { launch, callId: api.callId };
      const shell = registry.run(
        command,
        mode,
        cwd,
        args.limit,
        api.callId,
        remote?.environment,
      );
      using _output = registry.retainOutput(shell);
      launching = undefined;
      const quietMs = inactivityMs(
        args.inactivityReminderSeconds,
        registry.cfg.inactivityReminderMs,
      );
      // Invariant: Watch detached completions before their first event.
      if (mode !== "foreground") watch(registry, shell);
      const note = registry.commandHygieneNote(shell);
      if (note) advisories.push(note);
      await registry.waitForLaunch(shell, context.abortSignal);
      const failure = (text: string) =>
        shell.launchErrorMessage
          ? `Failed to start command in ${cwd}: ${shell.launchErrorMessage}`
          : text;
      if (shell.status === "error") {
        unwatch(shell.id);
        return result(
          shell.launchError === "live-cap"
            ? registry.liveShellCapMessage()
            : failure(`Failed to start command: ${command}`),
        );
      }
      const owner = ownershipOf(shell as Shell & { pid: number });
      const details: JsonObject = {
        shellId: shell.id,
        mode,
        pid: shell.pid ?? null,
        pgid: shell.pgid ?? null,
      };
      const refuse = async (prefix: string) => {
        unwatch(shell.id);
        await registry.discardUnowned(shell);
        return result(`${prefix}; command stopped.`);
      };
      const detach = async (): Promise<boolean> => {
        await registry.flushPersistence(shell);
        const backgroundedAt = shell.backgroundedAt;
        const input: ShellInput = {
          ...owner,
          key: scope.key,
          mode: shell.mode === "monitor" ? "monitor" : "background",
          noticeAt:
            shell.mode === "monitor"
              ? null
              : backgroundedAt +
                delayMsForStep(0, registry.cfg.scheduleSeconds),
          backgroundedAt,
          inactivityMs: quietMs,
          ...(remote ? {} : { launch }),
        };
        try {
          await api.createTask(
            ShellTask,
            input,
            { ownership: { kind: "conversation" }, background: true },
            context,
          );
          return true;
        } catch (error) {
          report(error);
          return false;
        }
      };
      const pgid = String(shell.pgid);
      const on = shell.environment
        ? ` with environment: "${shell.environment.label}"`
        : "";
      const handoff = `Exit output trimmed to ${shell.lineLimit} lines/16 KiB (middle-truncated); full log: ${shell.logPath} — Read with offset/limit${shell.environment ? ` and${LOG_ENVIRONMENT}` : ""} to continue. End your message; you will be notified when done.\nStop it (whole group)${on}: \`kill -- -${pgid}\``;
      const othersReminder = () => {
        const reminder = registry.backgroundShellReminder(shell.id);
        return reminder ? `\n${reminder}` : "";
      };

      if (mode === "monitor") {
        if (!(await detach()))
          return refuse(
            "Failed to start monitored command: its shell task could not be recorded",
          );
        return result(
          `Monitoring shell \`${shell.id}\` (pid ${shell.pid}, pgid ${pgid}). Meaningful complete output lines will arrive as user messages after this turn ends; monitoring continues until the command exits.\nStop it (whole group): kill -- -${pgid}${on}\nLog: ${logRef({ logPath: shell.logPath, remote: shell.environment !== undefined })}${othersReminder()}`,
          details,
        );
      }
      if (mode === "background") {
        if (!(await detach()))
          return refuse(
            "Failed to start background command: its shell task could not be recorded",
          );
        return result(
          `Started shell \`${shell.id}\` (pid ${shell.pid}, pgid ${pgid}) in the background. ${handoff}${othersReminder()}`,
          details,
        );
      }

      const signal = context.abortSignal;
      const abortForeground = () => registry.abortShell(shell);
      if (signal?.aborted) abortForeground();
      else signal?.addEventListener("abort", abortForeground, { once: true });
      let streamed = 0;
      const reportOutput = maskedStream(scope.hidden, (text) =>
        api.output(text),
      );
      let streaming: Promise<void> | undefined;
      const readStream = async () => {
        try {
          const size = await fileSize(shell.logPath);
          if (size <= streamed) return;
          const start = Math.max(streamed, size - OUTPUT_CHUNK_BYTES);
          reportOutput(await readRange(shell.logPath, start, size - start));
          streamed = size;
        } catch {}
      };
      const stream = () => {
        streaming ??= readStream().finally(() => {
          streaming = undefined;
        });
        return streaming;
      };
      const timer = setInterval(stream, 100);
      let waited: "exited" | "timeout";
      try {
        waited = await registry.waitForExit(
          shell,
          registry.cfg.foregroundWaitMs,
        );
      } finally {
        clearInterval(timer);
        await streaming;
        await stream();
        signal?.removeEventListener("abort", abortForeground);
      }
      if (shell.completed) waited = "exited";
      const seconds = Math.round(registry.cfg.foregroundWaitMs / 1000);
      if (waited === "exited") {
        await registry.flushPersistence(shell);
        const out = await registry.trimmedOutput(shell);
        if (shell.status !== "killed" && shell.exitCode === 0)
          return result(out);
        const status =
          shell.status === "killed"
            ? "killed by signal"
            : `exited ${shell.exitCode}`;
        return result(`Command ${status}.\n${out}`);
      }
      const capFull = async () => {
        const recovery = registry.liveShellCapMessage();
        const out = await registry.trimmedOutput(shell);
        await registry.discardUnowned(shell);
        return result(
          `Command still running after ${seconds}s, but the live background-shell limit is full; it was not backgrounded. The command was stopped.\n${recovery}\nOutput so far:\n${out}`,
        );
      };
      if (!registry.canBackgroundify(shell)) return capFull();
      // Invariant: Watch before backgrounding; the registry emits exit only
      // once.
      watch(registry, shell);
      if (!registry.backgroundify(shell)) {
        unwatch(shell.id);
        return capFull();
      }
      if (!(await detach()))
        return refuse(
          "Command exceeded the foreground window, but its shell task could not be recorded",
        );
      const out = await registry.trimmedOutput(shell);
      return result(
        `Command still running after ${seconds}s — backgrounded as shell \`${shell.id}\` (pid ${shell.pid}, pgid ${pgid}). ${handoff}${othersReminder()}\nOutput so far:\n${out}`,
        { ...details, mode: "background" },
      );
    },
  });

  const wait = defineTool({
    name: "wait",
    callers: ["model"],
    // Invariant: Nothing else in the run works while it waits (report_holds.ts).
    executionMode: "sequential",
    description: WAIT_DESCRIPTION,
    parameters: Type.Object({}),
    async execute(_args, api, context): Promise<ToolExecutionResult> {
      const scope = await host.scope(api, context);
      const registry = registryFor(scope);
      const text = (message: string, calls = 0): ToolExecutionResult => {
        waitCalls.set(scope.key, calls);
        return { output: [{ type: "text", text: message }] };
      };
      const answer = async () => {
        const { answers, others } = await queued(
          api,
          scope.key,
          api.conversationId,
          context,
        );
        const running = [
          ...registry.runningDetached(),
          ...scripts.running(scope.key),
        ];
        if (answers > 0)
          return "A backgrounded shell reported; its notice follows this result.";
        if (running.length === 0) return "No backgrounded shells to wait for.";
        if (others > 0) return userInputWaitText(running.length);
        return undefined;
      };
      const schedule = registry.cfg.scheduleSeconds;
      const stepIndex = Math.min(
        waitCalls.get(scope.key) ?? 0,
        schedule.length - 1,
      );
      const seconds = schedule[stepIndex]!;
      const deadline = Date.now() + seconds * 1000;
      const signal = context.abortSignal;
      // Spec: Any inbox change wakes wait; polling covers an inbox not yet
      // created.
      const inbox = await api.watchDoc(InboxDoc, api.conversationId, context);
      let changed = false;
      let wake = () => {};
      inbox?.start(async () => {
        changed = true;
        wake();
      });
      let long = false;
      try {
        for (;;) {
          changed = false;
          const woke = await answer();
          if (woke !== undefined) return text(woke);
          if (signal?.aborted) return text("Wait aborted.");
          if (Date.now() >= deadline) break;
          if (changed) continue;
          if (!long && seconds >= LONG_WAIT_SECONDS) {
            long = true;
            host.longWait?.(true);
          }
          await new Promise<void>((resolve) => {
            const timer = setTimeout(
              done,
              Math.min(WAIT_POLL_MS, deadline - Date.now()),
            );
            function done() {
              clearTimeout(timer);
              signal?.removeEventListener("abort", done);
              resolve();
            }
            wake = done;
            signal?.addEventListener("abort", done, { once: true });
          });
        }
      } finally {
        if (long) host.longWait?.(false);
        await inbox?.stop();
      }
      // Spec: A timeout consumes this schedule step for all running background
      // shells.
      for (const entry of watches.values()) {
        if (entry.registry !== registry || entry.shell.mode !== "background")
          continue;
        entry.waitStep = Math.max(entry.waitStep ?? 0, stepIndex);
        entry.wake?.();
      }
      scripts.waited(scope.key, stepIndex);
      const lines = [
        ...(await registry.stillRunningLines()),
        ...scripts
          .running(scope.key)
          .map(
            (input) =>
              `Script \`${input.scriptId}\` (${scriptLabel(input.code)}) still running.`,
          ),
      ];
      const detail = lines.length > 0 ? `\n${lines.join("\n")}` : "";
      return text(
        `Waited for ${fmtWait(seconds)}. Call wait again to wait longer.${detail}`,
        stepIndex + 1,
      );
    },
  });

  const extension: Extension = defineExtension({
    name: "recurse-shells",
    tools: [bash, wait],
    tasks: [ShellTask, scripts.task],
  });

  return {
    extension,
    task: ShellTask,
    // Run the model's codemode call; long scripts continue in the background.
    async codemode(
      code: string,
      api: ToolExecutionApi,
      context: Context,
    ): Promise<ToolExecutionResult> {
      const scope = await host.scope(api, context);
      const registry = registryFor(scope);
      return scripts.call(
        scope.key,
        code,
        api,
        registry.cfg.foregroundWaitMs,
        () => registry.hasDetachedSlot(),
        context,
      );
    },
    /** Keep scripts started so far, in every conversation these shells
     * serve, from backgrounding; stop those that did. */
    holdScripts(): void {
      scripts.hold();
    },
    // Refuse commands and stop all owned groups, independently of Harness join.
    async shutdown(): Promise<void> {
      scripts.shutdown();
      closing = true;
      for (const id of Array.from(watches.keys())) unwatch(id, true);
      await Promise.all(
        [...registries.values()].map((registry) => registry.shutdown()),
      );
      registries.clear();
      notices.clear();
      waitCalls.clear();
    },
    // Release a reaped registry only after its shell tasks stop.
    async release(key: string): Promise<void> {
      const registry = registries.get(key);
      for (const [id, entry] of watches)
        if (entry.registry === registry) unwatch(id, true);
      registries.delete(key);
      scripts.release(key);
      envs.delete(key);
      notices.delete(key);
      waitCalls.delete(key);
      await registry?.shutdown();
    },
  };
}

// Abort shell and script tasks and await their stop handlers. Return
// proven-gone count and surviving shell or script ids.
export async function stopConversationShells(
  harness: Harness,
  conversationId: ConversationId,
  context: Context,
  inspection?: HarnessInspection,
): Promise<{ stopped: number; pending: string[] }> {
  const tasks = (inspection ?? (await harness.inspect(context))).tasks
    .map((task) => task.record)
    .filter(
      (record) =>
        (record.kind === SHELL_TASK || record.kind === SCRIPT_TASK) &&
        record.conversationId === conversationId,
    );
  await Promise.all(tasks.map((task) => harness.abortTask(task.id, context)));
  let stopped = 0;
  const pending: string[] = [];
  for (const task of tasks) {
    const settled = await harness.waitForTask(
      task.id as TaskId<ShellResult>,
      context,
    );
    const outcome = settled.state.outcome;
    const gone =
      "result" in outcome && outcome.result ? outcome.result.gone : false;
    if (gone) stopped++;
    else
      pending.push(
        (task.input as ShellInput).shellId ??
          (task.input as ScriptInput).scriptId,
      );
  }
  return { stopped, pending };
}

// Before resume, kill what carries the launch ids of interrupted bash calls and
// shell tasks (setsid descendants; their groups died with the old daemon), then
// drop the shell records. One that also clears that environment escapes.
// Returns pids not proven gone.
export async function recoverInterruptedCommands(
  harness: Harness,
  host: Pick<ShellsOptions, "stateDir" | "sweepLaunches" | "stopRemote">,
  context: Context,
): Promise<number[]> {
  const launches = new Set<string>();
  for (const { record } of (await harness.inspect(context)).tasks) {
    const launch =
      record.kind === "pi.tool"
        ? record.memos?.[LAUNCH_MEMO]
        : record.kind === SHELL_TASK
          ? (record.input as Partial<ShellInput>).launch
          : undefined;
    if (typeof launch === "string") launches.add(launch);
  }
  const pending = await (host.sweepLaunches ?? sweepLocalLaunches)(launches);
  if (pending.length) return pending;
  // Invariant: Detached handoff settles accepted ownership snapshots.
  for (const key of await readdir(host.stateDir).catch(() => [] as string[])) {
    const store = new RegistryStore(host.stateDir, key);
    for (const record of await store.readAll()) {
      // Invariant: A remote pgid is that environment's; it is never signalled here.
      if (
        record.machine !== undefined &&
        record.pgid !== undefined &&
        record.status === "running" &&
        !(await host.stopRemote?.(record.machine, record.pgid))
      )
        continue;
      const removed = store.remove(record.id);
      modelStep("ShellHandoff", "Recover", record.id);
      await removed;
    }
    await store.removeStaleTemps();
    await rmdir(store.dir).catch(() => undefined);
  }
  return pending;
}
