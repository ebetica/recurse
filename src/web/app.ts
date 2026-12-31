// Compose Config/instance/routes/auth without listening or starting work.
// Gate mutations/tree/views until projection readiness (503/retry).
// Runtime shutdown runs beside HTTP drain; maintenance is best-effort.

import { join } from "node:path";
import { readFile } from "node:fs/promises";
import { diskSpace, setUploadHome } from "../agents/runtime/attachments";
import { scopedRefusal } from "./deliver_message";
import { findFiles, registerExplorerRoutes } from "./explorer";
import { RemoteExplorer } from "./explorer_remote";
import { RemoteGitPlace } from "../workdir_git_remote";

import { buildInstance, type Instance } from "../agents/instance";
import type { TranscriptQuery } from "../agents/durable/transcript";
import { HOME_AGENT } from "../agents/durable/host";
import { activeRunId } from "../agents/storage";
import { fenced, cleanupRetiredToolDetails } from "../agents/lifecycle";
import { MuseAuth } from "../auth/muse";
import { FileSignIns } from "../agents/durable";
import { HTTP_TIMEOUT_MS, USER_AGENT } from "../auth/oauth";
import { ProviderSnapshot } from "../auth/provider_snapshot";
import {
  ApiKeys,
  ProxyJwtVerifier,
  ShareLinks,
  ProviderSignIns,
} from "../auth";
import { BackendKeys } from "../auth/backend_keys";
import { registerApiKeyRoutes } from "./api_keys";
import { registerShareLinkRoutes } from "./share_links";
import { registerBackendKeyRoutes } from "./backend_keys";
import { ServiceAuth } from "../auth/service";
import { OwnerAuth } from "../auth/session";
import { defaultIconUrl } from "../branding";
import { CHECKOUT_ROOT } from "../build_dir";
import { piAgentDir, resolveRoots, preparePiAgentDir } from "../local_roots";
import { Config, SETTINGS_RECHECK_MS } from "../config";
import { findGit, GIT_TARGET, GitMissing } from "../git_available";
import { prepareGitIdentity } from "../git_identity";
import {
  ERROR,
  INFO,
  WARNING,
  formatRecord,
  logEvent,
  logException,
  logger,
  RotatingFileSink,
  type LogSink,
  type RuntimeLogRecord,
} from "../observability/runtime_logging";
import { composeApp, startServer, type RunningServer } from "../http_server";
import { LoopLag } from "../observability/loop_lag";
import { slowSpan } from "../observability/slow-span";
import * as startupMetrics from "../observability/startup_metrics";
import { readRelease } from "../release";
import { RecurseUpdates } from "../recurse_update";
import { retireDetached } from "../tool_details";
import { registerSideRoutes } from "./side_conversations";
import { registerTagRoutes } from "./tags";
import { registerSidebarScriptRoutes } from "./sidebar_script";
import {
  agentReads,
  inProcess,
  registerFiles,
  registerShells,
  registerApiV1,
  registerSettings,
  reservedSettings,
} from "./api_v1";
import { compactConversation } from "./compact";
import {
  readableBy,
  requireActReach,
  requireMessagesAll,
  callerPermissions,
} from "./permission_checks";
import { registerConversationChangesRoutes } from "./conversation_changes";
import { registerConversationRoutes } from "./conversations";
import {
  CreateSlots,
  registerServiceConversationRoutes,
} from "./service_conversations";
import { registerPluginRoutes } from "./plugin_routes";
import { registerFileRoutes, type FilesRoutesDeps } from "./files";
import { registerLoginRoutes } from "./login";
import { registerPersonRoutes } from "./person_name";
import { Presence } from "./presence";
import { registerTwoFactorRoutes } from "./two_factor";
import { registerUiTiming } from "./ui_timing";
import { registerMessageSearch } from "./message_search";
import { backfillMessageSearch } from "../search";
import {
  LoginThrottle,
  isOwner,
  agentMarked,
  loopbackAuthenticated,
  publishLoopbackToken,
  requestAuth,
} from "./request_auth";
import {
  HttpError,
  jsonResponse,
  Router,
  unquote,
  type Exchange,
  type Handler,
} from "./router";
import {
  guardAgentCommands,
  requirePluginAccess,
  settingsAccess,
} from "./route_audience";
import { registerSettingsRoutes } from "./settings";
import { registerNotificationRoutes } from "./notifications";
import { registerHooksSwitch } from "./hooks_settings";
import { pluginFree, registerPluginsRoutes } from "./plugins_settings";
import { OwnPlugins } from "../extensions/plugins/own";
import { createPluginSender } from "./plugin_messages";
import { Type as T } from "typebox";
import { point } from "../shared/extension_points";
import { guestPolicy } from "./guest_routes";
import { registerPermissionsRoutes } from "./permissions_settings";
import { registerSettingsSyncRoutes } from "./settings_sync";
import { ConnectedBackends } from "../backends/connected";
import { API_MAJOR, API_REVISION } from "../shared/api_v1_schema";
import { HomeCallbacks } from "../backends/home_callbacks";
import { registerBackendRoutes } from "./backends";
import {
  LOCAL_ENVIRONMENT,
  validEnvironmentLabel,
} from "../shared/environment_label";
import { AGENT_TOKEN_PREFIX, verifyAgentToken } from "../auth/agent_token";
import { registerBackendProxy } from "./backend_proxy";
import { registerRelayRoutes } from "./relay";
import { RelayQueue } from "./relay_queue";
import { listPiModels, PiModelUpdater } from "../models";
import {
  FrontendCache,
  fillIconSlots,
  frontendGeneration,
  pageVersion,
  registerStaticRoutes,
} from "./static";
import { recurseEvents } from "./recurse_events";
import { registerTreeEvents } from "./tree_events";
import {
  cliIndex,
  defaultTokenHex,
  deliverStop,
  withDurableStop,
  registerTreeRoutes,
  withRevisions,
  reviveError,
  StopDiagnosticBuckets,
  type DeliverStopDeps,
} from "./tree";

type Env = Record<string, string | undefined>;

