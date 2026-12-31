// Direct and nested ToolTask calls share review policy/evidence; direct MCP
// stays blocked. The authenticated host owns identity, policy and the toggle.
// Outcomes survive restart. Sanitized, capped failure details go only to the
// user log and tool view, never to a model or the memo.

import type { Context } from "@earendil-works/chord/context";
import type { Points } from "../shared/extension_points";
import type { Models, Usage } from "@earendil-works/pi-ai";
import { abortable } from "../utils";
import { reviewAccess } from "./models";
import { reviewRows } from "./rows";
import {
  AgentDoc,
  type Conversation,
  defineDoc,
  defineExtension,
  type Extension,
  GenerationTask,
  type Harness,
  hook,
  type SubmissionDraft,
  type SubmissionId,
  type HookApi,
  type JsonObject,
  LiveDoc,
  ProviderDoc,
  ToolTask,
  type ToolExecutionResult,
  type ToolHookCall,
  type Tx,
} from "@earendil-works/pi-durable";
import { formatRedactedLogText } from "../tool_projection";
import { DENIAL_LIMIT, DenialCircuitBreaker } from "./circuit-breaker.ts";
import {
  type SafetyReviewAttempt,
  boundedAttempts,
  classifyReviewFailure,
  commandTimingMs,
  denialMessage,
  DIRECT_MCP_CALL_MESSAGE,
  invalidConfigMessage,
  isMcpTool,
  positiveElapsedMs,
  RESERVED_RESULT_DETAILS,
  reviewFailureMessage,
  safeLog,
} from "./results.ts";
import { loadSafetyConfig, type SafetyConfig } from "./config";
import { isRecurseTool, UNREVIEWED_TOOLS } from "./unreviewed-tools.ts";
import { EnvironmentsDoc } from "../extensions/core/environments";
import { expandToolCallPaths, piToolPath } from "../permissions";
import {
  allowedByPathScope,
  loadTrustedPathScope,
  protectedFileTarget,
  type TrustedPathScope,
} from "./path-scope.ts";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import {
  HOOK_ENVIRONMENT_KEY,
  keepCheckedEnvironment,
} from "../extensions/core/checked_environment";
import { plainEnvironmentOverrides } from "../permissions/overrides";
import {
  isReadOnlyBashCommand,
  safeEnvironmentOverrides,
} from "./read-only-bash.ts";
type OwnedShell = NonNullable<
  ReturnType<Parameters<ToolReview>[1]["shells"]>
>[number];
type ReviewFailureDetail = { message: string; status?: number };
const NOT_STARTED = "Safety review didn't start";
const noReviewer: ToolReview = async () => ({
  allow: true,
  unavailable: {
    reason: NOT_STARTED,
    category: "configuration",
    configurationCode: "not_started",
  },
});

/** Review escape hatch/availability; display state never gates tools. */
const SafetyDoc = defineDoc<{
  off: boolean;
  /** The record's request revision (ConversationStore.writeSafety). */
  rev?: number;
  unavailable?: string;
}>({
  kind: "recurse.safety",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ off: false }),
  checkpointWhen: () => false,
});

type UsageTotals = Omit<Usage, "cost"> & { cost: Usage["cost"] };

type DeniedReviewState = {
  calls: number;
  /** Attempts whose spend the provider did not report. */
  unreportedAttempts: number;
  usage: UsageTotals;
  safetyWaitMs: number;
  // Counted task ids, newest last; resumed calls count only once.
  recent: string[];
  // Run denials persisted to preserve its circuit breaker on resume.
  run?: { key: string; denied: string[] };
};

const MAX_RECENT_DENIALS = 64;

