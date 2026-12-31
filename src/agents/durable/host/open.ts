// @tla specs/tla/conversation/ConversationRun.tla: Boundary/Promote select all/one steer.
// Open settings/environment, extensions, storage, root, side forks, live row,
// interrupted commands and held clear input, then resume; close on failure.
// Side conversations open as forks followed in their parent's Harness.
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { Models, MutableModels } from "@earendil-works/pi-ai";
import type {
  Conversation,
  Extension,
  Harness,
  Tx,
} from "@earendil-works/pi-durable";
import type { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import type { DurableHost } from "./host.ts";
import type { LiveRow } from "../follow.ts";
import type { Reporter } from "../report.ts";
import type { RequestCaptures } from "../request_capture.ts";
import { modelRef, requireModel } from "../model_selection";
import { stampMessage } from "../../runtime";
import { INFO, WARNING } from "../../../observability/runtime_logging";
import {
  awaitedSpan,
  slowSpan,
  startOpenPhase,
} from "../../../observability/slow-span";
import { resumeClear, submitHeld, type ClearState } from "./clear.ts";
import { syncAgent } from "./send.ts";
import { draft } from "./submission.ts";
import { questionTasks } from "./plugin_tasks";
import {
  CONTEXT_RETENTION_MS,
  failureLog,
  installHooks,
  installTools,
  type Tools,
} from "./registry.ts";
import { runtime, type Runtime } from "./load.ts";
import { DurableActivity } from "../activity";
import { abortable, modelStep, modelTracing } from "../../../utils";
import type { AgentOwner, Resources } from "./owner";
import { closeHarness, closePi } from "./close";

type Rec = Record<string, unknown>;
type Inspection = Awaited<ReturnType<Harness["inspect"]>>;

const SLOW_OPEN_MS = 250;

export interface Opened {
  activity: DurableActivity;
  row: LiveRow;
  harness: Harness;
  registry: Tools["registry"];
  conversation: Conversation;
  compact(target?: Conversation): Promise<string>;
  close(options?: { shellStop?: Promise<void> }): Promise<void>;
  shells: ReturnType<Runtime["createShells"]>;
  files: Tools["files"];
  permissionAnswer: Tools["permissionAnswer"];
  captures: RequestCaptures;
  reviewCaptures: RequestCaptures;
  storage: SqliteStorage;
  reporter: Reporter | null;
  /** Set once resume() ran: queued input may be promoted. */
  ready: boolean;
  end?: Awaited<Harness["closed"]>;
  /** A side conversation's parent; its Harness belongs to that parent. */
  parent?: string;
  /** The extension a side fork adds to its parent's selection. */
  side: Extension;
  /** The agent's run hooks: on new input (send.ts) and when a run ends. */
  runHooks: ReturnType<typeof installHooks>["runHooks"];
  /** Provider session id → conversation id, for request capture. */
  sessions: Map<string, string>;
  /** Side session id → its parent's session id, sent to providers instead. */
  parentSessions: Map<string, string>;
  /** Each followed Durable conversation of this Harness, by its id. */
  followed: Map<string, Conversation>;
  /** Durable conversation id → the conversation id that owns it. */
  owners: Map<string, string>;
  /** The side conversations following this Harness, by side cid. */
  attached: Map<string, Promise<Opened>>;
}

export interface Opening extends Pick<
  Opened,
  "row" | "sessions" | "parentSessions" | "followed" | "owners" | "attached"
> {
  cid: string;
  /** The conversation's record when the open began. */
  conv: Rec;
  models: MutableModels;
  requestModels?: Models;
  model: ReturnType<typeof modelRef>;
  effort: string;
  /** The conversation's workdir: the cwd until the agent changes it. */
  cwd: string;
  /** The conversation's session.sqlite. */
  path: string;
  /** The agent environment its tools run with. */
  env: Record<string, string>;
  /** A requested clear; once rotated, its held input awaits submission. */
  clear: ClearState | undefined;
  activity?: DurableActivity;
  /** Stopped first by every close, so no report pass commits after it. */
  reporter?: Reporter | null;
  storage?: SqliteStorage;
  harness?: Harness;
  conversation?: Conversation;
}

/** Wall costs and overlapping open context, never exclusive CPU attribution. */
class OpenTiming {
  private readonly started: number;
  private mark: number;
  private envMark: number;
  private rootMark?: number;
  private focusWaitMs = 0;
  private readonly phases: Rec = {};
  /** Environment and storage costs, logged only for a slow open. */
  private readonly detail: Record<string, number> = {};
  private readonly scope: ReturnType<typeof startOpenPhase>;

  constructor(
    private readonly now: () => number,
    cid: string,
  ) {
    this.started = this.mark = this.envMark = now();
    this.scope = startOpenPhase(cid);
  }

  begin(name: string): void {
    this.scope.begin(name);
  }

  close(): void {
    this.scope.close();
  }

  /** End phase `name`, which began where the previous phase ended. */
  readonly phase = (name: string): void => {
    const at = this.now();
    this.phases[`${name}_ms`] = Math.round(at - this.mark);
    this.mark = this.envMark = at;
  };

  /** End a root subphase without changing the enclosing root phase. */
  rootStep(name: string): void {
    const at = this.now();
    this.phases[`root_${name}_ms`] = Math.round(
      at - (this.rootMark ?? this.mark),
    );
    this.rootMark = at;
  }

  /** Charge admission waits separately from the phase that yielded. */
  async focusWait(wait: () => Promise<void>): Promise<void> {
    const started = this.now();
    await wait();
    const elapsed = this.now() - started;
    this.focusWaitMs += elapsed;
    this.mark += elapsed;
    this.envMark += elapsed;
  }

  /** Add `ms` to environment step `name`. */
  readonly env = (name: string, ms: number): void => {
    const key = `env_${name}_ms`;
    this.detail[key] = (this.detail[key] ?? 0) + Math.round(ms);
  };

  /** End environment step `name`, which began at the previous step's end. */
  envStep(name: string): void {
    const at = this.now();
    this.env(name, at - this.envMark);
    this.envMark = at;
  }

  /** Start the next environment step now, after self-timed work. */
  envRestart(): void {
    this.envMark = this.now();
  }

  readonly storage = (costs: Record<string, number | undefined>): void => {
    for (const [name, value] of Object.entries(costs))
      if (value !== undefined)
        this.detail[`storage_${name}`] = Math.round(value);
  };

  log(host: DurableHost, cid: string): void {
    const total = Math.round(this.mark - this.started);
    host.deps.log(
      "durable_open",
      {
        cid,
        ...this.phases,
        focus_wait_ms: Math.round(this.focusWaitMs),
        ...(total > SLOW_OPEN_MS ? this.detail : {}),
        total_ms: total,
      },
      total > SLOW_OPEN_MS ? WARNING : INFO,
    );
  }
}

/** Failed cleanup leaves the allocation with the owner. */
export async function openHarness(
  owner: AgentOwner,
  background: boolean,
  allocated: Resources,
): Promise<Opened> {
  const { host, cid } = owner;
  const timing = new OpenTiming(
    host.deps.openClock ?? (() => performance.now()),
    cid,
  );
  try {
    return await openSteps(owner, background, allocated, timing);
  } catch (error) {
    timing.begin("cleanup");
    try {
      if (allocated.handle) await closeHarness(host, cid, allocated);
      else await allocated.partial?.();
      delete allocated.partial;
      delete allocated.handle;
    } catch (cause) {
      host.deps.log("durable_close_failed", { cid, error: String(cause) });
      if (error instanceof Error && error.cause === undefined)
        error.cause = cause;
    }
    throw error;
  } finally {
    timing.close();
  }
}

async function openSteps(
  owner: AgentOwner,
  background: boolean,
  allocated: Resources,
  timing: OpenTiming,
): Promise<Opened> {
  const { host, cid, ended } = owner;
  const wait = focusYield(host, cid, background);
  const yieldToFocus = () => abortable(timing.focusWait(wait), ended);
  await yieldToFocus();
  const { rt, ...setup } = await prepare(owner, timing, yieldToFocus);
  ended.throwIfAborted();
  timing.begin("tools");
  const target: Opening = {
    ...setup,
    cid,
    row: { pending: [], shells: new Map() },
    sessions: new Map(),
    parentSessions: new Map(),
    followed: new Map(),
    owners: new Map(),
    attached: new Map(),
  };
  const tools = await awaitedSpan("durable_install_tools", cid, () =>
    installTools(host, rt, target, yieldToFocus, timing.phase),
  );
  const close = closer(host, target, tools);
  allocated.partial = close;
  timing.begin("safety");
  const hooks = slowSpan("durable_install_hooks", cid, () =>
    installHooks(host, rt, target, tools),
  );
  timing.phase("safety");
  await yieldToFocus();
  modelStep("AgentOwner", "OpenPrepare", owner.trace);
  const harness = await openStorage(host, rt, target, tools, hooks, timing);
  ended.throwIfAborted();
  const conversation = await openRoot(
    host,
    rt,
    target,
    tools.scripts.prepare.bind(tools.scripts),
    timing,
  );
  ended.throwIfAborted();
  timing.phase("root");
  timing.begin("track");
  const opened = slowSpan("durable_handle", cid, () =>
    handle(host, rt, target, tools, hooks, close),
  );
  await attachForks(host, rt, cid, opened);
  const tracking = await follow(host, cid, rt, opened, target.conv, () => {
    if (!tools.shells.hasActiveScripts()) void tools.scripts.idle();
  });
  await awaitedSpan("pi_track_projection", cid, () => tracking.track());
  timing.phase("track");
  timing.begin("recover");
  // Invariant: A killed server's daemon took its groups with it; their setsid
  // descendants die by launch id before any task resumes. One not proven gone
  // fails the open (and keeps the records), so the next open retries.
  const pending = await rt.recoverInterruptedCommands(
    harness,
    tools.shellState,
    context,
  );
  if (pending.length)
    throw new Error(
      `processes of an interrupted command survived: ${pending.join(", ")}`,
    );
  ended.throwIfAborted();
  timing.phase("recover");
  timing.begin("resume");
  await restoreRecordedOn(host, rt, cid, harness, conversation);
  if (target.clear?.rotated) {
    await submitHeld(host, cid, target.clear, opened);
    // Invariant: /view waits for this open, then serves these as queued.
    await tracking.track();
  }
  const inspection = await awaitedSpan("pi_inspect", cid, () =>
    harness.inspect(context),
  );
  await showShells(host, rt, target, inspection);
  opened.activity.start(inspection);
  if (typeof target.conv.revived_from === "string") {
    // Invariant: A revived store never keeps its archived OFF document, whose
    // revision a new record could repeat; a later OFF commits after this open.
    const revive = await harness.snapshot(
      rt.ReviveDoc,
      conversation.id,
      context,
    );
    if (revive?.archive !== target.conv.revived_from)
      await rt.setSafetyReviewOff(conversation, false, context);
    await rt.settleRevive(
      harness,
      conversation,
      target.storage!,
      target.conv.revived_from,
      target.cwd,
    );
  }
  await tools.refreshOnce();
  ended.throwIfAborted();
  delete allocated.partial;
  allocated.handle = opened;
  void harness.closed.then((end) => {
    opened.end = end;
  });
  for (const note of owner.stops)
    note.stopped = await host.abortRun(cid, opened, note.run);
  ended.throwIfAborted();
  slowSpan("durable_resume", cid, () => harness.resume());
  timing.phase("resume");
  timing.log(host, cid);
  opened.ready = true;
  void tracking.retrack();
  void opened.reporter?.kick();
  return opened;
}

/** A background open's yield to focused opens, within one overall budget. */
function focusYield(
  host: DurableHost,
  cid: string,
  background: boolean,
): () => Promise<void> {
  const deadline = performance.now() + host.focusWaitMs;
  let expired = false;
  return async () => {
    if (background && !expired && performance.now() < deadline)
      expired = !(await host.yieldToFocus(cid, deadline));
  };
}

/** Settings, a clear stopped while archiving, the storage directory, the
 * agent environment and the publish collection. */
async function prepare(
  owner: AgentOwner,
  timing: OpenTiming,
  yieldToFocus: () => Promise<void>,
) {
  const { host, cid } = owner;
  timing.begin("runtime");
  const conv = slowSpan("durable_load_record", cid, () => host.deps.load(cid));
  if (conv === null || !host.owns(conv))
    throw new Error(`not a durable conversation: ${cid}`);
  const rt = await runtime();
  const models = await host.models();
  timing.phase("runtime");
  timing.begin("env_settings");
  const [modelId, effort] = host.deps.settings(conv);
  const model = modelRef(modelId);
  requireModel(models, model);
  const cwd = String(conv.workdir ?? host.deps.dataDir);
  const path = host.storagePath(cid);
  timing.envStep("settings");
  timing.begin("env_clear");
  const clear = await resumeClear(host, cid);
  timing.envStep("clear");
  timing.begin("env_dir");
  await slowSpan("env_dir_mkdir_call", cid, () =>
    mkdir(join(path, ".."), { recursive: true, mode: 0o700 }),
  );
  timing.envStep("dir");
  await yieldToFocus();
  timing.begin("env_build");
  owner.beforeGuard();
  const env = await slowSpan("durable_agent_env_call", cid, () =>
    host.deps.agentEnv(conv, timing.env),
  );
  timing.envRestart();
  timing.begin("env_files");
  // Invariant: Every run, resumed or new, runs on an open Harness: publishing
  // works from its first tool call, as TurnPrep's admission gives a Pi turn.
  owner.beforeGuard();
  await host.deps.admitFiles?.(conv);
  timing.envStep("files");
  timing.phase("env");
  return { rt, conv, models, model, effort, cwd, path, env, clear };
}

/** The open's close: sides, captures, the Harness (or its unopened storage),
 * the live row, then the tools' processes and threads. */
function closer(
  host: DurableHost,
  target: Opening,
  tools: Tools,
): Opened["close"] {
  const { cid, row, attached } = target;
  let released = false;
  return async (options = {}) => {
    // Invariant: The reporter stops before the Harness closes; a pass it
    // overtakes ends quietly and resumes on the next open (report.ts).
    target.reporter?.close();
    // Invariant: Read before the live rows go: this decides whether a stopped
    // server is woken to resume this conversation.
    await target.activity?.close(
      host.deleting(cid) || host.owners.get(cid)?.phase.is === "clearing",
    );
    tools.warmer.close();
    host.cacheWarmers.delete(tools.warmer);
    for (const [side, handle] of attached)
      await host.owner(side).detachSide(handle);
    attached.clear();
    await tools.captures.close();
    await tools.reviewCaptures.close();
    try {
      const pi = target.harness ?? target.storage;
      if (pi) await closePi(pi, cid);
    } finally {
      if (host.liveRows.get(cid) === row) {
        host.liveRows.delete(cid);
        host.reconcileCacheWarmers();
        host.views?.drop(cid);
        host.reportHolds.closed(cid, host.closing);
        if (
          row.runId !== undefined ||
          row.shells.size ||
          row.questions?.listed.size
        )
          host.deps.rowChanged?.(cid);
      }
      if (!released) {
        await tools.release(options.shellStop);
        released = true;
      }
    }
  };
}

/** Open the conversation's storage, then a Harness on it. */
async function openStorage(
  host: DurableHost,
  rt: Runtime,
  target: Opening,
  tools: Tools,
  hooks: ReturnType<typeof installHooks>,
  timing: OpenTiming,
): Promise<Harness> {
  const { cid, row } = target;
  timing.begin("storage");
  const storage = await host.messageSearch.withStores([target.path], () =>
    rt.openWorkerSqliteStorage(
      host.sqlite(rt),
      target.path,
      (code) => host.deps.log("durable_write_refused", { cid, code }, WARNING),
      timing.storage,
      false,
      false,
      cid,
      (error) =>
        host.deps.log(
          "durable_store_reindexed",
          { cid, error: String(error), repair: "REINDEX, then open again" },
          WARNING,
        ),
    ),
  );
  target.storage = storage;
  modelStep("AgentOwner", "OpenAttach", host.owner(cid).trace);
  timing.phase("storage");
  timing.begin("harness");
  const { registry, context: contextExtension } = tools;
  const { side } = hooks;
  // Invariant: Match Pi: idle admission starts only the oldest input; a
  // running turn receives all queued steers together at its next boundary.
  target.requestModels = rt.shareParentSession(hooks.models, (id) =>
    target.parentSessions.get(id),
  );
  target.harness = await rt.Harness.open(
    storage,
    {
      models: rt.withRequestedEffort(
        rt.withCurrentToolNamesReplayed(
          rt.captureRequests(target.requestModels, tools.captures),
          tools.fallbackSummary,
        ),
        tools.turn,
      ),
      registry,
      settings: {
        // Invariant: Only side forks select the side extension.
        get extensions() {
          return registry
            .snapshot()
            .installed()
            .filter((extension) => extension.name !== side.name);
        },
        get steeringMode() {
          return row.runId !== undefined ? "all" : "one-at-a-time";
        },
        get compaction() {
          return contextExtension.compaction;
        },
        contextRetentionMs: CONTEXT_RETENTION_MS,
      },
      env: tools.env,
      onReport: (report) => {
        const { error } = report;
        const task = "task" in report ? report.task : undefined;
        host.deps.log("durable_extension_report", {
          cid,
          type: report.kind,
          ...(task ? { task: Number(task.id), kind: task.kind } : {}),
          error: error instanceof Error ? error.message : String(error),
        });
      },
    },
    context,
  );
  timing.phase("harness");
  return target.harness;
}

/** The root conversation, with script tools ready if it offered codemode, imported
 * settings sanitized and the report generation recorded. */
async function openRoot(
  host: DurableHost,
  rt: Runtime,
  target: Opening,
  prepareScripts: () => Promise<void>,
  timing: OpenTiming,
): Promise<Conversation> {
  const { conv, model, effort } = target;
  const worktreeEnvironment = conv.worktree_environment;
  const harness = target.harness!;
  timing.begin("root_conversation");
  const conversation = await awaitedSpan("pi_root", target.cid, () =>
    harness.root(context, {
      agent: {
        model,
        thinkingLevel: effort as never,
        cwd: target.cwd,
        modelTools: { add: [] },
      },
      init: async (tx, id) => {
        if (typeof worktreeEnvironment === "string")
          (await tx.doc(rt.EnvironmentsDoc, id)).cwds[worktreeEnvironment] =
            target.cwd;
      },
    }),
  );
  target.conversation = conversation;
  // A crash may have left the replacement root without its settlement mark.
  const archive = conv.revived_from;
  if (target.clear?.rotated && typeof archive === "string") {
    const revive = await harness.snapshot(
      rt.ReviveDoc,
      conversation.id,
      context,
    );
    if (revive?.archive !== archive || !revive.settled)
      await conversation.commit(async (tx) => {
        Object.assign(await tx.doc(rt.ReviveDoc, conversation.id), {
          archive,
          settled: true,
        });
      }, context);
  }
  // Compatibility: a conversation without modelTools was started when every
  // request had these tools. It keeps them: OpenAI models are told never to
  // call a tool that goes away.
  const agent = await harness.snapshot(rt.AgentDoc, conversation.id, context);
  if (agent?.modelTools === undefined)
    await conversation.commit(async (tx) => {
      const stored = await tx.doc(rt.AgentDoc, conversation.id);
      stored.modelTools = { add: ["artifact", "recurse_settings"] };
    }, context);
  timing.rootStep("conversation");
  timing.begin("root_snapshot");
  const live = await awaitedSpan("pi_live_snapshot", target.cid, () =>
    harness.snapshot(rt.LiveDoc, conversation.id, context),
  );
  timing.rootStep("snapshot");
  timing.begin("root_mcp");
  if (live?.tools?.some((slot) => slot.name === "codemode"))
    await prepareScripts().catch(
      failureLog(host, target.cid)("durable_script_recovery_failed"),
    );
  timing.rootStep("mcp");
  timing.begin("root_import");
  // Invariant: Foreign stored settings are never trusted. Do this before
  // recovery/resume.
  if (
    typeof conv.revived_from === "string" &&
    (await host.archive.get(conv.revived_from))?.origin_path
  ) {
    const { sanitizeImported } = await import("../index");
    if (
      await sanitizeImported(
        harness,
        conversation,
        model,
        effort as never,
        conv.revived_from,
        context,
      )
    )
      await rt.setSafetyReviewOff(conversation, false, context);
  }
  timing.rootStep("import");
  timing.begin("root_report");
  await rt.ensureReportGeneration(harness, conversation);
  timing.rootStep("report");
  return conversation;
}

/** The open handle, with its run reporter, following its root. */
function handle(
  host: DurableHost,
  rt: Runtime,
  target: Opening,
  tools: Tools,
  hooks: ReturnType<typeof installHooks>,
  close: Opened["close"],
): Opened {
  const { cid } = target;
  const harness = target.harness!;
  const conversation = target.conversation!;
  const storage = target.storage!;
  const deliver = host.deps.report;
  const reporter = (target.reporter =
    deliver === undefined
      ? null
      : new rt.Reporter({
          child: cid,
          harness,
          conversation,
          storage,
          deliver: (report) => deliver(cid, report),
          log: (event, fields) => host.deps.log(event, fields),
          onCaughtUp: () => {
            target.activity?.refresh();
            void host.owners.get(cid)?.tryClear(true);
          },
          holds: host.reportHolds,
        }));
  target.followed.set(String(conversation.id), conversation);
  target.owners.set(String(conversation.id), cid);
  const activity = (target.activity = new DurableActivity(
    join(target.path, "..", "activity"),
    (kind) => tools.registry.snapshot().task(kind),
    () =>
      // Input no model can run and reports no parent accepts must not keep an
      // instance awake.
      (reporter !== null && !reporter.caughtUp && !reporter.failing) ||
      [...target.owners.values()].some((id) => {
        const row = host.liveRows.get(id);
        return Boolean(
          row?.runId ||
          (row?.queued && row.modelError === undefined) ||
          [...(row?.shells.values() ?? [])].some(
            (shell) => shell.left !== "quiet",
          ),
        );
      }),
    (error) =>
      host.deps.log(
        "durable_activity_failed",
        { cid, error: String(error) },
        WARNING,
      ),
  ));
  return {
    activity,
    row: target.row,
    harness,
    registry: tools.registry,
    conversation,
    compact: (compacted = conversation) =>
      tools.context.compact(harness, compacted, context),
    close,
    shells: tools.shells,
    files: tools.files,
    permissionAnswer: tools.permissionAnswer,
    captures: tools.captures,
    reviewCaptures: tools.reviewCaptures,
    storage,
    reporter,
    ready: false,
    sessions: target.sessions,
    parentSessions: target.parentSessions,
    followed: target.followed,
    owners: target.owners,
    attached: target.attached,
    side: hooks.side,
    runHooks: hooks.runHooks,
  };
}

// Invariant: An open document follows a record that requests ON, for a root
// and each side fork, so service input is admitted again after a restart or a
// failed commit left an older OFF document. Checked inside the commit.
async function restoreRecordedOn(
  host: DurableHost,
  rt: Runtime,
  cid: string,
  harness: Opened["harness"],
  conversation: Conversation,
): Promise<void> {
  if (await rt.safetyReviewOff(harness, conversation, context))
    await rt.setSafetyReviewOff(
      conversation,
      false,
      context,
      undefined,
      () => !host.safetyRequestedOff(cid),
    );
}

/** Follow every stored side fork, or drop it if its side conversation is
 * gone. */
async function attachForks(
  host: DurableHost,
  rt: Runtime,
  cid: string,
  opened: Opened,
): Promise<void> {
  const { harness, conversation, attached } = opened;
  // Invariant: Every fork is followed before resume(), so its resumed work
  // is attributed and recovered like any conversation's; a fork whose side
  // conversation is gone is dropped instead, so it never runs again.
  for (const [side, fork] of Object.entries(
    await rt.sideForks(harness, conversation),
  )) {
    const forked = await harness.conversation(
      fork.conversation as Conversation["id"],
      context,
    );
    if (host.deps.load(side, ["side_of"])?.side_of !== cid || !forked)
      await rt.dropFork(harness, conversation, side);
    else
      attached.set(
        side,
        attachSide(host, side, cid, opened, forked, fork.sessionId),
      );
  }
  await Promise.all(attached.values());
}

/** Show the root's shell tasks and open questions in its live row. */
async function showShells(
  host: DurableHost,
  rt: Runtime,
  target: Opening,
  inspection: Inspection,
): Promise<void> {
  const { row, cid } = target;
  const conversation = target.conversation!;
  // Invariant: Before resume() no task runs, so no shell task changes until
  // the commit listener above takes over.
  for (const { record } of inspection.tasks) {
    const shell = rt.listedShell(record.kind, record.input, record.state);
    if (shell && record.conversationId === conversation.id)
      row.shells.set(record.id, shell);
    if (record.conversationId === conversation.id)
      row.questions?.update(record);
  }
  if (row.runId !== undefined || row.shells.size || row.questions?.listed.size)
    host.deps.rowChanged?.(cid);
}

/** Keep `opened`'s live row and queue current from its commits. */
async function follow(
  host: DurableHost,
  cid: string,
  rt: Runtime,
  opened: Opened,
  conv: Rec,
  onIdle?: () => void,
) {
  const { row } = opened;
  row.questions = questionTasks(host, opened);
  host.liveRows.set(cid, row);
  return rt.followConversation({
    events: host.deps.events,
    cid,
    harness: opened.harness,
    conversation: opened.conversation,
    row,
    reporter: opened.reporter,
    root: opened.parent === undefined,
    ready: () => opened.ready,
    state: () => ({
      closing: host.closing,
      rotating: host.owners.get(cid)?.phase.is === "clearing",
      deleting: host.deleting(cid),
    }),
    current: () => host.liveRows.get(cid) === row,
    activityChanged: () => {
      host.reconcileCacheWarmers();
      opened.activity.refresh();
    },
    committed: (publication) => {
      if (opened.parent === undefined) {
        opened.activity.committed(publication);
        host.messageSearch.schedule(host.searchTarget(cid), publication);
      }
    },
    usageRecorded: (usage) => host.deps.usageRecorded?.(cid, usage),
    contextChanged: () => host.invalidatePromptCache(cid),
    syncAgent: () => syncAgent(host, cid, opened.harness, opened.conversation),
    clearPending: () => {
      void host.owners.get(cid)?.tryClear();
    },
    onIdle: () => {
      onIdle?.();
      host.owners.get(cid)?.used();
    },
    model: () => {
      const ref = modelRef(host.deps.settings(host.deps.load(cid) ?? conv)[0]);
      return { provider: ref.provider, model: ref.modelId };
    },
    log: (event, fields, level) => host.deps.log(event, fields, level),
    rowChanged: () => host.deps.rowChanged?.(cid),
    viewChanged: () => host.viewChanged(cid),
    safetyChanged: () => host.deps.safetyChanged?.(cid),
    questionAsked: (question) => host.deps.questionAsked?.(cid, question),
    runEnded: (end) => opened.runHooks.settled(end),
    ...(modelTracing && {
      traceInstance: `${cid}-${Bun.hash(host.storagePath(cid)).toString(36)}`,
    }),
    prsCreated: (urls, since) => host.deps.prsCreated?.(cid, urls, since),
    sideReply:
      opened.parent && host.deps.sideReply
        ? (key) => host.deps.sideReply!(cid, key)
        : undefined,
    replyFinished:
      host.deps.replyFinished &&
      ((reply, text, current, requests) => {
        const allowed = () => current() && !host.owners.get(cid)?.clear;
        host.deps.replyFinished!(cid, text, allowed, (missing) =>
          reportMissingImages(host, cid, rt, opened, {
            reply,
            missing,
            allowed,
            repaired: requests.some((id) => id.startsWith(REPAIR_REQUEST)),
          }),
        );
      }),
  });
}

/** A side conversation: its fork, followed in the parent's open Harness. */
export async function openSide(
  owner: AgentOwner,
  parent: string,
): Promise<Opened> {
  const { host, cid, ended } = owner;
  const main = await host.open(parent);
  ended.throwIfAborted();
  const known = main.attached.get(cid);
  if (known !== undefined) return known;
  const { conversation, sessionId } = await (
    await runtime()
  ).forkSide(main.harness, main.conversation, cid, main.side);
  ended.throwIfAborted();
  if (host.owners.get(parent)?.handle !== main)
    throw new Error(
      "The main conversation closed while creating the side conversation. Try again.",
    );
  const side = attachSide(host, cid, parent, main, conversation, sessionId);
  main.attached.set(cid, side);
  return side;
}

async function attachSide(
  host: DurableHost,
  cid: string,
  parent: string,
  main: Opened,
  conversation: Conversation,
  sessionId: string,
): Promise<Opened> {
  const rt = await runtime();
  main.sessions.set(sessionId, cid);
  const parentSession = (
    await main.harness.snapshot(rt.ProviderDoc, main.conversation.id, context)
  )?.sessionId;
  if (
    parentSession !== undefined &&
    (await conversation.agent(context)).extensions.includes(main.side)
  )
    main.parentSessions.set(sessionId, parentSession);
  main.followed.set(String(conversation.id), conversation);
  main.owners.set(String(conversation.id), cid);
  await rt.ensureReportGeneration(main.harness, conversation);
  await restoreRecordedOn(host, rt, cid, main.harness, conversation);
  const row: LiveRow = { pending: [], shells: new Map() };
  let stopTracking = () => undefined as void;
  const opened: Opened = {
    ...main,
    row,
    conversation,
    parent,
    reporter: null,
    compact: () => main.compact(conversation),
    close: async () => {
      stopTracking();
      if (host.liveRows.get(cid) === row) {
        host.liveRows.delete(cid);
        host.reconcileCacheWarmers();
        host.views?.drop(cid);
        if (row.runId !== undefined) host.deps.rowChanged?.(cid);
      }
    },
    ready: true,
  };
  const tracking = await follow(
    host,
    cid,
    rt,
    opened,
    host.deps.load(cid) ?? {},
  );
  stopTracking = tracking.stop;
  await tracking.track();
  return opened;
}

const REPAIR_REQUEST = "reply-image-repair:";

// Report a reply's unreadable images: with review ON, one reviewed repair turn
// (never for a repair's own reply); otherwise a note for the next turn.
async function reportMissingImages(
  host: DurableHost,
  cid: string,
  rt: Runtime,
  { conversation, registry, parent }: Opened,
  report: {
    reply: string;
    missing: string[];
    allowed: () => boolean;
    repaired: boolean;
  },
): Promise<void> {
  const { reply, missing, allowed } = report;
  const listed = missing.map((href) => JSON.stringify(href)).join(", ");
  // Invariant: A write in an idle conversation with a nonempty inbox can
  // promote queued input; admit only while idle, read in the same commit.
  const idle = async (tx: Tx) =>
    (await tx.doc(rt.LiveDoc, conversation.id)).run === undefined &&
    !(await tx.doc(rt.InboxDoc, conversation.id)).items.length &&
    allowed();
  const held = (requestId: string, content: string, note: boolean) =>
    draft({
      content: stampMessage({ content, origin: "platform" }, cid),
      requestId,
      note,
    });
  const publish =
    !parent &&
    registry
      .snapshot()
      .tools()
      .some(({ tool }) => tool.name === "publish");
  if (!report.repaired) {
    const requestId = `${REPAIR_REQUEST}${reply}`;
    const submitted = await rt.submitReviewed(
      conversation,
      held(
        requestId,
        `Images in your last reply could not be opened: ${listed}. Fix each path${publish ? " or publish the file" : ""}, or remove the reference, then reply with the corrected message.`,
        false,
      ),
      () => host.reviewDisabled || host.safetyRequestedOff(cid),
      context,
      idle,
    );
    host.deps.log(
      submitted === null
        ? "reply_image_repair_not_admitted"
        : "reply_image_repair_admitted",
      { cid, request_id: requestId },
    );
    if (submitted !== null) return;
  }
  await conversation.commit(async (tx) => {
    if (!(await idle(tx))) return;
    await conversation.admit(
      tx,
      held(
        `reply-image-notice:${reply}`,
        `Images in your last reply could not be opened: ${listed}. Check the path${publish ? ", publish the file," : ""} or remove the reference.`,
        true,
      ),
    );
  }, context);
}