/** Records at WARNING and above to stderr; everything to the file once set. */
export class WebLogSink implements LogSink {
  file: RotatingFileSink | null = null;
  constructor(
    private readonly stderr: (line: string) => void = (line) =>
      process.stderr.write(line),
  ) {}
  write(record: RuntimeLogRecord): void {
    this.file?.write(record);
    if (record.level >= WARNING) this.stderr(`${formatRecord(record)}\n`);
  }
  /** runtime_logging.configure_persisted_logging; idempotent. */
  async persist(dataDir: string): Promise<string> {
    const path = join(dataDir, "logs", "recurse.log");
    this.file ??= await RotatingFileSink.open(path);
    return path;
  }
}

interface AppOptions {
  /** The process environment. */
  readonly env: Env;
  /** Where web/index.html and web/dist live (default the checkout). */
  readonly sourceRoot?: string;
  readonly sink?: WebLogSink;
  /** Epoch-seconds clock for owner authentication. */
  readonly ownerNow?: () => number;
}

export interface App {
  readonly instance: Instance;
  readonly router: Router;
  readonly handler: Handler;
  readonly sink: WebLogSink;
  /** Run the startup steps, listen, then launch the detached steps. */
  serve(options: {
    host?: string;
    port?: number;
    installSignals?: boolean;
  }): Promise<RunningServer>;
  /** The detached post-listen chain, for tests (settles when it finishes). */
  readonly detached: Promise<void>[];
  /** Connections to remotes, for tests that shorten the idle period. */
  readonly connectedBackends: ConnectedBackends;
  /** Relay confirmation deadlines, exposed for short real-path tests. */
  readonly relayInbox: ReturnType<typeof registerRelayRoutes>;
}

const markers = T.Refine(
  T.Unknown(),
  (map) =>
    map instanceof Map &&
    [...map].every(
      ([id, value]) =>
        typeof id === "string" && (value === null || typeof value === "string"),
    ),
);
const revisionMarkers = point("agent.revisions", async () => ({}), {
  schema: T.Record(T.String(), markers),
});