function zeroUsage(): UsageTotals {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

export const DeniedReviewDoc = defineDoc<DeniedReviewState>({
  kind: "recurse.safety-denied",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({
    calls: 0,
    unreportedAttempts: 0,
    usage: zeroUsage(),
    safetyWaitMs: 0,
    recent: [],
  }),
  checkpointWhen: () => false,
});

// Write the escape hatch only for the host's authenticated toggle route. An
// OFF skips review only with the revision of a matching record OFF, and an ON
// never replaces an OFF of a newer revision. `admits` runs inside the commit:
// false writes nothing and returns false.
export function setSafetyReviewOff(
  conversation: Conversation,
  off: boolean,
  context: Context,
  rev?: number,
  admits?: () => boolean,
): Promise<boolean> {
  return conversation.commit(async (tx) => {
    const doc = await tx.doc(SafetyDoc, conversation.id);
    if (admits?.() === false) return false;
    if (!off && doc.off && rev !== undefined && (doc.rev ?? 0) > rev)
      return false;
    doc.off = off;
    if (rev === undefined) delete doc.rev;
    else doc.rev = rev;
    if (off) delete doc.unavailable;
    return true;
  }, context);
}

class Refused extends Error {}

// Admit input only while the document says ON and `refuse()` is false, checked
// in the admission's own commit before and after the submission, which rolls
// back if an OFF was requested meanwhile. `admits` reads other documents in
// that commit. Null when refused.
export async function submitReviewed(
  conversation: Conversation,
  draft: SubmissionDraft,
  refuse: () => boolean,
  context: Context,
  admits?: (tx: Tx) => Promise<boolean>,
): Promise<SubmissionId | null> {
  try {
    return await conversation.commit(async (tx) => {
      if ((await tx.doc(SafetyDoc, conversation.id)).off || refuse())
        return null;
      if (admits && !(await admits(tx))) return null;
      const id = await conversation.admit(tx, draft);
      if (refuse()) throw new Refused();
      return id;
    }, context);
  } catch (error) {
    if (error instanceof Refused) return null;
    throw error;
  }
}

// Read conversation review status for the host's display.
export async function safetyReviewOff(
  harness: Pick<Harness, "snapshot">,
  conversation: Conversation,
  context: Context,
): Promise<boolean> {
  return (
    (await harness.snapshot(SafetyDoc, conversation.id, context))?.off === true
  );
}

// The request revision of an OFF document, for the host's display; undefined
// while ON or without a revision.
export async function safetyOffRevision(
  harness: Pick<Harness, "snapshot">,
  conversation: Conversation,
  context: Context,
): Promise<number | undefined> {
  const state = await harness.snapshot(SafetyDoc, conversation.id, context);
  return state?.off === true ? state.rev : undefined;
}

/** Current bounded, credential-free explanation for the composer. */
export async function safetyReviewUnavailable(
  harness: Pick<Harness, "snapshot">,
  conversation: Conversation,
  context: Context,
): Promise<string | undefined> {
  const state = await harness.snapshot(SafetyDoc, conversation.id, context);
  return state?.off ? undefined : state?.unavailable;
}

type SavedFailure = ReturnType<typeof classifyReviewFailure> & {
  usageLimit?: true;
};

/** Bounded fields of a failure reason; the raw provider text is not kept. */
function savedFailure(reason: string, journalFailure: boolean): SavedFailure {
  return {
    ...classifyReviewFailure(reason, journalFailure),
    ...(/usage|quota|rate.limit|\b429\b/i.test(reason)
      ? { usageLimit: true as const }
      : {}),
  };
}

function unavailableReason(outcome: Outcome): string {
  if (outcome.configurationFailure)
    return outcome.reason === NOT_STARTED
      ? NOT_STARTED
      : "reviewer configuration error";
  const failure =
    outcome.failure ??
    savedFailure(outcome.reason, Boolean(outcome.journalFailure));
  if (failure.stage === "journal") return "reviewer journal error";
  if (failure.usageLimit) return "usage limit";
  if (failure.category === "auth") return "no reviewer login";
  if (failure.category === "unavailable") return "model unavailable";
  if (failure.category === "invalid") return "invalid reviewer response";
  if (failure.category === "timeout") return "review timed out";
  return "provider error";
}

/** Whether the conversation's shell runs a read-only command as written. */
async function readOnlyShellEnvironment(
  agent: DurableSafetyAgent,
  callId: string,
): Promise<boolean> {
  const file = await plainEnvironmentOverrides(agent.env);
  const hooks = agent.hookEnvironment?.local;
  return (
    file !== undefined &&
    safeEnvironmentOverrides([
      ...agent.overrides,
      ...file.names,
      ...(hooks?.names ?? []),
    ]) &&
    (file.path === undefined ||
      keepCheckedEnvironment(file.path, callId, file.text!))
  );
}

type DurableSafetyAgent = {
  // Host conversation id, independent of Durable's numeric id.
  id: string;
  /** Host-owned title, never inferred from tool environment or evidence. */
  title?: string;
  // Conversation tool environment, not the server environment.
  env: NodeJS.ProcessEnv;
  /** Names in `env` the conversation's env tool overrides. */
  overrides: readonly string[];
  /** What hooks set for bash commands, ahead of env.sh, by environment label. */
  hookEnvironment?: Record<
    string,
    { text: string; names: string[]; shown: string[] }
  >;
  /** The working directory the conversation's tools run in. */
  cwd: string;
  /** The environment the conversation's tools run on, when it is not local. */
  environment?: string;
  conversation: Conversation;
  /** Stop the current run without withdrawing queued input. */
  stopRun(): void;
  /** Stop scripts started so far, Harness-wide, outliving this run. */
  stopScripts(): void;
};

type SafetyTrusted = {
  modelPolicy?: string;
  workspaceRoot?: string;
  worktreesRoot?: string;
  tempRoot?: string;
  home?: string;
  dataDir?: string;
  statsRoot?: string;
};

type ToolReview = Points["tool.review"];
type SafetyOptions = {
  reviewDisabled?(): boolean;
  wrapReview?(base: ToolReview): ToolReview;
  complete?(models: Models, id: string): Models["completeSimple"];
  /** Trusted catalog, optionally capture-bound to the reviewed conversation. */
  reviewModels: Models | ((conversationId: string) => Models);
  configDir: string;
  trusted(): SafetyTrusted;
  /** Settings policy for the stored acting identity, never tool env. */
  modelPolicy?(acting: { provider: string; id: string }): Promise<string>;
  /** This agent's shells from the shell registry; undefined if none exists. */
  shells(): readonly OwnedShell[] | undefined;
  /** Resolve the conversation of a hook; a throw blocks the call. */
  agent(api: HookApi, context: Context): Promise<DurableSafetyAgent>;
  /** Whether conversation `id`'s record requests OFF under revision `rev`. */
  reviewOffAllowed(id: string, rev: number): boolean;
  mcpServer?(name: string): string | undefined;
  log?(event: string, fields: Record<string, unknown>): void;
  loadConfig?: (configDir: string) => SafetyConfig | Promise<SafetyConfig>;
  now?: () => number;
};

type Outcome = {
  decision: "allow" | "deny";
  reason: string;
  procedural?: boolean;
  configurationFailure?: boolean;
  journalFailure?: boolean;
  failure?: SavedFailure;
  attempts?: SafetyReviewAttempt[];
  safetyWaitMs?: number;
};

type ReviewResult = { outcome: Outcome; ownerFailure?: ReviewFailureDetail };

type RunState = {
  key: string;
  config: SafetyConfig;
  pathScope: TrustedPathScope | undefined;
  modelPolicy?: string;
  actingModel: { provider: string; id: string } | undefined;
  breaker: DenialCircuitBreaker;
  denied: Set<string>;
  open: boolean;
  stopPending: boolean;
};

const HOOK_ENVIRONMENT_FULL =
  "[pi-safety] Tool call blocked because too many approved commands are waiting to start; try again.";
const CANCELLED = "[pi-safety] Agent run cancelled.";
const BREAKER_OPEN = `[pi-safety] Tool call blocked because the circuit breaker opened after ${DENIAL_LIMIT} denied actions; the current agent run has been stopped.`;

// A call's review is replayed only for the same hook environment.
const memoKey = (callId: string, hookText?: string) =>
  hookText === undefined
    ? `recurse.safety:${callId}`
    : `recurse.safety:${callId}:${createHash("sha256").update(hookText).digest("hex")}`;

function reportedUsage(
  attempts: readonly SafetyReviewAttempt[] | undefined,
): UsageTotals | undefined {
  const reported = (attempts ?? []).flatMap((attempt) =>
    attempt.status === "reported" && attempt.usage ? [attempt.usage] : [],
  );
  if (!reported.length) return undefined;
  return reported.reduce<UsageTotals>(
    (sum, usage) =>
      addUsage(sum, {
        ...usage,
        totalTokens:
          usage.input + usage.output + usage.cacheRead + usage.cacheWrite,
      }),
    zeroUsage(),
  );
}

function addUsage(left: UsageTotals, right: UsageTotals): UsageTotals {
  return {
    input: left.input + right.input,
    output: left.output + right.output,
    cacheRead: left.cacheRead + right.cacheRead,
    cacheWrite: left.cacheWrite + right.cacheWrite,
    totalTokens: left.totalTokens + right.totalTokens,
    cost: {
      input: left.cost.input + right.cost.input,
      output: left.cost.output + right.cost.output,
      cacheRead: left.cost.cacheRead + right.cost.cacheRead,
      cacheWrite: left.cost.cacheWrite + right.cost.cacheWrite,
      total: left.cost.total + right.cost.total,
    },
  };
}

// Memoize reviews before applying decisions; resume never repeats a review.
// Infrastructure failure reports diagnostics and fails open; hook throws block.
// Denied calls skip afterTool: billing lives in the conversation document.
// Circuit-breaker stops preserve queued input and already-committed denials.
export function createDurableSafety(host: SafetyOptions): Extension {
  const review: ToolReview = (call, agent) =>
    (host.wrapReview?.(noReviewer) ?? noReviewer)(call, agent);
  const loadConfig = host.loadConfig ?? loadSafetyConfig;
  const now = host.now ?? (() => performance.now());
  const runs = new Map<string, { key: string; state: Promise<RunState> }>();
  const reviewTails = new Map<string, Promise<void>>();
  const sessions = new WeakMap<Conversation, { id: string }>();
  const started = new Map<
    string,
    { ms: number; ownerFailure?: ReviewFailureDetail }
  >();
  // By task and call: the memo key of a call reviewed with hook variables.
  const memoKeys = new Map<string, string>();

  // A run starts with its first input; a new run gets a fresh denial budget
  // and reloads the policy, as a new Pi agent loop does.
  async function runState(
    key: string,
    api: HookApi,
    context: Context,
  ): Promise<RunState> {
    const live = await api.snapshot(LiveDoc, api.conversationId, context);
    const runKey = String(live?.run?.inputs[0] ?? live?.run?.taskId ?? "none");
    const prior = runs.get(key);
    if (prior?.key === runKey) return prior.state;
    const loading = (async (): Promise<RunState> => {
      // Invariant: Parallel calls share initialization and the denial budget.
      const stored = await api.snapshot(
        DeniedReviewDoc,
        api.conversationId,
        context,
      );
      const trusted = host.trusted();
      const [config, pathScope] = await Promise.all([
        loadConfig(host.configDir),
        loadTrustedPathScope(
          {
            RECURSE_WORKSPACE_ROOT: trusted.workspaceRoot,
            RECURSE_WORKTREES_ROOT: trusted.worktreesRoot,
            RECURSE_AGENT_TMPDIR: trusted.tempRoot,
            CHAT_DATA_DIR: trusted.dataDir,
          },
          host.configDir,
        ),
      ]);
      if (config.error) safeLog(invalidConfigMessage());
      const acting = (await api.snapshot(AgentDoc, api.conversationId, context))
        ?.model;
      const actingModel = acting
        ? { provider: acting.provider, id: acting.modelId }
        : undefined;
      let modelPolicy = trusted.modelPolicy;
      if (actingModel && host.modelPolicy) {
        try {
          modelPolicy = await host.modelPolicy(actingModel);
        } catch {
          // Invariant: Settings failures still try frozen trusted routes.
          modelPolicy ??= "";
        }
      }
      const state: RunState = {
        key: runKey,
        config,
        pathScope,
        modelPolicy,
        actingModel,
        breaker: new DenialCircuitBreaker(),
        denied: new Set(),
        open: false,
        stopPending: false,
      };
      for (const id of stored?.run?.key === runKey ? stored.run.denied : []) {
        state.denied.add(id);
        state.open = state.breaker.recordDenial().open;
      }
      state.stopPending = state.open;
      return state;
    })();
    runs.set(key, { key: runKey, state: loading });
    try {
      return await loading;
    } catch (error) {
      if (runs.get(key)?.state === loading) runs.delete(key);
      throw error;
    }
  }

  async function acquireReviewSlot(key: string): Promise<() => void> {
    let release!: () => void;
    const mine = new Promise<void>((resolve) => {
      release = resolve;
    });
    const prior = reviewTails.get(key) ?? Promise.resolve();
    const tail = prior.then(
      () => mine,
      () => mine,
    );
    reviewTails.set(key, tail);
    await prior;
    return () => {
      release();
      if (reviewTails.get(key) === tail) reviewTails.delete(key);
    };
  }

  async function reviewCall(
    call: ToolHookCall,
    recurseTool: boolean,
    args: Record<string, unknown>,
    api: HookApi,
    agent: DurableSafetyAgent,
    run: RunState,
    safetyStartedMs: number,
    context: Context,
    nested?: { parentCallId: string; mcpServer?: string },
  ): Promise<ReviewResult | undefined> {
    const { name } = call;
    const conversationId = agent.id;
    const catalog =
      typeof host.reviewModels === "function"
        ? host.reviewModels(conversationId)
        : host.reviewModels;
    const access = reviewAccess(
      catalog,
      host.complete?.(catalog, conversationId) ??
        catalog.completeSimple.bind(catalog),
    );
    const sessionId =
      (await api.snapshot(ProviderDoc, api.conversationId, context))
        ?.sessionId ?? `conversation-${api.conversationId}`;
    const environment =
      typeof args.environment === "string"
        ? args.environment
        : agent.environment;
    const remoteCwd =
      environment === undefined || environment === "local"
        ? undefined
        : ((await api.snapshot(EnvironmentsDoc, api.conversationId, context))
            ?.cwds[environment] ?? "its agent folder");

    let session = sessions.get(agent.conversation);
    if (!session || session.id !== sessionId) {
      session = Object.freeze({ id: sessionId });
      sessions.set(agent.conversation, session);
    }
    const copyEnd = (path: unknown, named: unknown) => {
      const on = typeof named === "string" ? named : (environment ?? "local");
      if (on !== "local" || typeof path !== "string")
        return { path, environment: on };
      return {
        path: resolve(agent.cwd, piToolPath(path) ?? path),
        environment: on,
        protectedConfig: protectedFileTarget(
          host.configDir,
          agent.cwd,
          path,
          host.trusted().dataDir,
        ),
      };
    };
    const hookVariables =
      agent.hookEnvironment?.[environment ?? "local"]?.shown;
    if (context.abortSignal?.aborted) return;
    const work = review(call, {
      id: agent.id,
      title: agent.title,
      signal: context.abortSignal,
      environmentName: environment ?? "local",
      session,
      context: {
        cwd: agent.cwd,
        environmentCwd: remoteCwd,
        environment,
        input: args,
        file:
          recurseTool && (name === "write" || name === "edit")
            ? {
                protectedConfig:
                  remoteCwd === undefined
                    ? protectedFileTarget(
                        host.configDir,
                        agent.cwd,
                        args.path,
                        host.trusted().dataDir,
                      )
                    : undefined,
              }
            : undefined,
        copy:
          recurseTool && name === "copy"
            ? {
                from: copyEnd(args.from, args.fromEnvironment),
                to: copyEnd(args.to, args.toEnvironment),
              }
            : undefined,
        script:
          nested && isMcpTool(name)
            ? { toolCallId: nested.parentCallId, mcpServer: nested.mcpServer }
            : undefined,
        hookVariables: name === "bash" ? hookVariables : undefined,
      },
      rows: async () => reviewRows(await agent.conversation.context(context)),
      shells: host.shells,
      model: run.actingModel,
      policy: run.modelPolicy,
      rules: run.config.additionalRules,
      models: access.models,
      complete: access.complete,
    });
    const answer = await (context.abortSignal
      ? abortable(work, context.abortSignal)
      : work);
    const unavailable = "allow" in answer ? answer.unavailable : undefined;
    const journalFailure = unavailable?.category === "journal";
    const configurationFailure = unavailable?.category === "configuration";
    const reason = access.redact(
      "block" in answer ? answer.block : (unavailable?.reason ?? "OK"),
    );
    const ownerFailure =
      unavailable?.detail === undefined
        ? undefined
        : access.diagnostic(unavailable.detail, unavailable.status);
    const safetyWaitMs =
      access.selected && !journalFailure
        ? positiveElapsedMs(safetyStartedMs, now())
        : undefined;
    const failure =
      unavailable && !configurationFailure
        ? savedFailure(unavailable.reason, journalFailure)
        : undefined;
    if (unavailable) {
      const logged = failure ?? {
        stage: "configuration",
        category: unavailable.configurationCode ?? "configuration",
      };
      try {
        host.log?.("safety_review_failed", {
          cid: conversationId,
          stage: logged.stage,
          category: logged.category,
          ...(access.selected
            ? { provider: access.selected.provider, model: access.selected.id }
            : {}),
          elapsed_ms: positiveElapsedMs(safetyStartedMs, now()) ?? 0,
          attempts: answer.attempts?.length ?? 0,
          ...(ownerFailure?.status === undefined
            ? {}
            : { http_status: ownerFailure.status }),
          ...(ownerFailure?.message
            ? { error: formatRedactedLogText(ownerFailure.message) }
            : {}),
        });
      } catch {
        // Invariant: Diagnostics never reverse the fail-open decision.
      }
    }
    // Invariant: The memo keeps classified fields, never provider error text.
    const outcome: Outcome = {
      decision: configurationFailure
        ? "allow"
        : unavailable || "block" in answer
          ? "deny"
          : "allow",
      reason: failure ? failure.summary : reason,
      ...(failure ? { failure } : {}),
      ...(unavailable ? { procedural: true } : {}),
      ...(configurationFailure ? { configurationFailure: true } : {}),
      ...(journalFailure ? { journalFailure: true } : {}),
      ...(answer.attempts?.length
        ? { attempts: boundedAttempts(answer.attempts) }
        : {}),
      ...(safetyWaitMs === undefined ? {} : { safetyWaitMs }),
    };
    return { outcome, ownerFailure };
  }

  async function recordDenied(
    agent: DurableSafetyAgent,
    runKey: string,
    taskId: string,
    outcome: Outcome,
    context: Context,
  ): Promise<void> {
    await agent.conversation.commit(async (tx) => {
      const doc = await tx.doc(DeniedReviewDoc, agent.conversation.id);
      if (doc.run?.key !== runKey) doc.run = { key: runKey, denied: [] };
      if (!doc.run.denied.includes(taskId)) doc.run.denied.push(taskId);
      if (doc.recent.includes(taskId)) return;
      doc.recent.push(taskId);
      if (doc.recent.length > MAX_RECENT_DENIALS)
        doc.recent.splice(0, doc.recent.length - MAX_RECENT_DENIALS);
      doc.calls += 1;
      doc.unreportedAttempts += (outcome.attempts ?? []).filter(
        (attempt) => attempt.status !== "reported",
      ).length;
      const usage = reportedUsage(outcome.attempts);
      if (usage) doc.usage = addUsage(doc.usage, usage);
      doc.safetyWaitMs += outcome.safetyWaitMs ?? 0;
    }, context);
  }

  const decide = async (
    call: ToolHookCall,
    api: HookApi,
    context: Context,
  ): Promise<{ arguments?: JsonObject; block?: string } | undefined> => {
    const nested = call.parent
      ? {
          parentCallId: call.parent.callId,
          mcpServer: host.mcpServer?.(call.name),
        }
      : undefined;
    const startedMs = now();
    const agent = await host.agent(api, context);
    const key = agent.id;
    const run = await runState(key, api, context);
    const denialKey = String(api.taskId);
    // Invariant: A resumed denied call replays its own denial.
    const resumedDenial = run.denied.has(denialKey);
    if (run.open && !resumedDenial) return { block: BREAKER_OPEN };
    const args = { ...call.arguments };
    // Invariant: A call on another environment is always reviewed: local path
    // and environment checks say nothing about that environment's files.
    const environment =
      typeof args.environment === "string"
        ? args.environment
        : agent.environment;
    const remote =
      (environment !== undefined && environment !== "local") ||
      call.name === "copy";
    if (!remote) await expandToolCallPaths(call.name, args, agent.env);
    const changed = Object.keys(args).some(
      (field) => args[field] !== call.arguments[field],
    );
    // Only the hook lines of the environment this bash call runs on.
    const hookText =
      call.name === "bash"
        ? agent.hookEnvironment?.[environment ?? "local"]?.text
        : undefined;
    const allow = (ownerFailure?: ReviewFailureDetail) => {
      // Invariant: The shell runs only the hook lines kept here for this
      // call, none when there were none, never ones set after this check.
      if (
        hookText !== undefined &&
        !keepCheckedEnvironment(HOOK_ENVIRONMENT_KEY, call.id, hookText)
      )
        return { block: HOOK_ENVIRONMENT_FULL };
      // Invariant: Aborts skip afterTool removal, so the pending map is bounded.
      if (started.size >= 1024) started.delete(started.keys().next().value!);
      started.set(`${api.taskId}\u0000${call.id}`, {
        ms: startedMs,
        ownerFailure,
      });
      return changed ? { arguments: args as JsonObject } : undefined;
    };
    const mcp = isMcpTool(call.name);
    // Invariant: Direct MCP calls stay blocked even when review is off.
    if (mcp && !nested) return { block: DIRECT_MCP_CALL_MESSAGE };
    const settingsView =
      call.name === "recurse_settings" &&
      (args.action === "levels" ||
        args.action === "themes" ||
        args.action === "list_environments");
    const recurseTool = isRecurseTool(await api.agent(context), call.name);
    if (recurseTool && (settingsView || UNREVIEWED_TOOLS.has(call.name)))
      return allow();
    const disabled = host.reviewDisabled?.();
    if (!disabled && run.config.error) return { block: invalidConfigMessage() };
    // Invariant: Review is skipped only while the document and the record
    // say OFF under the same request revision.
    const safety = await api.snapshot(SafetyDoc, api.conversationId, context);
    if (
      !disabled &&
      safety?.off === true &&
      safety.rev !== undefined &&
      host.reviewOffAllowed(agent.id, safety.rev)
    )
      return allow();
    if (context.abortSignal?.aborted) return { block: CANCELLED };
    if (
      recurseTool &&
      !remote &&
      allowedByPathScope(call.name, args, agent.cwd, run.pathScope)
    )
      return allow();
    if (
      recurseTool &&
      !remote &&
      call.name === "bash" &&
      typeof args.command === "string" &&
      isReadOnlyBashCommand(args.command) &&
      (await readOnlyShellEnvironment(agent, call.id))
    ) {
      return allow();
    }

    const memo = memoKey(call.id, hookText);
    // In memory only: after a restart, afterTool misses this call's timing.
    if (hookText !== undefined) {
      if (memoKeys.size >= 1024) memoKeys.delete(memoKeys.keys().next().value!);
      memoKeys.set(`${api.taskId}\u0000${call.id}`, memo);
    }
    const release = await acquireReviewSlot(key);
    try {
      if (run.open && !resumedDenial) return { block: BREAKER_OPEN };
      let outcome = await api.memo<Outcome>(memo, context);
      let ownerFailure: ReviewFailureDetail | undefined;
      if (!outcome) {
        const review = await reviewCall(
          call,
          recurseTool,
          args,
          api,
          agent,
          run,
          startedMs,
          context,
          nested,
        );
        if (!review) return { block: CANCELLED };
        outcome = await api.memo<Outcome>(memo, review.outcome, context);
        ownerFailure = review.ownerFailure;
      }
      if (context.abortSignal?.aborted) return { block: CANCELLED };
      try {
        await agent.conversation.commit(async (tx) => {
          const doc = await tx.doc(SafetyDoc, agent.conversation.id);
          if ((outcome.procedural || outcome.configurationFailure) && !doc.off)
            doc.unavailable = unavailableReason(outcome);
          else delete doc.unavailable;
        }, context);
      } catch {
        safeLog("[pi-safety] Availability display state could not be saved.");
      }
      if (outcome.procedural || outcome.configurationFailure)
        return allow(call.parent ? undefined : ownerFailure);
      if (outcome.decision === "allow") return allow();
      await recordDenied(agent, run.key, denialKey, outcome, context);
      let breaker = {
        count: run.breaker.count,
        open: run.breaker.count >= DENIAL_LIMIT,
      };
      if (!run.denied.has(denialKey)) {
        run.denied.add(denialKey);
        breaker = run.breaker.recordDenial();
      }
      if (breaker.open && !run.open) {
        run.open = true;
        run.stopPending = true;
        agent.stopScripts();
      }
      return { block: denialMessage(outcome, breaker.count, breaker.open) };
    } finally {
      release();
    }
  };

  const afterTool = async (
    call: { id: string; name: string },
    result: ToolExecutionResult,
    api: HookApi,
    context: Context,
  ): Promise<ToolExecutionResult | undefined> => {
    const startKey = `${api.taskId}\u0000${call.id}`;
    const pending = started.get(startKey);
    started.delete(startKey);
    const memo = memoKeys.get(startKey) ?? memoKey(call.id);
    memoKeys.delete(startKey);
    const outcome = await api.memo<Outcome>(memo, context);
    const prior =
      result.details &&
      typeof result.details === "object" &&
      !Array.isArray(result.details)
        ? (result.details as Record<string, unknown>)
        : {};
    const hadReserved = Object.keys(prior).some((field) =>
      RESERVED_RESULT_DETAILS.has(field),
    );
    const totalMs =
      pending === undefined ? undefined : positiveElapsedMs(pending.ms, now());
    if (!outcome && totalMs === undefined && !hadReserved) return undefined;
    const safetyWaitMs =
      totalMs !== undefined &&
      outcome?.safetyWaitMs !== undefined &&
      outcome.safetyWaitMs <= totalMs
        ? outcome.safetyWaitMs
        : undefined;
    const commandMs =
      totalMs !== undefined && call.name === "bash"
        ? commandTimingMs(prior.recurseCommandTiming, totalMs)
        : undefined;
    const details = {
      ...Object.fromEntries(
        Object.entries(prior).filter(
          ([field]) => !RESERVED_RESULT_DETAILS.has(field),
        ),
      ),
      ...(outcome?.attempts
        ? { recurseSafetyUsage: { version: 1, attempts: outcome.attempts } }
        : {}),
      ...(totalMs === undefined
        ? {}
        : {
            recurseToolTiming: {
              version: 1,
              totalMs,
              ...(safetyWaitMs === undefined ? {} : { safetyWaitMs }),
              ...(commandMs === undefined ? {} : { commandMs }),
            },
          }),
    };
    const reviewerUsage = reportedUsage(outcome?.attempts);
    const usage =
      reviewerUsage && result.usage
        ? addUsage(result.usage, reviewerUsage)
        : (reviewerUsage ?? result.usage);
    const notice =
      outcome?.procedural || outcome?.configurationFailure
        ? [
            {
              severity: "warn" as const,
              code: "safety_review_failed",
              message: reviewFailureMessage(
                outcome,
                Boolean(outcome.journalFailure),
              ),
              // Invariant: Pi renders only severity/message into model content.
              // Only direct calls carry this field; nested diagnostics go to
              // the calling program. The tool-details route gates this metadata.
              ...(pending?.ownerFailure
                ? { operatorFailure: pending.ownerFailure }
                : {}),
            },
          ]
        : [];
    return {
      ...result,
      details: details as ToolExecutionResult["details"],
      ...(usage ? { usage: usage as Usage } : {}),
      ...(notice.length
        ? { diagnostics: [...(result.diagnostics ?? []), ...notice] }
        : {}),
    };
  };

  const extension = defineExtension({
    name: "recurse-safety",
    hooks: [
      hook(ToolTask, {
        beforeTool: (call, api, context) => decide(call, api, context),
        afterTool: (call, result, api, context) =>
          afterTool(call, result, api, context),
      }),
      // Invariant: Commit blocked results before stopping, preserving denial
      // reasons.
      hook(GenerationTask, {
        afterTools: async (_assistant, _results, api, context) => {
          const agent = await host.agent(api, context);
          // Invariant: Rebuild pending stops from storage after a restart.
          const run = await runState(agent.id, api, context);
          if (!run?.stopPending) return undefined;
          run.stopPending = false;
          agent.stopRun();
          return undefined;
        },
      }),
    ],
  });
  return extension;
}
