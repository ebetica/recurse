// Composition root binds explicit store/runtime/supervisor dependencies.
// Reject unimported state before building; agent work begins only at start().
// Start storage, verify process cleanup, refresh spawn-workdir, then watcher.
// Old groups must be gone before Durable resume; web app owns HTTP checks.
import { lstat, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import {
  AgentStore,
  assertNoUnimportedLegacyState,
  ConversationStore,
  SET_MODEL_MARKER,
  ServiceBindings,
  piUsageCounts,
} from "./storage";
import { Type as T } from "typebox";
import { point } from "../shared/extension_points";
import { allowAlso, allowsTool, currentPermissions } from "../permissions";
import { AgentTree } from "./agent_tree";
import { WorktreeHolders } from "./worktree_holders";
import { DurableHost } from "./durable/host";
import { PiSwitchover } from "./supervisor/switchover";
import { ParkedActions } from "./compaction";
import { AgentTools } from "./tools";
import { TreeLifecycle } from "./lifecycle";
import { DeferredReaps, DeferredReapSeed } from "./lifecycle/retry";
import * as reapHistory from "./reap_history";
import { Reconciler } from "./reconciler";
import {
  AgentNode,
  type AgentNodeDeps,
  type NodeStore,
} from "./runtime/agent_node";
import { AgentNodes } from "./runtime/agent_nodes";
import { AgentTemp } from "./runtime/agent_temp";
import { AttachmentDrafts } from "./runtime/attachment_drafts";
import { ReplyImageNotices } from "./reply_image_notice";
import { ConfigActions } from "./runtime/config_actions";
import { ContextUsage } from "./runtime/context_usage";
import { collectionSnapshot } from "./runtime/node_files";
import { SidebarScript } from "../sidebar_script";
import type { ServedTreeRow } from "../shared/tree_protocol";
import { agent } from "../shared/agent_metadata/index";
import { agentContext, stampMessage } from "./runtime";
import { piBinding } from "./runtime/pi/session";
import {
  ProcessCleanupPending,
  TakenOverReapBlocked,
} from "./runtime/pi_protocol";
import { Prompts } from "./runtime/prompts";
import { piRuntimeErrors } from "./runtime/runtime_factory";
import { ConversationPrs } from "./conversation_prs";
import { StartupReader } from "../search";
import { timeoutScheduler } from "./runtime/stall_timer";
import { TurnPrep } from "./runtime/turn_prep";
import { SpawnWorkdir, SupervisorCreate } from "./supervisor/create";
import { SupervisorDelivery } from "./supervisor/delivery";
import { SupervisorLifecycle } from "./supervisor/lifecycle";
import { SupervisorReads } from "./supervisor/reads";
import { reapTempSeams, SupervisorReap } from "./supervisor/reap";
import { SupervisorRevive } from "./supervisor/revive";
import { projectStatuses, TreeView } from "./tree_view";
import { ApiKeys } from "../auth";
import { AnthropicAuth } from "../auth/anthropic";
import { CodexAuth } from "../auth/codex";
import { OAuthStore } from "../auth/oauth";
import { OpenRouterAuth } from "../auth/openrouter";
import { CHECKOUT_ROOT } from "../build_dir";
import { SessionIndex } from "../coding_backend/session_index";
import { buildEnv } from "../coding_backend/launch";
import {
  piSafetyWorkspaceRoot,
  piSafetyWorktreesRoot,
} from "../coding_backend/extensions";
import { listSkills } from "../coding_backend/skills";
import type { Config } from "../config";
import { RecurseEvents } from "../events";
import * as deletedBin from "../deleted_bin";
import {
  preparePiAgentDir,
  resolveRoots,
  type Environment,
} from "../local_roots";
import { ShellRegistry } from "../pi_bg_shell";
import { PiSessionRetirement } from "../pi_session_retirement";
import { ProcessLifecycle } from "../process_lifecycle";
import {
  ERROR,
  INFO,
  WARNING,
  logEvent,
  logException,
  logger,
  type LogSink,
} from "../observability/runtime_logging";
import {
  makeSkillRegistry,
  SkillContext,
  SkillRenderCache,
} from "../skill_context";
import * as startupMetrics from "../observability/startup_metrics";
import { retireConversationDetails } from "../tool_details";
import { abortable, ignoringCancelled, TaskSet } from "../utils/tasks";
import { modelStep } from "../utils";
import { gitEnv } from "../git";
import { PullRequests } from "../pull_request";
import { WorkdirGit } from "../workdir_git";
import {
  finishedNotice,
  PushNotifications,
  questionNotice,
} from "../push_notifications";

interface InstanceOptions {
  /** The state-plane configuration; its env is the ambient environment. */
  readonly config: Config;
  /** Where every runtime logger writes. */
  readonly sink: LogSink;
  /** This server's start time, for detached-shell liveness. */
  readonly processStartedMs?: number;
}

const STORE_LEVELS: Record<string, number> = {
  agent_metadata_scan_skipped: 10,
  metadata_enqueue_owner_gone: 10,
  projection_refreshed: INFO,
  external_key_binding_invalid: ERROR,
  projection_refresh_flush_failed: ERROR,
};

/** Seconds from a Python-style float environment value. */
function envSeconds(env: Environment, name: string, fallback: string): number {
  const value = Number.parseFloat(env[name] ?? fallback);
  if (!Number.isFinite(value))
    throw new Error(`could not convert string to float: '${env[name]}'`);
  return value;
}

const sleepFor = (seconds: number, signal?: AbortSignal): Promise<void> =>
  signal === undefined
    ? Bun.sleep(seconds * 1000)
    : abortable(Bun.sleep(seconds * 1000), signal);

const newHexId = (): string => randomUUID().replaceAll("-", "");

/** The backend, assembled. Every member is the real implementation. */
export async function buildInstance(options: InstanceOptions) {
  const { config, sink } = options;
  const paths = config.paths;
  const env = config.env;
  // Invariant: Item 6: nothing is built over an unimported data directory.
  await assertNoUnimportedLegacyState(paths.DATA_DIR);

  const log = {
    agents: logger("agents", sink),
    node: logger("agents.node", sink),
    runtime: logger("agents.runtime", sink),
    store: logger("agents.store", sink),
    mutation: logger("agents.mutation", sink),
    agentTemp: logger("agents.agent_temp", sink),
    reconciler: logger("agents.reconciler", sink),
    retirement: logger("pi_session_retirement", sink),
    reapHistory: logger("reap_history", sink),
  };
  const now = (): number => Date.now() / 1000;
  const monotonic = (): number => performance.now() / 1000;

  // Invariant: The root task sink: a detached failure is logged; Cancelled is
  // the shutdown signal's ordinary outcome, never a failure (PR17 N2).
  const onTaskError = ignoringCancelled((name, error) =>
    logException(log.agents, "detached_task_failed", error, {
      fields: { task: name },
    }),
  );
  const tasks = new TaskSet(onTaskError);
  const createTasks = new TaskSet(onTaskError);
  const shutdownController = new AbortController();

  const shells = new ShellRegistry({
    enabled: paths.PI_BG_SHELL_ENABLED,
    stateDir: paths.PI_BG_SHELL_STATE_DIR,
    processStartedMs: options.processStartedMs ?? Date.now(),
  });
  const processes = new ProcessLifecycle({
    registry: shells,
    shellStateDir: paths.PI_BG_SHELL_STATE_DIR,
    termGraceMs: envSeconds(env, "RECURSE_PROCESS_TERM_GRACE", "2") * 1000,
    killGraceMs: envSeconds(env, "RECURSE_PROCESS_KILL_GRACE", "1") * 1000,
  });
  const pullRequests = new PullRequests({
    dataDir: paths.DATA_DIR,
    env,
    log: (event, fields) => logEvent(log.agents, INFO, event, { fields }),
  });
  const workdirGit = new WorkdirGit({
    repoUrl: config.repoUrl,
    repoDir: paths.REPO_DIR,
    dataDir: paths.DATA_DIR,
    env,
    lastBranchPr: (wt, branch) => pullRequests.lastBranchPr(wt, branch),
  });
  const roots = resolveRoots(env);
  const backend = new SessionIndex(join(paths.DATA_DIR, "pi_sessions"));
  const lease = new TreeLifecycle({
    dataDir: paths.DATA_DIR,
    muteLockDir: paths.MUTE_LOCK_DIR,
    logger: log.mutation,
  });

  const oauth = new OAuthStore({
    piAgentDir: async () => {
      await preparePiAgentDir(roots);
      return roots.piAgent;
    },
    ambient: env,
    customProviderIds: () => Object.keys(config.models.customModelProviders()),
    lifecycle: processes,
  });
  const notifiedRuns = new Map<string, string>();
  /** Agents that asked something after the user's last message, and the report
   * of the run that did: the first one after `earlier`. */
  const askedSince = new Map<string, { earlier?: string; report?: string }>();
  /** The latest report of each agent that isn't delivered yet. */
  const waitingReports = new Map<string, string>();
  await mkdir(paths.CONFIG_DIR, { recursive: true, mode: 0o700 });
  const events = new RecurseEvents(paths.CONFIG_DIR, () =>
    logEvent(log.agents, WARNING, "event_listener_failed"),
  );
  const notifications = new PushNotifications({
    devicesChanged: () => events.publish({ type: "setting.changed" }),
    directory: async () => {
      await preparePiAgentDir(roots);
      return roots.piAgent;
    },
    spawn: (name, work) =>
      void tasks.spawn(name, work, shutdownController.signal).catch(() => {}),
    log: (event, fields, warn) =>
      logEvent(log.agents, warn ? WARNING : INFO, event, { fields }),
  });
  const anthropic = new AnthropicAuth({ store: oauth, ambient: env });
  const codex = new CodexAuth({ store: oauth, ambient: env });
  const openrouter = new OpenRouterAuth({ store: oauth, env });

  // Invariant: Late-bound peers: each closure below reads its peer after
  // construction.
  let nodes!: AgentNodes<AgentNode, NodeStore>;
  let agentTemp!: AgentTemp;
  let treeView!: TreeView;
  let spawnWorkdir!: SpawnWorkdir;
  let tree!: AgentTree;
  let prompts!: Prompts;
  let agentTools!: AgentTools;
  let create!: SupervisorCreate;
  let delivery!: SupervisorDelivery;
  let reap!: SupervisorReap;
  let reads!: SupervisorReads;
  let reconciler!: Reconciler<AgentNode>;
  let lifecycle!: SupervisorLifecycle;
  let durableHost: DurableHost | undefined;
  let retirement!: PiSessionRetirement;

  const agentStore = new AgentStore(join(paths.DATA_DIR, "agents"));
  const conversations = new ConversationStore(
    {
      dataDir: paths.DATA_DIR,
      titleLockDir: paths.TITLE_LOCK_DIR,
      muteLockDir: paths.MUTE_LOCK_DIR,
    },
    agentStore,
    {
      inbox: (cid) => nodes.existing(cid)?.inboxMessages() ?? [],
      defaultSpawnWorkdir: () => spawnWorkdir.current(),
      mayHaveUnreportedReply: (cid) =>
        durableHost?.reportHolds.mayHaveUnreportedReply(cid) ?? true,
      events,
      onRowsChanged: (cid) => {
        if (cid === null) void treeView.rebuildAll();
        else treeView.refresh(cid);
      },

      log: (event, fields) => {
        if (event === "conversation_records_scanned")
          return startupMetrics.count(event, Number(fields?.count ?? 0));
        logEvent(log.store, STORE_LEVELS[event] ?? WARNING, event, { fields });
      },
    },
    config,
  );
  const configActions = new ConfigActions({
    store: conversations,
    node: (cid) => nodes.node(cid),
    config,
  });
  const serviceBindings = new ServiceBindings(
    {
      externalKeyDir: paths.EXTERNAL_KEY_DIR,
      serviceBindingsDir: paths.SERVICE_BINDINGS_DIR,
    },
    {
      exists: (cid) => conversations.convRowExists(cid),
      load: (cid, options) => conversations.load(cid, options),
      neverCommitted: (cid) => conversations.neverCommitted(cid),
      log: conversations.hooks.log,
    },
    () => conversations.ids(),
  );
  retirement = new PiSessionRetirement({
    trashDir: paths.TRASH_DIR,
    sessions: backend,
    logger: log.retirement,
  });
  const skills = new SkillContext(() =>
    makeSkillRegistry(config, roots.piAgent),
  );
  function liveStatus(cid: string): [string | null, string | null] {
    if (
      conversations.load(cid, { withPending: false, fields: ["backend"] })
        ?.backend !== "durable"
    )
      return [null, null];
    const live = durableHost?.metadata(cid);
    return [live?.status ?? null, live?.active_run ?? null];
  }
  const refreshTreeRow = (cid: string) => treeView.refresh(cid);
  treeView = new TreeView({
    reviewDisabled: () => durableHost?.reviewDisabled ?? false,
    records: conversations,
    node: (cid) => nodes.existing(cid),
    liveStatus,
    durableSafetyOff: (cid) => durableHost?.safetyOffActive(cid) ?? false,
    hasLiveShell: (cid) => (durableHost?.shells(cid).awaited_count ?? 0) > 0,
    hasQuestion: (cid) => (durableHost?.questions(cid).length ?? 0) > 0,
    logCaptureFailure: conversations.hooks.log,
    skills: {
      contextForWorkdirLoopSafe: (workdir) =>
        skills.contextForWorkdirLoopSafe(workdir),

      renderer: () => {
        const cache = new SkillRenderCache(
          makeSkillRegistry(config, roots.piAgent),
        );
        return (workdir) => skills.contextForWorkdir(workdir, cache);
      },
    },
    logger: log.agents,
  });
  const deletedPaths = {
    deletedDir: paths.DELETED_DIR,
    trashDir: paths.TRASH_DIR,
    retentionDays: paths.DELETED_RETENTION_DAYS,
    expiryLimit: paths.DELETED_EXPIRY_LIMIT,
  };
  const historyPolicy: reapHistory.ReapHistoryExpiryPolicy = {
    historyDir: paths.AGENT_HISTORY_DIR,
    trashDir: paths.TRASH_DIR,
    get retentionDays() {
      return config.deletedAgentHistoryDays();
    },
    expiryLimit: paths.AGENT_HISTORY_EXPIRY_LIMIT,
    logExpiry: (result) =>
      logEvent(log.reapHistory, INFO, "reap_history_expiry", {
        fields: { ...result },
      }),
  };
  const tempSeams = reapTempSeams({
    prompts: {
      turnPromptSnapshotPath: (conv) => prompts.turnPromptSnapshotPath(conv),
      turnTransportPromptPath: (conv) => prompts.turnTransportPromptPath(conv),
      capturedSystemPromptPath: (conv) =>
        prompts.capturedSystemPromptPath(conv),
    },
    nodes: { allTurnTasks: () => nodes.allTurnTasks() },
    expireHistory: async () => {
      await config.refreshDeletedAgentHistoryDays();
      await reapHistory.expire(historyPolicy);
      const expired = await durable.archive.expire(
        await config.refreshDeletedAgentHistoryDays(),
        paths.TRASH_DIR,
        paths.AGENT_HISTORY_EXPIRY_LIMIT,
      );
      if (expired)
        logEvent(log.reapHistory, INFO, "durable_archive_expiry", {
          fields: { expired },
        });
    },
    expireDeletedBin: () => deletedBin.expire(deletedPaths),
  });
  agentTemp = new AgentTemp(paths, {
    conversations,
    configActions,
    logger: log.agentTemp,
    ownerAdmits: (cid) => nodes.ownerAdmits(cid),
    hasCollection: (conv) => collectionSnapshot(conv, paths) !== null,
    promptSidecarNames: tempSeams.promptSidecarNames,
    expireRetained: tempSeams.expireRetained,
  });
  const drafts = new AttachmentDrafts(paths, conversations, agentTemp);
  agentTemp.attachDrafts(drafts);
  const parked = new ParkedActions({
    load: (cid) => conversations.load(cid),
    admitContextAction: async (cid, action, park) => {
      const admitted = await configActions.withNodeGuard(cid, async () =>
        durable.owns(conversations.load(cid))
          ? { native: true, parked: null }
          : { native: false, parked: await park() },
      );
      if (!admitted.native) return admitted.parked;
      const applied = await (action === "clear"
        ? durable.clear(cid)
        : durable.compact(cid));
      return applied === null
        ? null
        : { id: cid, action, queued: Boolean(applied.queued) };
    },
    requestRun: (cid) => delivery.requestRun(cid),
    newActionId: newHexId,
    now,
  });

  const launch = {
    config,
    gitEnv: () => gitEnv(env),
    roots,
    preparePiAgentDir,
    checkoutRoot: CHECKOUT_ROOT,
  };

  agentTools = await AgentTools.create({
    config,
    skills,
    loadConversation: async (cid) => conversations.load(cid),
    effectiveWorkdir: (conv) => conversations.effectiveWorkdir(conv),
    agentTempPath: (conv) => agentTemp.agentTempPath(conv),
    listSkills: (o) =>
      listSkills(roots.piAgent, {
        cwd: o.cwd,
        builtIn: [],
        plugins: durable.ownPlugins?.skillPaths(),
        home: config.env.HOME,
      }),
  });
  prompts = new Prompts({
    displayName: config.displayName,
    dataDir: paths.DATA_DIR,
    turnPromptDir: paths.TURN_PROMPT_DIR,
    toolsDir: paths.TOOLS_DIR,
    toolsSection: () => agentTools.toolsSection(),
    conversationEffortLine: (conv) => agentTools.conversationEffortLine(conv),
    projectStatuses,
    effectiveWorkdir: (conv) => conversations.effectiveWorkdir(conv),
    chatSettings: (model) => config.models.chatSettings(model),
    homeDataDir: () => {
      const home = durable.home();
      return home === null ? undefined : home.dataDir;
    },
    boundSessionFile: (sessionId, file, cwd) =>
      backend.boundSessionFile(sessionId, file, cwd),
    now,
  });
  const contextUsage = new ContextUsage({
    boundSessionFile: (sessionId, file, cwd) =>
      backend.boundSessionFile(sessionId, file, cwd),
    staticSystemPrompt: () => prompts.staticSystemPrompt(),
    readCapturedSystemPrompt: (conv, currentTurn) =>
      prompts.readCapturedSystemPrompt(conv, currentTurn),
    config,
  });
  const turnPrep = new TurnPrep({
    conversations,
    existingNode: (cid) => nodes.existing(cid),
    paths,
  });

  const importFinalized = (): boolean | null => lifecycle.importFinal;
  const nodeDeps: AgentNodeDeps = {
    nodes: null as never,
    conversations,
    configActions,
    config,
    runtime: piRuntimeErrors,
    agentStore,
    importFinalized,
    setSafetyReviewOff: (cid, off, rev, admits) =>
      durableHost!.setSafetyReviewOff(cid, off, rev, admits),
    durableSafetyOff: (cid) => durableHost?.safetyOffActive(cid) ?? false,
    modelChanged: (cid) => durableHost?.invalidatePromptCache(cid),
    actionRequest: (kind, cid) => parked.actionRequest(kind, cid),
    requestRun: (cid) => delivery.requestRun(cid),
    refreshTreeRow,
    tasks,
    scheduler: timeoutScheduler,
    nodeLog: log.node,
    runtimeLog: log.runtime,
    monotonic,
    now,
    timeNs: () => Number(process.hrtime.bigint()),
    ids: newHexId,
  };
  nodes = new AgentNodes<AgentNode, NodeStore>({
    createNode: (cid, store) => new AgentNode(cid, nodeDeps, store),
    store: conversations,
  });
  nodeDeps.nodes = nodes;
  const safetyRoots = {
    repoUrl: config.repoUrl,
    repoDir: paths.REPO_DIR,
    worktrees: paths.WORKTREES,
    workdirReady: () => workdirGit.ready(),
  };
  const sidebarRows = (): Omit<ServedTreeRow, "artifacts_revision">[] => {
    const rows = treeView.serve();
    const agents = new Map(
      treeView.serveBase(rows).map((row) => {
        const id = row.id;
        return [
          id,
          {
            ...agent(
              row,
              durableHost?.shells(id).items ?? [],
              durableHost?.metadata(id).pending.length ?? 0,
            ),
            context: agentContext(
              row,
              durableHost?.cachedContextUsage(id) ?? null,
              config,
            ),
          },
        ];
      }),
    );
    return rows.map((row) => ({ ...row, agent: agents.get(row.id)! }));
  };
  const sidebarScript = new SidebarScript(paths.CONFIG_DIR, sidebarRows);
  const imageCwd = async (cid: string): Promise<string | null> => {
    const conv = conversations.load(cid, { withPending: false });
    if (!conv || nodes.existing(cid)?.reaping) return null;
    return (
      (durable.owns(conv) ? await durable.effectiveCwd(cid) : null) ??
      conversations.effectiveWorkdir(conv)
    );
  };
  const replyImageNotices = new ReplyImageNotices(imageCwd, (work) =>
    tasks.spawn("reply_image_notice", work, shutdownController.signal),
  );
  const platformNote = {
    requestLegacyRun: false,
    source: "platform",
    origin: "platform",
  } as const;
  /** Notes wait for the next turn unless startTurn asks to wake the agent. */
  const deliverPlatformNote = (
    owner: string,
    text: string,
    options?: { startTurn?: boolean },
  ) =>
    delivery.deliver(owner, text, {
      ...platformNote,
      nextTurnOnly: options?.startTurn !== true,
    });
  const durable: DurableHost = new DurableHost({
    events,
    mutateStorage: (work) => lease.mutateExternalStorage(work, []),
    platformNote: deliverPlatformNote,
    config,
    sidebarScript,
    dataDir: paths.DATA_DIR,
    trashDir: paths.TRASH_DIR,
    piAgentDir: roots.piAgent,
    load: (cid, fields) =>
      conversations.load(cid, { withPending: false, fields }),
    newestSafetyRev: (cid) => conversations.newestSafety(cid)?.rev,
    uploadParts: (cid, text, attachmentIds) => {
      const conv = conversations.load(cid, { withPending: false });
      return turnPrep.uploadParts(
        text,
        cid,
        conv === null ? null : collectionSnapshot(conv, paths),
        attachmentIds,
      );
    },
    startupReader: () => new StartupReader(processes, "store-warm"),
    // Invariant: Deepest first, so a resumed descendant's run is live before an
    // ancestor's reporter decides whether its report waits (report_holds.ts);
    // a side conversation opens with its host, so it shares the host's depth.
    liveIds: () => {
      const rows = conversations.allConvs({ withPending: false });
      const byId = new Map(rows.map((c) => [String(c.id), c]));
      const depth = new Map<string, number>();
      for (const id of byId.keys()) {
        let [n, hops, c] = [0, 0, byId.get(id)];
        for (; typeof c?.parent === "string" && hops < byId.size; hops++) {
          if (typeof c.side_of !== "string") n += 1;
          c = byId.get(c.parent);
        }
        depth.set(id, n);
      }
      return [...byId.keys()].sort((a, b) => depth.get(b)! - depth.get(a)!);
    },
    claimWorkdir: async (cid, cwd, signal) => {
      await worktrees.hold(cwd, cid, signal, true);
    },
    allowAlways: (cid, added, all) =>
      tree.changePermissions(cid, (set) => allowAlso(set, added), all),
    allowOnce: (cid, added) => conversations.allowOnce(cid, added),
    inTree: (cid) => tree.members(cid).length > 1,
    cwdChanged: (cid, cwd) => conversations.recordCwd(cid, cwd),
    environmentChanged: (cid, environment) => {
      conversations.recordEnvironment(cid, environment);
    },
    // Invariant: A side conversation runs on its parent's model: the parent's
    // Harness has one compaction policy, sized to the parent's window.
    settings: (conv) =>
      conversations.conversationSettings(
        (typeof conv.side_of === "string"
          ? conversations.load(conv.side_of, {
              withPending: false,
              fields: ["level", "model", "effort"],
            })
          : null) ?? conv,
      ),
    collectionPath: (conv) => agentTemp.uploadsDir(String(conv.tmp_key)),
    agentEnv: async (conv, recordTiming) => {
      let mark = performance.now();
      const phase = (name: string) => {
        const at = performance.now();
        recordTiming?.(name, at - mark);
        mark = at;
      };
      const agentTmpdir = await agentTemp.agentTempPath(conv);
      const localTmpdir = await agentTemp.agentRuntimePath(conv);
      phase("temp");
      const model = conversations.conversationSettings(conv)[0];
      phase("settings");
      const workspaceRoot = await piSafetyWorkspaceRoot(safetyRoots);
      const worktreesRoot = await piSafetyWorktreesRoot(safetyRoots);
      phase("safety");
      const env = await buildEnv(launch, {
        cid: String(conv.id),
        agentTmpdir,
        localTmpdir,
        model,
        workspaceRoot,
        worktreesRoot,
        workdir: conversations.effectiveWorkdir(conv),
      });
      env.RECURSE_COLLECTION_DIR = agentTemp.uploadsDir(String(conv.tmp_key));
      phase("build");
      return env;
    },

    admitFiles: (conv) =>
      agentTemp.admitUploadsDir(String(conv.id), String(conv.tmp_key)),
    treeRoot: (cid) => conversations.treeRoot(cid),
    workdirGit,
    promptSnapshot: async (conv, cwd, environment) => {
      const { snapshotRecursePrompt } =
        await import("./durable/prompt_sections");
      const resources = await durable.promptResources(
        cwd,
        roots.piAgent,
        config.env.HOME,
      );
      return snapshotRecursePrompt(
        prompts,
        conv,
        treeView.captureDigestInputs(),
        cwd,
        resources,
        environment,
      );
    },
    log: (event, fields, level = INFO) =>
      logEvent(log.agents, level, event, { fields }),
    safetyChanged: refreshTreeRow,
    rowChanged: refreshTreeRow,
    prsCreated: (cid, urls, since) =>
      conversationPrs.recordCreated(cid, urls, since),
    questionAsked: (cid, question) => {
      askedSince.set(cid, { earlier: waitingReports.get(cid) });
      notifications.notify(
        questionNotice(
          cid,
          conversations.metadataSnapshot(cid, ["title"])?.title,
          question,
        ),
      );
    },
    admitReply: (cid) => configActions.applyPendingModelAtAdmission(cid),
    answered: (cid, id, text) =>
      delivery.deliver(cid, text, {
        requestLegacyRun: false,
        clientMessageId: id,
        origin: "operator",
      }),
    sideReply: (cid, key) => conversations.stampReply(cid, key, now()),
    replyFinished: (cid, text, current, report) =>
      replyImageNotices.check(cid, { text, current, report }),
    titleSettings: () => config.levels.resolveEffortLevel(1),
    applyTitle: (cid, title) => {
      const current = conversations.metadataSnapshot(cid);
      if (
        current &&
        (!current.parent || current.side_of) &&
        !current.title &&
        !current.title_order
      )
        nodes.node(cid).renameTitle(title, "");
    },
    usageRecorded: (cid, usage) => {
      const reply = piUsageCounts(usage);
      if (reply) conversations.recordTokenUsage(cid, reply, now());
    },
    deliverNotes: async (owner, send) => {
      const failed = (error: unknown) =>
        logException(log.agents, "doc_edit_notification_failed", error, {
          fields: { cid: owner },
        });
      const acknowledge: (() => Promise<void>)[] = [];
      let refused = false;
      const stamp = (content: string) =>
        stampMessage({ content, origin: "platform" }, owner);
      await point("agent.notes", async () => {}, {
        promise: true,
        schema: T.Undefined(),
      })({
        agent: owner,
        stamp,
        send: async (text, id) => {
          if (!refused && !(await send(stamp(text), id))) refused = true;
          return !refused;
        },
        accepted: (ack) => acknowledge.push(ack),
      }).catch(failed);
      if (refused) return false;
      if (acknowledge.length)
        return async () => {
          for (const ack of acknowledge) {
            try {
              await ack();
            } catch (error) {
              failed(error);
            }
          }
        };
      return;
    },
    userMessageAdmitted: (cid, at) => {
      askedSince.delete(cid);
      conversations.saveActivity(cid, at, at);
    },
    // Invariant: Top-level and taken-over agents notify once per reported run
    // key in this process, with nothing running or queued, no owned live shells
    // (including monitors), and no working descendants. Like reports, a crash
    // before the cursor advance may repeat one.
    report: async (cid, report) => {
      conversationPrs.refresh(cid, "run_end");
      // Invariant: The stamp is flushed before the report cursor advances, so
      // a crash re-reports an unstamped run; a re-reported run keeps its stamp.
      const replied = !!report.finalText || report.replyAt !== undefined;
      const failed = report.error !== null;
      await conversations.stampReply(
        cid,
        report.key,
        now(),
        failed || replied ? { error: failed } : undefined,
      );
      const asked = askedSince.get(cid);
      if (asked && asked.earlier !== report.key) asked.report ??= report.key;
      waitingReports.set(cid, report.key);
      const outcome = await delivery.reportDurableRun(cid, report);
      if (outcome === "done") waitingReports.delete(cid);
      const row = conversations.metadataSnapshot(cid);
      const reportsToUser =
        outcome === "done" &&
        row !== null &&
        typeof row.side_of !== "string" &&
        (!row.parent || row.taken_over === true);
      const notify =
        reportsToUser &&
        !report.queued &&
        notifiedRuns.get(cid) !== report.key &&
        durable.reportHolds.settled(cid) &&
        nodes.pendingCount(cid) === 0 &&
        durable.shells(cid).awaited_count === 0 &&
        !(asked?.report === report.key && durable.questions(cid).length) &&
        conversations
          .descendants(cid)
          .every(
            (child) =>
              durable.reportHolds.settled(child) &&
              nodes.pendingCount(child) === 0 &&
              durable.shells(child).awaited_count === 0,
          );
      if (reportsToUser && replied) {
        const viewedAt = conversations.viewedAt(cid);
        const unread =
          !notifications.hasViewer(cid) &&
          (viewedAt === undefined ||
            (report.replyAt !== undefined && report.replyAt > viewedAt));
        await conversations.finishUnread(cid, report.key, unread);
        modelStep("ConversationRun", "Judge", durable.traceInstance(cid), {
          state: { u: { unread, "...": 0 } },
        });
      }
      if (notify) {
        notifiedRuns.delete(cid);
        notifiedRuns.set(cid, report.key);
        if (notifiedRuns.size > 1000)
          notifiedRuns.delete(notifiedRuns.keys().next().value!);
        notifications.notify(finishedNotice(cid, row.title, report), () => {
          if (!report.finalText) return true;
          const current = conversations.metadataSnapshot(cid, [
            "finished_run",
            "unread",
          ]);
          return (
            current?.finished_run === report.key && current.unread === true
          );
        });
      }
      return outcome;
    },
    promotion: (cid, state) =>
      configActions.withConfigurationMetadataGuard(cid, async (token) => {
        const conv = conversations.load(cid, { withPending: false });
        if (conv === null || typeof conv.side_of !== "string") return;
        if (state === "running") {
          conv.promoting = true;
          delete conv.promotion_error;
        } else {
          delete conv.promoting;
          conv.promotion_error = state.failed;
        }
        await conversations.save(conv, token);
      }),
    // Invariant: A promoted subagent keeps the parent's model and effort,
    // which it ran on as a side conversation.
    promoted: async (cid) => {
      await configActions.withConfigurationMetadataGuard(cid, async (token) => {
        const conv = conversations.load(cid, { withPending: false });
        const parent = conv?.side_of;
        if (conv === null || typeof parent !== "string")
          throw new Error("not a side conversation");
        const settings = conversations.load(parent, {
          withPending: false,
          fields: ["level", "model", "effort"],
        });
        for (const key of ["level", "model", "effort"])
          if (settings && key in settings) conv[key] = settings[key];
          else delete conv[key];
        conv[SET_MODEL_MARKER] = true;
        delete conv.side_of;
        delete conv.promoting;
        delete conv.promotion_error;
        conv.updated = now();
        await conversations.save(conv, token);
      });
      tree.bumpTreeTopology();
    },
    // Invariant: A side conversation's main conversation is the one it was
    // forked from; once promoted, it is its parent.
    returnToMain: async (from, message) => {
      const conv = conversations.load(from, {
        withPending: false,
        fields: ["title", "side_of", "parent"],
      });
      const main = conv?.side_of ?? conv?.parent;
      if (typeof main !== "string" || !main) return null;
      return delivery.deliver(main, message, {
        requestLegacyRun: false,
        source: "spawn",
        sender: from,
        ...(typeof conv?.side_of === "string" && {
          senderTitle: `Side conversation: ${String(conv.title || from)}`,
        }),
      });
    },
    clearingSides: (cid) => {
      for (const side of conversations.allConvs({ withPending: false }))
        if (side.side_of === cid)
          void reap.requestReap(String(side.id)).catch((error: unknown) =>
            logEvent(log.agents, WARNING, "side_conversation_reap_failed", {
              conversation_id: String(side.id),
              fields: { error: String(error) },
            }),
          );
    },
    maximumContextWindow: () => config.maximumContextWindow(),
    customProviders: () => config.models.customModelProviders(),
    // Invariant: Only the variable the provider itself names as env_key.
    customProviderEnvValue: (provider) => {
      const providers = config.models.customModelProviders();
      return Object.hasOwn(providers, provider)
        ? env[providers[provider]!.env_key]
        : undefined;
    },

    warmSettings: () =>
      void (config.levels.effortLevels(), config.models.chatModels()),
  });
  durableHost = durable;
  const conversationPrs = new ConversationPrs({
    store: conversations,
    prs: pullRequests,
    // Invariant: A conversation deleted or closing meanwhile links nothing.
    cwd: async (cid) => {
      const conv = conversations.load(cid, { withPending: false });
      if (conv === null) return null;
      try {
        const persisted = durable.owns(conv)
          ? await durable.effectiveCwd(cid)
          : null;
        const stored = conversations.effectiveWorkdir(conv);
        return (await workdirGit.resolveDiffCwd(stored, persisted))[0];
      } catch {
        return null;
      }
    },
    tasks,
    now,
  });

  spawnWorkdir = new SpawnWorkdir(paths.DATA_DIR, () =>
    workdirGit.defaultSpawnWorkdir(),
  );

  const worktrees = new WorktreeHolders(paths.DATA_DIR);
  create = new SupervisorCreate({
    worktrees,
    conversations,
    configActions,
    serviceBindings,
    nodes,
    lifecycle: lease,
    config,
    importFinalized,
    spawnWorkdir,
    defaultEnvironment: () => durable.defaultEnvironment,
    place: (spec, cid, settled) => durable.places.reserve(spec, cid, settled),
    launcherOf: (label) => durable.places.launcherOf(label),
    drafts,
    agentTemp,
    bumpTreeTopology: () => tree.bumpTreeTopology(),
    log: log.agents,
    rollbackLog: log.store,
    now,
    sleep: sleepFor,
    tasks: createTasks,
    deliverPlatformNote: (cid, content, options) =>
      delivery.deliver(cid, content, {
        origin: "platform",
        nextTurnOnly: options?.startTurn !== true,
      }),
  });
  const notes = point("message.notes", () => [], {
    sync: true,
    schema: T.Array(T.String({ pattern: "^[^\\r\\n]+$" })),
  });
  delivery = new SupervisorDelivery({
    messageNotes: (agent, text) =>
      notes({
        agent,
        text,
        allowed: (tool) => {
          const record = durable.deps.load(agent, [
            "permissions",
            "allowed_once",
          ]);
          return allowsTool(currentPermissions(record ?? {}).set, tool);
        },
      }),
    durable,
    conversations,
    nodes,
    agentStore,
    refreshTreeRow,
    configActions,
    lifecycle: lease,
    buildSubmission: piRuntimeErrors.buildSubmission,
    importFinalized,
    importLegacy: async (cid, signal) => {
      const conv = conversations.load(cid, { withPending: false });
      if (conv && !durable.owns(conv)) await switchover.attempt(conv, signal);
    },
    hasActions: (cid) => parked.pendingActions(cid).length > 0,
    drainActions: (cid, signal) => tree.drainParkedPlatformActions(cid, signal),
    boundSessionFile: (sessionId, file, cwd) =>
      backend.boundSessionFile(sessionId, file, cwd),
    noteLevelTurnFailure: (level, kind, model) =>
      config.levels.noteLevelTurnFailure(level, kind, model),
    noteLevelTurnSuccess: (level, model) =>
      config.levels.noteLevelTurnSuccess(level, model),
    tasks,
    signal: shutdownController.signal,
    log: log.agents,
    now,
    timeNs: () => Number(process.hrtime.bigint()),
    monotonic,
    ids: newHexId,
    sleep: sleepFor,
  });
  reads = new SupervisorReads({
    durable,
    claims: {
      metadataSnapshot: (cid) => conversations.metadataSnapshot(cid),
      existing: (cid) => nodes.existing(cid),
      topologyEpoch: () => tree.treeTopologyEpoch,
      dataDir: () => paths.DATA_DIR,
      binding: piBinding,
    },
    paths,
    sessionFiles: {
      paths,
      boundSessionFile: (sessionId, file, cwd) =>
        backend.boundSessionFile(sessionId, file, cwd),
    },
    boundSessionFile: (sessionId, file, cwd) =>
      backend.boundSessionFile(sessionId, file, cwd),
    pendingActions: (cid) => parked.pendingActions(cid),
    prompts,
    contextUsage,
    lstatSize: async (path) => (await lstat(path)).size,
    logWarning: (event, fields) =>
      logEvent(log.agents, WARNING, event, { fields }),
    composeLoaded: (cid, conv, withPending) =>
      conversations.composeLoaded(cid, conv, withPending),
    tokenUsage: (cid) => conversations.tokenUsage(cid),
  });
  const deferredReaps = new DeferredReaps({
    conversations,
    dropTurnSystemPrompt: (conv) => prompts.dropTurnSystemPrompt(conv),
    log: log.agents,
    now,
  });
  const apiKeys = new ApiKeys(paths.DATA_DIR);
  tree = new AgentTree({
    apiKeyExists: (id) => apiKeys.exists(id),
    conversations,
    configActions,
    nodes,
    agentStore,
    lifecycle: lease,
    parked,
    durable,
    prompts,
    config,
    supervisor: {
      create: (o, signal) => create.create(o, signal),
      deliver: (cid, content, o) => delivery.deliver(cid, content, o),
      requestRun: (cid) => delivery.requestRun(cid),
    },
    spawnOutcomes: {
      read: (cid) => reconciler.spawnOutcomes.read(cid),
      write: (cid, status, o) => reconciler.spawnOutcomes.write(cid, status, o),
    },
    sessions: retirement,
    spawnOutcomeDir: paths.SPAWN_OUTCOME_DIR,
    logger: log.agents,
    now,
    monotonic,
  });
  reap = new SupervisorReap({
    errors: { ProcessCleanupPending, TakenOverReapBlocked },
    conversations,
    configActions,
    serviceBindings,
    nodes,
    lifecycle: lease,
    tree,
    deferred: deferredReaps,
    processes,
    agentStore,
    agentTemp,
    durable,
    retireLegacySession: (conv, ids, files) =>
      retirement.retireReapedSession(conv, ids, files),
    archiveLiveRecord: (cid, conv, messagePaths, date, key) =>
      reapHistory.archiveLiveRecord(cid, conv, messagePaths, date, key, {
        historyDir: paths.AGENT_HISTORY_DIR,
        trashDir: paths.TRASH_DIR,
      }),
    retireToolDetails: (cid) =>
      retireConversationDetails(cid, paths.TOOL_DETAILS_DIR, paths.TRASH_DIR),
    deleted: (agent) => events.publish({ type: "agent.deleted", agent }),
    cleanup: async (agent) =>
      (await durable.agentPlugins()).calls.maintenance({
        type: "agent.cleanup",
        agent,
      }),
    dropTurnSystemPrompt: (conv, dropCapture) =>
      prompts.dropTurnSystemPrompt(conv, dropCapture),
    viewCache: { drop: (cid) => reads.viewCache.drop(cid) },
    deliver: (cid, content, o) => delivery.deliver(cid, content, o),
    paths: {
      msgDir: paths.MSG_DIR,
      trashDir: paths.TRASH_DIR,
      muteLockDir: paths.MUTE_LOCK_DIR,
      titleLockDir: paths.TITLE_LOCK_DIR,
      reviewerJournalRoot: join(
        env.RECURSE_SAFETY_DIR || paths.DATA_DIR,
        "reviewer-journals",
      ),
    },
    log: log.agents,
    now,
    tasks,
  });
  const revive = new SupervisorRevive({
    archive: durable.archive,
    importFrom: (path) => durable.importArchive(path),
    storageDir: (cid) => join(durable.storagePath(cid), ".."),
    load: (cid) => conversations.load(cid, { withPending: false }),
    create: (o) => create.create(o),
    launcherOf: (label) => durable.places.launcherOf(label),
    revived: (cid) => durable.revived(cid),
    deliver: (cid, content, o) => delivery.deliver(cid, content, o),
    log: (event, fields, warning) =>
      logEvent(log.agents, warning ? WARNING : INFO, event, { fields }),
    tasks: createTasks,
  });
  const seed = new DeferredReapSeed({
    conversations,
    deferredReaps,
    tree,
    agentStore,
    readSpawnOutcome: (cid) => reconciler.readSpawnOutcome(cid),
    log: log.agents,
    sleep: sleepFor,
  });
  reconciler = new Reconciler<AgentNode>({
    conversations,
    nodes,
    agentStore,
    supervisor: {
      deliver: (cid, content, o) => delivery.deliver(cid, content, o),
      requestRun: (cid) => delivery.requestRun(cid),
      cancelInboxMessage: (cid, mid) => delivery.cancelInboxMessage(cid, mid),
      launchMaintenanceJob: (name, run) =>
        lifecycle.launchMaintenanceJob(name, run),
      applyReaps: (signal) => reap.applyReaps(signal),
      reconcileWatcherInboxes: (signal) =>
        lifecycle.reconcileWatcherInboxes(signal),
    },
    tree,
    shells,
    lifecycle: processes,
    drainTrash: () => agentTemp.drainTrash(),
    seedDeferredReaps: (signal) => seed.seedDeferredReapsAtStartup(signal),
    countMetric: (key, amount) => startupMetrics.count(key, amount),
    spawnOutcomeDir: paths.SPAWN_OUTCOME_DIR,
    tmpSuffix: () => newHexId().slice(0, 6),
    logger: log.reconciler,
    monotonic,
  });
  const switchover = new PiSwitchover({
    conversations,
    configActions,
    durable,
    nodes,
    parked,
    shells,
    processes,
    hasReports: (cid) => delivery.hasReports(cid),
    now,
    log: (event, fields) => {
      const level = event.endsWith("failed") ? WARNING : INFO;
      logEvent(log.agents, level, event, { fields });
    },
  });
  lifecycle = new SupervisorLifecycle({
    paths: {
      dataDir: paths.DATA_DIR,
      trashDir: paths.TRASH_DIR,
      convDir: paths.CONV_DIR,
    },
    conversations,
    assertLegacyImported: () => assertNoUnimportedLegacyState(paths.DATA_DIR),
    nodes,
    durable,
    switchover,
    reconciler,
    logins: {
      importClaudeCodeLogin: () => anthropic.importClaudeCodeLogin(),
      removeCodexCliImport: () => codex.removeCodexCliImport(),
    },
    agentTemp,
    processes,
    shells,
    agentStore,
    lease,
    tasks,
    joinTaskSets: [createTasks, tasks],
    shutdownController,
    log: log.agents,
    now,
    monotonic,
    sleep: sleepFor,
  });

  return {
    config,
    events,
    log,
    tasks,
    createTasks,
    shutdownController,
    shells,
    processes,
    workdirGit,
    pullRequests,
    conversationPrs,
    backend,
    lease,
    oauth,
    notifications,
    anthropic,
    codex,
    openrouter,
    agentStore,
    conversations,
    serviceBindings,
    retirement,
    skills,
    treeView,
    liveStatus,
    sidebarRows,
    sidebarScript,
    agentTemp,
    drafts,
    parked,
    agentTools,
    prompts,
    contextUsage,
    turnPrep,
    configActions,
    nodes,
    spawnWorkdir,
    create,
    delivery,
    deliverPlatformNote,
    reads,
    deferredReaps,
    tree,
    reap,
    revive,
    seed,
    reconciler,
    lifecycle,
    durable,
    imageCwd,
    switchover,
    // Invariant: Return once the watcher launches; its sequence runs detached.
    start: async (
      hooks: {
        /** Runs right after ensure_storage_ready (persisted logging). */
        afterStorage?: () => Promise<void>;
        /** Runs after the startup cleanup (the working-area check). */
        beforeWatcher?: () => Promise<void>;
      } = {},
    ): Promise<void> => {
      await startupMetrics.measure("ensure_storage_ready", async (step) => {
        step.count("calls");
        await lifecycle.ensureStorageReady();
      });
      await hooks.afterStorage?.();
      await startupMetrics.measure("startup_process_cleanup", () =>
        reconciler.startupProcessCleanup(shutdownController.signal),
      );
      await hooks.beforeWatcher?.();
      await spawnWorkdir.refresh();

      lifecycle.startWatcher().catch(() => undefined);
    },
    // Invariant: Shutdown is idempotent and never throws.
    shutdown: (drained?: Promise<unknown>): Promise<void> =>
      lifecycle.shutdown(drained),
  };
}

export type Instance = Awaited<ReturnType<typeof buildInstance>>;