export async function buildApp(options: AppOptions): Promise<App> {
  const sink = options.sink ?? new WebLogSink();
  let snapshot: ProviderSnapshot | null = null;
  const config = new Config({
    env: options.env,
    authenticatedProviders: () => snapshot?.authenticatedProviders() ?? [],
    storedCustomProviders: () => snapshot?.storedCustomProviders() ?? [],
    settingsRecheckMs: SETTINGS_RECHECK_MS,
    warn: (event, fields) =>
      logEvent(logger("config", sink), WARNING, event, { fields }),
  });
  await config.refreshSettings();
  const paths = config.paths;
  const instance = await buildInstance({
    config,
    sink,
  }).catch(async (error) => {
    await config.close();
    throw error;
  });
  instance.shutdownController.signal.addEventListener(
    "abort",
    () => void config.close(),
    { once: true },
  );
  const muse = new MuseAuth({
    store: instance.oauth,
    models: config.models,
    env: options.env,
    userAgent: USER_AGENT,
    timeoutMs: HTTP_TIMEOUT_MS,
  });
  snapshot = new ProviderSnapshot({
    anthropic: instance.anthropic,
    codex: instance.codex,
    muse,
    openrouter: instance.openrouter,
    customProviderNames: () =>
      Object.keys(config.models.customModelProviders()),
    storedApiKey: (provider) => instance.oauth.storedApiKey(provider),
  });
  await snapshot.refresh();

  const web = logger("web", sink);
  const {
    lease,
    conversations,
    lifecycle,
    nodes,
    reads,
    delivery,
    deliverPlatformNote,
    serviceBindings,
  } = instance;
  const mutate = <T>(work: () => Promise<T>): Promise<T> =>
    lease.mutateExternalStorage(work, []);

  const requireActionReady = (): void => {
    if (lifecycle.importFinal === false || !conversations.projectionReady())
      throw new HttpError(503, "service_storage_unavailable", {
        "retry-after": "2",
      });
  };

  const sourceRoot = options.sourceRoot ?? CHECKOUT_ROOT;
  const htmlPath = join(sourceRoot, "web/index.html");
  const iconsPath = join(sourceRoot, "web", "icons.ts");
  const htmlTemplate = await fillIconSlots(
    await readFile(htmlPath, "utf8"),
    iconsPath,
  );
  const staticDir = join(sourceRoot, "web", "dist");
  let browserVersion = options.env.RECURSE_BROWSER_VERSION ?? "";
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(browserVersion)) browserVersion = "";
  if (!browserVersion)
    browserVersion = await frontendGeneration(htmlTemplate, staticDir);
  const frontend = await FrontendCache.create({
    htmlPath,
    iconsPath,
    staticDir,
    fallbackShell: htmlTemplate,
    fixedVersion: browserVersion,
    live: options.env.RECURSE_FRONTEND_LIVE === "1",
  });

  const owner = new OwnerAuth({
    authFile: join(paths.DATA_DIR, "auth.json"),
    now: options.ownerNow,
    env: options.env,
    displayName: config.displayName,
    themesFile: paths.THEMES_FILE,
    defaultIconUrl: async () =>
      defaultIconUrl("favicon.svg", (await frontend.snapshot())[1]),
  });
  const loopbackToken = await publishLoopbackToken(
    paths.DATA_DIR,
    Number.parseInt(options.env.PORT ?? "8787", 10),
  );
  const loopback = (ex: Parameters<typeof loopbackAuthenticated>[0]) =>
    loopbackAuthenticated(ex, loopbackToken);

  const durable = instance.durable;
  const transcript = async (cid: string, options: TranscriptQuery) =>
    durable.owns(conversations.load(cid, { withPending: false }))
      ? durable.transcript(cid, options)
      : null;

  const agentViews = agentReads(durable);
  const shellView = agentViews.shells;
  const stopDeps: DeliverStopDeps = withDurableStop(
    {
      loadConversation: (cid) => conversations.load(cid),
      activeRunId: (conv) => activeRunId(conv as never),
      liveStatus: (cid) => durable.liveStatus(cid),
      requestStopProcesses: async (cid, stopId, o) =>
        instance.reap.requestStopProcesses(cid, stopId, o),
      requestStop: (cid, o) => instance.tree.requestStop(cid, o),
      tokenHex: defaultTokenHex,
      nowSeconds: () => Date.now() / 1000,
      log: web,
    },
    // Invariant: A Durable conversation's stop keeps the same exact-run
    // contract.
    {
      owns: (cid) =>
        durable.owns(conversations.load(cid, { withPending: false })),
      stopStatus: (cid) => durable.stopStatus(cid),
      stop: async (cid, expectedRun) => {
        const stopped = await durable.stop(cid, expectedRun);
        if (stopped) await durable.cancelQuestions(cid);
        return stopped;
      },
      stopProcesses: (cid) => durable.stopProcesses(cid, { idleOnly: true }),
    },
  );
  const agentExists = (cid: string) => conversations.agentExists(cid);
  const filesDeps: FilesRoutesDeps = {
    themesFile: config.paths.THEMES_FILE,
    imageSource: async (cid, machine, guest) => {
      const placement = explorerEnvironment(cid, machine);
      const elsewhere = placement.label !== LOCAL_ENVIRONMENT;
      if (guest && elsewhere) throw new HttpError(404, "image not found");
      const cwd = await explorerCwd(cid, placement);
      if (!cwd) return null;
      return {
        cwd,
        elsewhere,
        remote(path) {
          if (machine) return remoteExplorer(machine);
          const home = durable.home();
          const data = home ? home.dataDir : paths.DATA_DIR;
          if (!data) throw new HttpError(503, "the data folder is unavailable");
          return remoteExplorer(
            path.startsWith(`${data}/`)
              ? durable.defaultEnvironment
              : placement.label,
          );
        },
      };
    },
    requireActionReady,
    drafts: instance.drafts,
    files: {
      admitConversationUpload: (owner, data, filename, options) =>
        instance.reap.admitConversationUpload(owner, data, filename, options),
      cancelConversationCrop: (owner, crop) =>
        instance.reap.cancelConversationCrop(owner, crop),
      checkConversationCropOwner: (owner) =>
        instance.reap.checkConversationCropOwner(owner),
      composeFileDownload: (cid, aid) => reads.composeFileDownload(cid, aid),
      composeFileDelete: (cid, aid) => reads.composeFileDelete(cid, aid),
    },
    nodes,
    agentExists,
    uploadSpace: () => diskSpace(paths.DATA_DIR),
    mutateExternalStorage: (work) => mutate(work),
    fenced: (work) => fenced(work),
  };

  const router = new Router();
  registerUiTiming(router, web);
  const backendKeys = new BackendKeys(paths.DATA_DIR, web, paths.TRASH_DIR);
  const apiKeys = new ApiKeys(paths.DATA_DIR);
  const shareLinks = new ShareLinks(paths.DATA_DIR);
  const loginDeps = {
    owner,
    throttle: new LoginThrottle(),
    logger: web,
    backendKeys,
  };
  registerTwoFactorRoutes(router, loginDeps);
  registerLoginRoutes(router, loginDeps);
  const presence = new Presence((id) =>
    conversations.metadataSnapshot(id, ["parent", "side_of"]),
  );
  registerPersonRoutes(router, loginDeps.owner, presence);
  const credentialRoots = resolveRoots(config.env);
  const credentialDir = await piAgentDir(credentialRoots, preparePiAgentDir);
  const homeCallbacks = await HomeCallbacks.load(credentialDir, backendKeys);
  const revokeConnection = registerBackendKeyRoutes(router, {
    ...loginDeps,
    homeCallbacks,
  });
  const connectedBackends = await ConnectedBackends.load(
    credentialDir,
    config.displayName,
    (path, reason) =>
      logEvent(web, WARNING, "connected_backends_unavailable", {
        fields: { path, reason },
      }),
    (fields) => logEvent(web, INFO, "backend_sign_in_stage", { fields }),
    (fields) => logEvent(web, INFO, "remote_connection", { fields }),
    (fields) => logEvent(web, INFO, "remote_call", { fields: { ...fields } }),
  );
  let connected = (_environment: string): void => {};
  const agents = () => {
    if (!conversations.projectionReady() || !conversations.scanComplete())
      return null;
    const rows = conversations.allConvs({ withPending: true }).map((row) => ({
      id: String(row.id),
      environment:
        typeof row.machine === "string" ? row.machine : LOCAL_ENVIRONMENT,
      ...(typeof row.workdir === "string" ? { workdir: row.workdir } : {}),
    }));
    const known = new Set(rows.map((row) => row.id));
    if (nodes.nodeCids().some((id) => !known.has(id))) return null;
    return [
      ...rows,
      { id: HOME_AGENT, environment: durable.defaultEnvironment },
    ];
  };
  const environmentsChanged = (label?: string) => {
    durable.places.changed();
    if (label) connected(label);
  };

  // Only the start command chooses home; Settings never changes it.
  // RECURSE_DEFAULT_MACHINE: the name before the rename (older launchers, .env).
  const home =
    config.env.RECURSE_DEFAULT_ENVIRONMENT ??
    config.env.RECURSE_DEFAULT_MACHINE;
  if (home && home !== LOCAL_ENVIRONMENT) durable.defaultEnvironment = home;
  const uploadHome = durable.home();
  setUploadHome(
    uploadHome ? { home: uploadHome, dataDir: config.paths.DATA_DIR } : null,
  );

  connectedBackends.busy = () =>
    [...durable.liveRows.keys()].some(
      (cid) =>
        durable.isRunning(cid) ||
        durable.metadata(cid).pending.length > 0 ||
        durable
          .shells(cid)
          .items.some(
            (shell) => shell.mode === "background" && shell.left !== "quiet",
          ),
    );
  registerBackendRoutes(router, connectedBackends, {
    title: (cid) => {
      const row = conversations.metadataSnapshot(cid);
      return row ? String(row.title ?? cid) : undefined;
    },
    deliverPlatformNote,
  });
  registerSettingsSyncRoutes(router, connectedBackends);
  registerBackendProxy(
    router,
    connectedBackends,
    {
      title: (cid) => {
        const row = conversations.metadataSnapshot(cid);
        return row ? String(row.title ?? cid) : undefined;
      },
      load: (cid) => conversations.metadataSnapshot(cid),
    },
    (fields) => logEvent(web, INFO, "agent_backend_request", { fields }),
  );
  const relayInbox = registerRelayRoutes(
    router,
    connectedBackends,
    {
      title: (cid) => {
        const row = conversations.metadataSnapshot(cid);
        return row ? String(row.title ?? cid) : undefined;
      },
      load: (cid) => conversations.metadataSnapshot(cid),
    },
    (name, work) => {
      void instance.tasks
        .spawn(
          name,
          (signal) =>
            slowSpan("relay_poll_call", undefined, () => work(signal)),
          instance.shutdownController.signal,
        )
        .catch(() => {});
    },
    instance.delivery,
    homeCallbacks,
    options.env.RECURSE_SLEEP_WHEN_IDLE === "1"
      ? new RelayQueue(
          join(paths.DATA_DIR, "relay-queue.json"),
          backendKeys,
          (reason) =>
            logEvent(web, WARNING, "relay_queue_unreadable", {
              fields: { reason },
            }),
        )
      : undefined,
    options.env.RECURSE_SLEEP_CHECK_URL || undefined,
  );
  const release = await readRelease();
  registerStaticRoutes(router, {
    frontend,
    staticDir,
    themesFile: config.paths.THEMES_FILE,
    displayName: config.displayName,
    release,
    readinessSnapshot: () => lifecycle.readinessSnapshot(),
    sleepCheckUrl: options.env.RECURSE_SLEEP_CHECK_URL || undefined,
    plugins: () => own,
    peopleHere: (ex) => {
      try {
        return presence.check(ex);
      } catch (error) {
        logException(web, "people_here_failed", error);
        return [];
      }
    },
  });
  // A revived agent on another environment runs in its folder there, not in its stored workdir.
  const revivedWhere = async (revived: Record<string, unknown>) => {
    const id = String(revived.id);
    const cwd = await durable.environmentCwd(id);
    const environment = durable.currentEnvironment(id);
    // Named only when there is a choice: home or the agent's environment isn't local.
    const named =
      environment !== LOCAL_ENVIRONMENT ||
      durable.defaultEnvironment !== LOCAL_ENVIRONMENT;
    return {
      ...revived,
      ...(named && { environment }),
      ...(cwd !== null && { workdir: cwd }),
    };
  };
  const readable = (ex: Exchange) =>
    readableBy(ex, (id) => conversations.load(id, { withPending: false }));
  registerTreeRoutes(router, {
    ...stopDeps,
    requireActionReady,
    tree: async () => {
      const rows = instance.sidebarRows();
      const agents = rows.map((row) => String(row.id));
      return withRevisions(rows, await revisionMarkers(agents));
    },
    loopbackAuthenticated: loopback,
    projectionReady: () => conversations.projectionReady(),
    scanComplete: () => conversations.scanComplete(),
    nodeCids: () => nodes.nodeCids(),
    cliIndex: async () =>
      cliIndex(
        conversations.allConvs({ withPending: false }),
        instance.liveStatus,
      ).map((row) => ({ ...row, shells: shellView(String(row.id)).items })),
    transcript,
    readable,
    stopDiagnostics: new StopDiagnosticBuckets(),
    revive: {
      search: (query, offset, limit) =>
        durable.archive.search(query, offset, limit),
      revive: async (target, parent, cap) =>
        revivedWhere(await instance.revive.revive(target, parent, cap)),
      reviveFrom: async (path, parent, cap) =>
        revivedWhere(await instance.revive.reviveFrom(path, parent, cap)),
    },
  });
  registerTreeEvents(
    router,
    instance.treeView,
    connectedBackends,
    requireActionReady,
    web,
    config.paths.THEMES_FILE,
    {
      version: (ex) => pageVersion(ex, frontend, own),
      forPages: () => own.forPages(),
      onChange: (listener) => own.onChange(listener),
    },
  );
  const searchable = () =>
    conversations
      .allConvs({ withPending: false })
      .filter((row) => durable.owns(row) && row.service_principal == null)
      .map((row) => ({
        id: String(row.id),
        title: row.title,
        parent: row.parent,
        side_of: row.side_of,
      }));
  const searchMessages = registerMessageSearch(router, {
    requireReady: requireActionReady,
    loopbackAuthenticated: loopback,
    live: searchable,
    target: (cid) => durable.searchTarget(cid),
    archive: durable.archive,
    search: durable.messageSearch,
    currentTurn: (cid) => durable.liveRows.get(cid)?.runFirstEntry,
    readable,
  });
  const warnModelList = (event: string, fields: Record<string, string>) =>
    logEvent(web, WARNING, event, { fields });
  const modelUpdates = new PiModelUpdater({
    nativeRequest: (request, opts) =>
      instance.oauth.nativeRequest(request, opts),
    catalog: config.models,
    warn: warnModelList,
    spawn: (name, work) =>
      instance.tasks.spawn(name, work, instance.shutdownController.signal),
  });
  const send = process.send?.bind(process);
  const recurseUpdates = new RecurseUpdates({
    sourceRoot,
    cacheFile: join(paths.DATA_DIR, "update-check.json"),
    release,
    env: config.env,
    send: send ? (message) => void send(message) : null,
    spawn: (name, work) =>
      instance.tasks.spawn(name, work, instance.shutdownController.signal),
  });
  if (send) process.on("message", (message) => recurseUpdates.receive(message));
  registerSettingsRoutes(router, {
    config,
    modelUpdates,
    recurseUpdates,
    idleCompactionChanged: () => instance.durable.reconcileCacheWarmers(),
    turnPlugin: (name, on) => own.turn(name, on),
    anthropic: instance.anthropic,
    codex: instance.codex,
    muse,
    openrouter: instance.openrouter,
    credentials: instance.oauth,
    providers: snapshot,
    refreshPluginSignIns: () => signIns.load(),
    providerStatus: point(
      "provider.status",
      async (_provider, status) => status,
      {
        layers: () => own.hostLayers.get("provider.status")!,
        schema: T.Object({}),
        promise: true,
      },
    ),
    providerChanged: (provider, when) =>
      void own.calls.notify({ type: "provider.changed", provider, when }),
    mutateExternalStorage: (work) => mutate(work),
  });
  registerHooksSwitch(router, (on) => own.turn("hooks", on));
  const externalSignIns = options.env.RECURSE_READ_ONLY_SIGN_INS;
  const signIns = new ProviderSignIns(
    externalSignIns
      ? new (await import("../auth/read_only_sign_ins")).ReadOnlySignIns(
          externalSignIns,
        )
      : FileSignIns.create(join(credentialDir, "auth.json")),
  );
  const pluginHost = instance.durable.plugins(inProcess(router), mutate);
  const own = new OwnPlugins({
    providers: { models: config.models, signIns },
    reservedSettings: new Set(reservedSettings),
    settingsChanged: () => instance.events.publish({ type: "setting.changed" }),
    trashDir: paths.TRASH_DIR,
    env: options.env,
    message: createPluginSender(delivery),
    ready: () => lifecycle.readinessSnapshot().ready,
    ...pluginHost,
    services: {
      ...pluginHost.services,
      agents,
      environmentsChanged,
      agentRequest: (request, label) => environmentCall(request, label),
    },
    config,
    sourceBuild: release.commit ?? release.version,
    pageVersion: async () => (await frontend.snapshot())[2],
    off: options.env.RECURSE_PLUGINS === "off",
    log: (event, fields, said) =>
      logEvent(web, said ? INFO : WARNING, event, { fields }),
  });
  instance.durable.ownPlugins = own;
  registerPluginsRoutes(router, { own, owner });
  registerPermissionsRoutes(router, {
    config,
    conversations: instance.conversations,
    tree: instance.tree,
    mutate,
  });
  registerNotificationRoutes(router, instance.notifications, {
    frontend,
    workerSource: join(sourceRoot, "web", "push-worker.ts"),
    displayName: config.displayName,
    brandingFile: join(paths.CONFIG_DIR, "branding.json"),
  });
  const changeSidebarTags = registerTagRoutes(router, {
    requireActionReady,
    changeTags: (cids, change, by, now) =>
      conversations.changeTags(cids, change, by, now),
    title: (cid) => (conversations.convRowExists(cid) ? cid : undefined),
    readable,
    now: () => Date.now() / 1000,
  });
  registerSidebarScriptRoutes(router, instance.sidebarScript);
  const sideRoutes = registerSideRoutes(router, {
    requireActionReady,
    load: (cid) => conversations.load(cid, { withPending: false }),
    all: () => conversations.allConvs({ withPending: false }),
    owns: (conv) => durable.owns(conv),
    clearing: (cid) =>
      instance.durable.metadata(cid).pending_actions.includes("clear"),
    create: (parent) => instance.create.create({ parent, side: true }),
    fork: async (cid) => void (await instance.durable.open(cid)),
    reap: (cid) => instance.reap.requestReap(cid),
    deliver: async (cid, content, ex) =>
      (await conversationRoutes.sendMessage(cid, { content }, ex)).message_id,
    promote: (cid) => instance.durable.promotions.request(cid),
    log: (event, fields) => logEvent(web, INFO, event, { fields }),
  });
  const conversationNodes = {
    existing: (cid: string) => nodes.existing(cid),
    node: (cid: string) => {
      const node = nodes.node(cid);
      return {
        setSafety: (off: boolean, onNoticed: () => void) =>
          node.setSafety(off, onNoticed),
        safetyState: () =>
          durable.reviewDisabled ? { safety_off: true } : node.safetyState(),
        renameTitle: (title: string, order: string) =>
          node.renameTitle(title, order),
        piStatus: () => durable.liveStatus(cid)[0],
      };
    },
  };
  const liveRunId = (cid: string) => durable.liveStatus(cid)[1];
  registerServiceConversationRoutes(router, {
    reviewDisabled: () => durable.reviewDisabled,
    serviceCreateSlots: new CreateSlots(),
    store: conversations,
    delivery,
    reads,
    create: instance.create,
    nodes: conversationNodes,
    liveRunId,
  });
  const conversationRoutes = registerConversationRoutes(router, {
    requireActionReady,
    notifications: instance.notifications,
    log: web,
    monotonicMs: () => performance.now(),
    environmentExists: (label) => durable.places.exists(label),
    launcherOf: (label) => durable.places.launcherOf(label),
    defaultEnvironment: () => durable.defaultEnvironment,
    store: conversations,
    delivery,
    reads,
    describeUpload: (collection, owner, aid) =>
      import("../agents/runtime/attachments").then((preview) =>
        preview.describe(collection, owner, aid),
      ),
    create: {
      // Invariant: A create before readiness is 503 with Retry-After 2.
      create: (o) => {
        requireActionReady();
        return instance.create.create(o);
      },
      setTakenOver: (cid, takenOver, token) =>
        instance.create.setTakenOver(cid, takenOver, token),
    },
    reap: instance.reap,
    lifecycle,
    tree: instance.tree,
    deliverStop: (cid, body) => deliverStop(stopDeps, cid, body),
    configActions: instance.configActions,
    compaction: instance.parked,
    nodes: conversationNodes,
    liveRunId,
    durable: instance.durable,
    drafts: instance.drafts,
    config: {
      resolveEffortLevel: (level) => config.levels.resolveEffortLevel(level),
      isFileProviderModel: (model) => config.models.isFileProviderModel(model),
      piBgShellEnabled: paths.PI_BG_SHELL_ENABLED,
      permissions: config.permissions,
      paths,
      env: config.env,
      pluginSwitches: () => config.pluginSwitches(),
    },
    agentTools: instance.agentTools,
    shellView: async (cid) => shellView(cid),
    spawnOutcomes: {
      read: (cid) => instance.reconciler.readSpawnOutcome(cid),
      observe: (cid) => instance.reconciler.observeSpawnOutcome(cid),
    },
    githubRepoUrl: (stored) => instance.pullRequests.githubRepoUrl(stored),
  });
  const { sendMessage, admitSpawn } = conversationRoutes;
  registerConversationChangesRoutes(router, {
    store: conversations,
    durable,
    prs: instance.conversationPrs,
    git: {
      resolveDiffCwd: (stored, persisted, signal) =>
        instance.workdirGit.resolveDiffCwd(stored, persisted, signal),
      worktreeDiff: (cwd, base, source, signal, untracked) =>
        instance.workdirGit.worktreeDiff(cwd, base, source, signal, untracked),
      diffFile: (cwd, path, base, contents, snapshot) =>
        instance.workdirGit.diffFile(cwd, path, base, contents, snapshot),
      pullRequestDiff: (url, path, queue) =>
        instance.pullRequests.pullRequestDiff(url, path, queue),
      diffCandidates: (cwd, signal) =>
        instance.workdirGit.diffCandidates(cwd, signal),
    },
    remote: (cid, signal) => {
      const label = durable.currentEnvironment(cid);
      if (label === LOCAL_ENVIRONMENT) return null;
      const machine = durable.places.place(label);
      if (!machine?.state().connected)
        throw new HttpError(503, `environment ${label} is not connected`);
      const place = new RemoteGitPlace(machine, label, HOME_AGENT, signal);
      return {
        git: instance.workdirGit.at(place),
        cwd: () => durable.environmentCwd(cid),
        unavailable: () => place.unavailable,
      };
    },
  });
  const loadSaved = (id: string) =>
    conversations.load(id, { withPending: false });
  registerSettings(router, {
    plugins: () => own.settings(),
    config,
    mutate,
    sidebar: instance.sidebarScript,
    notifications: instance.notifications,
    access: (ex) =>
      settingsAccess(ex, callerPermissions(ex, loadSaved)?.now.set, config),
  });
  registerApiV1(router, {
    customProviders: () => config.models.customModelProviders(),
    plugins: own,
    pluginAccess: (ex, name) => {
      const home = durable.defaultEnvironment;
      requirePluginAccess(
        name,
        callerPermissions(ex, loadSaved)?.now.set,
        home,
        durable.places.launcherOf(home),
      );
      return { owner: isOwner(ex) && !agentMarked(ex) };
    },
    events: recurseEvents({
      requireReady: requireActionReady,
      events: instance.events,
      eventRow: (id) =>
        conversations.metadataSnapshot(id, [
          "parent",
          "permissions",
          "allowed_once",
        ]),
      owner,
    }),
    sideRoutes,
    searchMessages,
    conversationRoutes,
    agentTree: instance.tree,
    stop: async (id, run) => {
      const expectedRun = run ?? (await stopDeps.liveStatus(id))[1];
      if (expectedRun)
        return stopDeps.requestStop(id, {
          expectedRun,
          stopId: stopDeps.tokenHex(),
        });
      return durable.stopProcesses(id, { idleOnly: true });
    },
    restore: async (id, parent, ex) => {
      requireMessagesAll(ex, loadSaved, "reviving agents");
      const cap = callerPermissions(ex, loadSaved);
      const entry = await durable.archive.get(id);
      if (!entry) return null;
      return instance.revive
        .revive(entry.archive_id, parent, cap)
        .catch(reviveError);
    },
    revokeConnection,
    requireMessagesAll: (ex, action) =>
      requireMessagesAll(ex, loadSaved, action),
    compact: (cid, ex) => {
      requireActReach(ex, cid, (id) => conversations.load(id));
      return compactConversation(
        { store: conversations, durable, compaction: instance.parked },
        cid,
      );
    },
    changeSidebarTags,
    load: loadSaved,
    tree: () => instance.treeView.serveBase(),
    reads: agentViews,
    requireReady: requireActionReady,
    treeReady: () => instance.treeView.ready(),
    themesFile: config.paths.THEMES_FILE,
    displayName: config.displayName,
    release,
    sendMessage,
    transcript,
    admitSpawn,
    queuedSpawns: () => instance.tree.queuedSpawns(),
    spawnOutcome: (cid) => instance.reconciler.readSpawnOutcome(cid),
    keyLive: async (ex) =>
      (await apiKeys.verify(
        ex.request.headers.get("authorization") ?? "",
        "",
      )) !== null,
    readable,
  });
  registerApiKeyRoutes(router, {
    apiKeys,
    load: loadSaved,
    all: () => conversations.allConvs({ withPending: false }),
  });
  registerShareLinkRoutes(router, {
    item: (...args) =>
      own.access.required("share.item", async () => undefined)(...args),
    links: shareLinks,
    load: loadSaved,
    safetyOff: (id) => {
      const safety = conversationNodes.node(id).safetyState();
      return !!safety && !!(safety.safety_off || safety.safety_off_active);
    },
    throttle: new LoginThrottle(),
  });
  const uploads = registerFileRoutes(router, filesDeps);
  registerPluginRoutes(router, own, {
    files: filesDeps,
    uploads,
    delivery: { sendMessage, store: conversations },
    mayRead: (ex, agent) =>
      instance.durable.deps.liveIds().includes(agent) &&
      readable(ex)?.(agent) !== false,
  });
  const remoteExplorers = new Map<string, RemoteExplorer>();
  const explorerEnvironment = (cid: string, environment?: string) => {
    const current = durable.currentEnvironment(cid);
    const label = environment ?? current;
    if (environment === LOCAL_ENVIRONMENT && label !== current)
      throw new HttpError(422, "publications here carry no environment");
    return { label, other: label !== current };
  };
  durable.places.onChange(() => {
    for (const [label, remote] of remoteExplorers)
      if (remote.place !== durable.places.place(label)) {
        remote.close();
        remoteExplorers.delete(label);
      }
  });
  const explorerCwd = async (
    cid: string,
    { label, other }: ReturnType<typeof explorerEnvironment>,
  ) => {
    // Another named environment is browsed from `/` (these routes are owner-only).
    if (other) return "/";
    if (label === LOCAL_ENVIRONMENT) return instance.imageCwd(cid);
    const cwd = await durable.environmentCwd(cid);
    if (!cwd)
      throw new HttpError(503, "the agent's environment is not connected");
    return cwd;
  };
  const remoteExplorer = (label: string) => {
    if (label === LOCAL_ENVIRONMENT) return null;
    const place = durable.places.place(label);
    if (!place) throw new HttpError(503, `environment ${label} was removed`);
    let remote = remoteExplorers.get(label);
    if (!remote) {
      remote = new RemoteExplorer(label, place);
      remoteExplorers.set(label, remote);
    }
    return remote;
  };
  const explorer = registerExplorerRoutes(router, {
    cwd: (cid, environment) =>
      explorerCwd(cid, explorerEnvironment(cid, environment)),
    remote: (cid, environment) =>
      remoteExplorer(explorerEnvironment(cid, environment).label),
    signal: instance.shutdownController.signal,
    guestWriteRefusal: (cid) =>
      scopedRefusal(
        conversationNodes.node(cid).safetyState(),
        conversations.load(cid) ?? {},
      ),
    search: findFiles,
  });

  const resources = {
    durable,
    config,
    requireReady: requireActionReady,
    load: loadSaved,
    readable,
    caller: (ex: Exchange) => callerPermissions(ex, loadSaved),
    launcherOf: (label: string) => durable.places.launcherOf(label),
  };
  registerShells(router, resources, shellView);
  registerFiles(router, {
    ...resources,
    explorer,
    uploads,
    parts: instance.drafts.parts,
    snapshot: (id) => reads.fileSnapshot(id),
    reads,
  });
  const loopLag = new LoopLag({
    logger: logger("loop_lag", sink),
    runningCount: () => instance.durable.runningCount(),
    runningConversations: () => instance.durable.runningConversations(),

    jobs: () => instance.tasks.names().filter((name) => name !== "watcher"),
  });
  const secretFile = paths.RECURSE_PROXY_SIGN_IN?.secretFile;
  const proxySecret = secretFile
    ? (
        await readFile(secretFile, "utf8").catch((error: Error) => {
          throw new Error(`RECURSE_PROXY_SECRET_FILE: ${error.message}`);
        })
      ).trim()
    : null;
  const jwtSettings = paths.RECURSE_PROXY_SIGN_IN?.jwt;
  const proxyJwt = jwtSettings
    ? new ProxyJwtVerifier(jwtSettings, web, options.ownerNow)
    : null;
  proxyJwt?.start();
  const composed = composeApp({
    router: {
      handle: guardAgentCommands(
        point(
          "http.request",
          (ex) => router.handle(ex as Exchange),
          {
            schema: T.Refine(T.Unknown(), (value) => value instanceof Response),
          },
          pluginFree,
        ),
        (ex) => callerPermissions(ex, loadSaved)?.now.set,
      ),
    },
    loopLag,
    logger: logger("http", sink),
    compression: { enabled: paths.HTTP_RESPONSE_COMPRESSION_ENABLED },
    decompression: { enabled: paths.HTTP_REQUEST_DECOMPRESSION_ENABLED },
    auth: requestAuth({
      owner,
      signIn: (base) =>
        own.access.hasSignIn()
          ? own.access.required("request.sign-in", base)
          : undefined,
      backendKeys,
      apiKeys,
      service: new ServiceAuth({
        principalsFile: paths.RECURSE_SERVICE_PRINCIPALS_FILE,
        tokenFile: paths.RECURSE_SERVICE_TOKEN_FILE,
      }),
      loopbackToken,
      agentToken: (token) =>
        verifyAgentToken(paths.DATA_DIR, token, (cid) =>
          conversations.convRowExists(cid),
        ),
      trustedProxies: paths.RECURSE_TRUSTED_PROXIES,
      proxySignIn: paths.RECURSE_PROXY_SIGN_IN,
      proxySecret,
      proxyJwt,
      serviceOwns: async (principal, cid) =>
        serviceBindings.serviceOwnsConversation(principal, cid),
      logger: web,
      remoteEventLabel: (authorization) =>
        connectedBackends.callbackLabel(authorization),
      ownerSeen: (origin) => connectedBackends.noteUser(origin),
      homeSeen: () => connectedBackends.noteHome(),
      guests: {
        links: shareLinks,
        load: loadSaved,
        decide: (...args) =>
          own.access.required("request.guest", guestPolicy)(...args),
        params: (method, path) => router.match(method, path)?.params ?? {},
      },
    }),
  });

  const handler: Handler = async (ex) => {
    const started = performance.now();
    const response = await composed(ex);
    response.headers.append(
      "server-timing",
      `recurse;dur=${(performance.now() - started).toFixed(3)}`,
    );
    response.headers.set("x-recurse-api", `${API_MAJOR}.${API_REVISION}`);
    return response;
  };

  // Invariant: An agent's call forwarded by an environment is authenticated only by
  // its per-agent token, as a loopback call; the owner's token is refused.
  // Its environment is the tunnel that carried it, never anything it sent.
  const environmentCall = async (
    request: Request,
    label: string,
  ): Promise<Response> => {
    const token = request.headers.get("x-loopback-token") ?? "";
    if (
      !validEnvironmentLabel(label) ||
      label === LOCAL_ENVIRONMENT ||
      !token.startsWith(AGENT_TOKEN_PREFIX) ||
      !(await verifyAgentToken(paths.DATA_DIR, token, (cid) =>
        conversations.convRowExists(cid),
      ))
    )
      return jsonResponse({ detail: "invalid or revoked agent token" }, 401);
    const url = new URL(request.url);
    const headers = new Headers();
    for (const name of [
      "content-type",
      "accept",
      "x-loopback-token",
      "x-recurse-agent",
      "x-recurse-bundled-tool",
    ]) {
      const value = request.headers.get(name);
      if (value !== null) headers.set(name, value);
    }
    return await handler({
      request: new Request(request, { headers }),
      url,
      path: unquote(url.pathname),
      peer: { host: "127.0.0.1", port: 0 },
      client: { host: "127.0.0.1", port: 0 },
      scheme: "http",
      route: null,
      params: {},
      query: {},
      bodyLimit: 4 * 1024 * 1024,
      state: { from_environment: label },
      disableTimeout: () => {},
    });
  };

  const step = async (event: string, work: () => Promise<unknown>) => {
    try {
      await startupMetrics.measure(event, async (m) => {
        m.count("calls");
        await slowSpan(`${event}_call`, undefined, work);
      });
    } catch (error) {
      logException(web, `${event}_failed`, error, { fields: { step: event } });
    }
  };

  const requireWorkingArea = async (): Promise<void> => {
    if (!(await fenced(() => instance.workdirGit.ready()))) {
      if (
        (await instance.workdirGit.targetIsGitRepo()) &&
        (await findGit(options.env)) === null
      )
        throw new GitMissing(GIT_TARGET);
      throw new Error(
        "working area not ready: run setup (`./recurse <target>`) " +
          "or redeploy the instance",
      );
    }
    if (await fenced(() => instance.workdirGit.cloneTargetMismatch()))
      throw new Error(
        "working area belongs to a different target: run setup fresh " +
          "(`./recurse <target>`) or redeploy the instance",
      );
  };

  const detached: Promise<void>[] = [];
  const serve: App["serve"] = async (o) => {
    const durableRuntime = step("load_durable_runtime", () =>
      instance.durable.loadRuntime(),
    );
    await startupMetrics.measure("total", async (total) => {
      await instance.start({
        afterStorage: async () => {
          await sink.persist(paths.DATA_DIR);
          logEvent(web, INFO, "application_started");
        },
        beforeWatcher: async () => {
          await startupMetrics.measure(
            "require_working_area",
            requireWorkingArea,
          );
          await config
            .migrateHooksSwitch()
            .catch((error: unknown) =>
              logException(web, "hooks_switch_not_saved", error),
            );
          // Before agents resume, so that none works without its plugins.
          await own
            .start()
            .catch((error: unknown) =>
              logException(web, "plugins_not_started", error),
            );
        },
      });
      total.count("steps", 3);
    });
    await durableRuntime;
    // Invariant: After storage is ready and before listening: what every open
    // shares.
    await step("warm_durable_open", () => instance.durable.warmOpen());
    let running: RunningServer;
    try {
      running = startServer({
        trustedProxies: paths.RECURSE_TRUSTED_PROXIES,
        handler,
        logger: web,
        host: o.host,
        port: o.port,
        installSignals: o.installSignals,
        shutdown: async (drained) => {
          loopLag.stop();
          logEvent(web, INFO, "application_stopping");
          // Invariant: Requests served during the drain may queue agent-store
          // writes: the store is disposed only once the drain ends or hits its
          // bound.
          await own.close().catch(() => undefined);
          await explorer
            .close()
            .finally(() =>
              instance.shutdown(drained).finally(() => config.close()),
            );
          await sink.file?.close().catch(() => undefined);
        },
      });
    } catch (error) {
      // Invariant: The watcher is already running: stop it before failing (port
      // in use).
      await own.close().catch(() => undefined);
      await explorer
        .close()
        .finally(() => instance.shutdown().finally(() => config.close()));
      throw error;
    }
    loopLag.start();

    const signal = instance.shutdownController.signal;
    const track = (
      name: string,
      work: (signal: AbortSignal) => Promise<void>,
    ) =>
      detached.push(
        instance.tasks
          .spawn(
            name,
            (signal) => slowSpan(`${name}_call`, undefined, () => work(signal)),
            signal,
          )
          .catch((error) => {
            if (!signal.aborted)
              logException(web, `${name}_failed`, error, { level: ERROR });
          }),
      );
    track("git-identity", async () => {
      if (
        (await findGit(options.env)) !== null &&
        (await instance.workdirGit.targetIsGitRepo()) &&
        !(await prepareGitIdentity(paths.REPO_DIR, options.env))
      )
        web.log(
          WARNING,
          "event=git_identity_missing Set user.name and user.email, or configure a GitHub token.",
        );
    });
    // Invariant: Local read of Pi's model list; never delays serving or a turn,
    // and a failure keeps the previous list (step logs its duration and
    // failure).
    track("pi-model-list", async () => {
      await step("list_pi_models", () =>
        listPiModels({
          nativeRequest: (request, opts) =>
            instance.oauth.nativeRequest(request, opts),
          catalog: config.models,
          warn: warnModelList,
        }),
      );
    });
    track("message-search-backfill", (signal) =>
      backfillMessageSearch({
        processes: instance.processes,
        search: durable.messageSearch,
        archive: durable.archive,
        live: () =>
          searchable()
            .filter((row) => !row.side_of)
            .map((row) => durable.searchTarget(String(row.id))),
        yieldToFocus: () => durable.yieldToFocus(),
        signal,
        log: (event, fields) => logEvent(web, INFO, event, { fields }),
      }),
    );
    track("post-listen-maintenance", async () => {
      await step("cleanup_retired_tool_details", () =>
        cleanupRetiredToolDetails({
          retireDetached: () =>
            retireDetached(paths.TOOL_DETAILS_DIR, paths.TRASH_DIR),
          drainTrash: (d) => instance.agentTemp.drainTrash(d),
        }),
      );
      if (signal.aborted) return;
      await step("server_ready_plugins", () =>
        own.calls.maintenance({ type: "server.ready" }),
      );
      // Receipts home held while unreachable finish when it reconnects.
      connected = (environment) => {
        void own.calls
          .maintenance({ type: "environment.connected", environment })
          .catch((error) =>
            logEvent(web, WARNING, "plugin_environment_connected_failed", {
              fields: { error: String(error) },
            }),
          );
      };
    });
    return running;
  };

  return {
    instance,
    router,
    handler,
    sink,
    serve,
    detached,
    connectedBackends,
    relayInbox,
  };
}
