// @tla specs/tla/conversation/ConversationRun.tla: Stop preserves the committed inbox.
// One Harness per conversation; runs outlive HTTP. Keep handles, live rows and
// per-conversation order. Settings owns auth.
// Reap, clear and recovery verify group cleanup before retiring.
import type { PermissionSet } from "../../../permissions";
import type { ThinkingText, TurnPrompt } from "../../../shared/inspector_types";
import type { ViewPage } from "../../../shared/conversation_view";
import type { QueuedAction } from "../../../shared/api/index";
import {
  AgentArchive,
  archivedAgent,
  ReportHolds,
  RequestCaptureWorker,
  runStateClock,
  type ArchivedAgent,
  type ArchiveReason,
} from "../index.ts";
import { checkMarkdown } from "../../../shared/markdown";
import type { PluginServer } from "../../../plugin";
import { ServerStoppingError } from "../stopping_error";
import { needsRecovery } from "./recovery";
import { Promotions, type PromotionRecord } from "./promotion";
import type { AbortScope } from "../../../utils/tasks";
import { Places } from "./places";
import { modelStep } from "../../../utils";
import { join } from "node:path";
import { pendingUserFields, unavailable } from "../../view";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { ImageContent, MutableModels } from "@earendil-works/pi-ai";
import type { ProviderSpec } from "../../../models";
import type { Config } from "../../../config";
import { providerFetch } from "./provider_fetch";
import { OwnPlugins } from "../../../extensions/plugins/own";
import { PluginWork, type RunningHook } from "./plugin_work";
import type { SidebarScript } from "../../../sidebar_script";
import type { EntryId, LiveState } from "@earendil-works/pi-durable";
import type { ImageProcessor } from "@earendil-works/pi-durable/tools";
import type {
  DurableViews,
  PageOptions,
  PublishedFiles,
} from "../durable_rows.ts";
import type { PromptSnapshot } from "../prompt_sections.ts";
import type { SqliteWorker } from "../sqlite_worker.ts";
import type { ReviveState } from "../revive_doc.ts";
import type { TranscriptQuery } from "../transcript.ts";
import type {
  PromptResources,
  PromptResourcesWorker,
} from "../prompt_resources.ts";
import type { DurableReport, ReportOutcome } from "../report.ts";
import type { EnvironmentContext } from "../../runtime/prompts";
import { LOCAL_ENVIRONMENT } from "../../../shared/environment_label";
import { Home, pluginServices } from "./home";
import type { Connection } from "@earendil-works/pi-env";
import type { EnvironmentChange } from "../../../extensions/core/environment/managed_tools.ts";
import type { WorkdirGit } from "../../../workdir_git";
import type { LiveRow } from "../follow.ts";
import { timed, timingDetail, WARNING } from "../../../observability";
import {
  MessageSearch,
  searchFile,
  type SearchTarget,
  type StartupReader,
} from "../../../search";
import type { PiImportOptions, PiImportResult } from "../import_pi_session";
import { runtime, type Runtime } from "./load.ts";
import type { Opened } from "./open";
import { AgentOwner } from "./owner";
import { pluginTasks } from "./plugin_tasks";
import { cancel, send, type SendOptions } from "./send.ts";
import type { OpenQuestion } from "../../../shared/conversation_view";
import { requestClear } from "./clear.ts";
import { forgetFork } from "./delete.ts";
import { closeAll } from "./close.ts";
import { importArchive, importPi, supportsImport } from "./import.ts";
import {
  contextUsage,
  prompt,
  thinking,
  toolDetails,
  turnPrompt,
} from "./reads.ts";

/** Overall bound for a background phase waiting on focused opens. */
const FOCUS_WAIT_MS = 60_000;
/** How long retire() waits for a Harness to close. */
const RETIRE_CLOSE_MS = 5000;

type Rec = Record<string, unknown>;

export interface DurableHostDeps extends PromotionRecord {
  events?: import("../../../events").RecurseEvents;
  dataDir: string;
  /** In-process routes when running without the web application. */
  pluginApi?(
    host: DurableHost,
  ): (path: string, init: RequestInit) => Promise<Response>;
  /** The instance's settings, restricted by the native settings adapter. */
  config?: Config;
  /** The sidebar script the settings tool views and changes. */
  sidebarScript?: SidebarScript;
  /** Where retire() moves a deleted conversation's storage. */
  trashDir: string;
  piAgentDir: string;
  /** An owned record (or selected field), or null when it no longer exists. */
  load(cid: string, fields?: readonly string[]): Rec | null;
  /** ConversationStore.newestSafety's revision, accepted in this process. */
  newestSafetyRev?(cid: string): number | undefined;
  /** Resolve owned upload paths and images before the admission commit. */
  uploadParts?(
    cid: string,
    text: string,
    attachmentIds: readonly string[],
  ): Promise<[string, readonly ImageContent[]]>;
  /** A child process that warms stores for openLive; omitted, none does. */
  startupReader?(): StartupReader;
  /** Ids of every live conversation record, deepest in the tree first. */
  liveIds(): string[];
  /** Protect a managed checkout before a cwd change commits. */
  claimWorkdir?(cid: string, cwd: string, signal?: AbortSignal): Promise<void>;
  /** Save what the owner always allows this agent, or its whole tree. */
  allowAlways?(cid: string, added: PermissionSet, tree: boolean): Promise<void>;
  /** Replace what the owner allows this agent for its current run. */
  allowOnce?(cid: string, added: PermissionSet | null): void;
  /** Whether the agent's tree has other agents. */
  inTree?(cid: string): boolean;
  /** Record the chdir cwd (null after clear) for reads that skip the runtime. */
  cwdChanged?(cid: string, cwd: string | null): void;
  /** Record the agent's current environment after a chdir to another environment. */
  environmentChanged?(cid: string, environment: string): void;
  /** The existing file collection, without loading the tool environment. */
  collectionPath?(conv: Rec): string;
  /** The environment the conversation's tools run with. */
  agentEnv(
    conv: Rec,
    recordTiming?: (phase: string, ms: number) => void,
  ): Promise<Record<string, string>>;
  // Create the publish collection; refuse once conversation deletion begins.
  admitFiles?(conv: Rec): Promise<unknown>;
  /** The conversation's model ("provider/model") and thinking level. */
  settings(conv: Rec): [string, string];
  /** Prompt state for a request in `cwd`; `machine` only with several. */
  promptSnapshot(
    conv: Rec,
    cwd: string,
    environment?: EnvironmentContext,
  ): Promise<PromptSnapshot>;
  /** The project new agents work in, for the plugins that ask about it. */
  workdirGit?: Pick<WorkdirGit, "ready" | "targetIsGitRepo">;
  /** The top agent of the conversation's tree; omitted, itself. */
  treeRoot?(cid: string): string;
  /** Monotonic milliseconds for open diagnostics. */
  openClock?(): number;
  /** Wall-clock milliseconds model requests are stamped with; Date.now. */
  wallClock?(): number;
  /** Log an event, at INFO unless `level` (runtime_logging) is given. */
  log(event: string, fields: Rec, level?: number): void;
  /** The conversation's safety state changed; its tree row should refresh. */
  safetyChanged?(cid: string): void;
  // The conversation's run or live shells changed; its tree row should refresh.
  rowChanged?(cid: string): void;
  /** A tool call printed the URLs of pull requests it created. */
  prsCreated?(cid: string, urls: string[], since: number): void;
  sideReply?(cid: string, key: string): Promise<void>;
  /** The user has a question to answer. */
  questionAsked?(cid: string, question: string): void;
  /** Deliver the answer to question `id` as a message; safe to repeat. */
  answered?(cid: string, id: string, text: string): Promise<unknown>;
  admitReply?(cid: string): Promise<boolean>;
  /** A final reply was committed; `report` names its unreadable images. */
  replyFinished?(
    cid: string,
    text: string,
    current: () => boolean,
    report: (missing: string[]) => Promise<void>,
  ): void;
  /** Effort-1 settings for best-effort top-level conversation naming. */
  titleSettings?(): [string, string];
  /** Apply only while the original default title has not been renamed. */
  applyTitle?(cid: string, title: string): void;
  /** Add one committed reply's provider usage to the agent's lifetime total. */
  usageRecorded?(cid: string, usage: Rec): void;
  deliverNotes?(
    owner: string,
    send: (text: string, messageId: string) => Promise<boolean>,
  ): Promise<false | void | (() => Promise<void>)>;
  /** Persist the time of a newly admitted trusted user message. */
  userMessageAdmitted?(cid: string, at: number): void;
  /** Deliver a return_to_main message to the sender's main conversation. */
  returnToMain?(from: string, message: string): Promise<string | null>;
  /** Deliver one settled run's report to the parent (report.ts). */
  report?(cid: string, report: DurableReport): Promise<ReportOutcome>;
  /** Delete side conversations before clearing their parent's storage. */
  clearingSides?(cid: string): void;
  /** The Settings cap on a model's context window. */
  maximumContextWindow?(): number;
  models?: MutableModels;
  /** A substitute Markdown validator for tests of the server loop. */
  markdownCheckWorker?: string;
  mutateStorage?: PluginServer["mutate"];
  platformNote?(agent: string, text: string): Promise<unknown>;
  /** Settings' custom providers (model-providers.json), from Config's cache. */
  customProviders?(): Record<string, ProviderSpec>;
  /** The server environment's value of a custom provider's own env_key. */
  customProviderEnvValue?(provider: string): string | undefined;
  // Build the Settings model catalog and effort ladder that settings() reads.
  warmSettings?(): void;
  /** How long a latest request stays in memory before it moves to its file. */
  captureIdleMs?: number;
  /** Inject the warming scheduler; other Durable clocks stay real. */
  warmingClock?: import("./cache-deadline").WarmingClock;
  /** How long an unused Harness stays open after its last activity. */
  harnessIdleMs?: number;
  /** Shell registry settings over the defaults, such as the foreground window. */
  shellConfig?: Partial<
    import("../../../extensions/core/shells/registry").ShellConfig
  >;
}

/** Launcher data-dir lock plus old-server exit before new-server start
 * exclude two processes opening the same conversation storage. Members
 * without `private` are shared with the host lifecycle operations. */
export class DurableHost {
  /** The user's own plugins, installed by the app before runs start. */
  ownPlugins?: OwnPlugins;
  private sourceStart?: Promise<void>;
  plugins(
    request?: (path: string, init: RequestInit) => Promise<Response>,
    mutate: PluginServer["mutate"] = this.deps.mutateStorage ??
      ((work) => work()),
  ) {
    const dataDir = this.deps.dataDir;
    return {
      services: {
        ...pluginServices(this),
        agents: (): ReturnType<PluginServer["agents"]> => null,
        agentRequest: async () => new Response(null, { status: 503 }),
        environmentSupplier: (label: string) => this.places.supplier(label),
        environmentsChanged: (_connected?: string) => this.places.changed(),
        tasks: (cid: string) => pluginTasks(this, cid),
        trashDir: this.deps.trashDir,
        withQuestions: () => ({
          agents: [...this.liveRows.keys()].filter(
            (cid) => this.questions(cid).length > 0,
          ),
          complete: this.allOpened,
        }),
        providerFetch: providerFetch((provider) =>
          this.providerToken(provider),
        ),
        mutate,
        agentDir: this.deps.piAgentDir,
        instanceDir: dataDir,
        checkMarkdown: (bytes: ArrayLike<number>) =>
          checkMarkdown(bytes, this.deps.markdownCheckWorker),
        activity: this.hooks.activity,
      },
      events: this.deps.events,
      request,
      dataDir,
    };
  }
  async agentPlugins() {
    if (!this.ownPlugins) {
      const config =
        this.deps.config ??
        (await runtime()).createConfig({
          env: { CHAT_DATA_DIR: this.deps.dataDir },
        });
      this.ownPlugins ??= new OwnPlugins({
        ...this.plugins(this.deps.pluginApi?.(this)),
        config,
        trashDir: this.deps.trashDir,
        env: process.env,
        ready: () => true,
        message: async (_name, _title, agent, text, note) => {
          if (note === "platform" && this.deps.platformNote) {
            await this.deps.platformNote(agent, text);
            return;
          }
          throw new Error("No message service");
        },
        pageVersion: async () => "",
        log: (event, fields, said) =>
          this.deps.log(event, fields, said ? undefined : WARNING),
      });
      this.sourceStart ??= this.ownPlugins.startSources();
    }
    await this.sourceStart;
    return this.ownPlugins;
  }
  readonly places = new Places(() => this.ownPlugins);
  /** The environment holding the data folder; top-level agents start there. */
  defaultEnvironment = LOCAL_ENVIRONMENT;
  #home: Home | null = null;
  private worker: SqliteWorker | null = null;
  private images: Promise<ImageProcessor> | null = null;
  /** The local pi-env daemon hooks and search run on; it dies with us. */
  private localEnvironment: Promise<Connection> | null = null;
  private promptWorker: PromptResourcesWorker | null = null;
  readonly captureWorker = new RequestCaptureWorker();
  /** Focused opens in flight, with their conversation ids. */
  private readonly onDemand = new Map<Promise<Opened>, string>();
  /** Background conversation naming (title.ts), by conversation. */
  readonly titleTasks = new Map<
    string,
    { scope: AbortScope; done: Promise<void> }
  >();
  readonly owners = new Map<string, AgentOwner>();
  hasSession(cid: string) {
    const owner = this.owners.get(cid);
    return !!owner && owner.phase.is !== "closed";
  }
  owner(cid: string) {
    return this.owners.get(cid) ?? new AgentOwner(this, cid);
  }
  /** Side conversations' promotions to subagents (promotion.ts). */
  readonly promotions: Promotions;
  private modelsValue: MutableModels | null = null;
  private catalogRefresh: Promise<unknown> | null = null;
  private syncCustom:
    | ((providers: Record<string, ProviderSpec>) => void)
    | null = null;
  /** Synchronous reads share the row owned by each open handle. */
  readonly liveRows = new Map<string, LiveRow>();
  /** Whether openLive opened every agent with unfinished work. */
  private allOpened = false;
  private startupReader: StartupReader | undefined;
  readonly cacheWarmers = new Set<ReturnType<Runtime["createCacheDeadline"]>>();

  /** Warming includes shells and descendants; compaction checks own input. */
  cacheWarmBusy(cid: string, includeBackground = true): boolean {
    for (const [other, row] of this.liveRows) {
      if (!includeBackground && other !== cid) continue;
      if (
        !row.runId &&
        !row.queued &&
        !(includeBackground && this.shells(other).awaited_count)
      )
        continue;
      let id: string | undefined = other;
      const seen = new Set<string>();
      while (id && !seen.has(id)) {
        if (id === cid) return true;
        seen.add(id);
        const record = this.deps.load(id, ["parent", "side_of"]);
        id =
          !record?.side_of && typeof record?.parent === "string"
            ? record.parent
            : undefined;
      }
    }
    return false;
  }

  invalidatePromptCache(cid: string): void {
    modelStep("ConversationRun", "Invalidate", this.traceInstance(cid));
    for (const warmer of this.cacheWarmers) warmer.cancel(cid);
  }

  /** The conversation's model-step trace while it is open and recorded. */
  traceInstance(cid: string): string | undefined {
    return this.liveRows.get(cid)?.trace;
  }

  reconcileCacheWarmers(): void {
    for (const warmer of this.cacheWarmers) warmer.reconcile();
  }
  private readonly viewListeners = new Map<string, Set<() => void>>();
  views: DurableViews | null = null;
  readonly reportHolds = new ReportHolds(
    this.liveRows,
    (cid) => !!this.owners.get(cid)?.clear,
    (cid) => this.deleting(cid),
  );
  /** Each conversation's sends and clear requests, in order. */
  private readonly chains = new Map<string, Promise<unknown>>();
  closing = false;
  private closingTask: Promise<void> | null = null;
  /** Stores kept at reap and clear, for revive. */
  readonly archive: AgentArchive;
  readonly messageSearch: MessageSearch;
  /** Global hook files and the hooks running now. */
  readonly hooks = new PluginWork(this);
  readonly storageReads = new Map<
    string,
    Set<{
      done: Promise<void>;
      cid: string;
      page: string;
      started: number;
    }>
  >();

  constructor(
    readonly deps: DurableHostDeps,
    readonly focusWaitMs = FOCUS_WAIT_MS,
  ) {
    this.messageSearch = new MessageSearch(
      deps.log,
      async (target) =>
        this.worker?.hasDatabase(target.path)
          ? this.worker.syncSearch(target)
          : undefined,
      (target) => this.home()?.mirror(searchFile(target.path), deps.dataDir),
    );
    this.promotions = new Promotions({
      ...deps,
      stopping: (cid) => this.closing || this.deleting(cid),
      serial: (cid, step) => this.serial(cid, step),
      open: (cid) => this.open(cid),
      storage: async (path) => {
        const rt = await runtime();
        return this.messageSearch.withStores([path], () =>
          rt.openWorkerSqliteStorage(this.sqlite(rt), path),
        );
      },
      models: () => this.models(),
      forget: (cid, main) => forgetFork(this, main, cid),
    });
    this.archive = new AgentArchive(
      join(deps.dataDir, "agent-archive"),
      async (path) => this.sqlite(await runtime()).openDatabase(path),
      (paths, operation) =>
        this.messageSearch.withStores(paths, operation, true),
    );
  }

  /** Subscribe to one conversation's live changes; the caller unsubscribes. */
  subscribeView(cid: string, listener: () => void): () => void {
    let listeners = this.viewListeners.get(cid);
    if (!listeners) this.viewListeners.set(cid, (listeners = new Set()));
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (!listeners.size && this.viewListeners.get(cid) === listeners)
        this.viewListeners.delete(cid);
    };
  }

  /** Wake only subscribers of the changed conversation. */
  viewChanged(cid: string): void {
    for (const listener of this.viewListeners.get(cid) ?? []) listener();
  }

  /** The SQLite worker owner, loaded with the runtime. */
  sqlite(rt: Runtime): SqliteWorker {
    return (this.worker ??= new rt.SqliteWorker());
  }

  imageService(): Promise<ImageProcessor> {
    return (this.images ??=
      import("@earendil-works/pi-durable/images/node").then(
        ({ createNodePhotonImages }) => createNodePhotonImages(),
      ));
  }

  private async waitStorageReads(cid?: string): Promise<void> {
    const readers =
      cid === undefined
        ? [...this.storageReads.values()].flatMap((leases) => [...leases])
        : [...(this.storageReads.get(this.storagePath(cid)) ?? [])];
    if (!readers.length) return;
    const started = performance.now();
    const holders = readers.map(({ cid, page, started: since }) => ({
      cid,
      page,
      held_ms: Math.round(started - since),
    }));
    this.deps.log("durable_storage_read_wait", { cid, holders });
    await Promise.all(readers.map((reader) => reader.done));
    this.deps.log("durable_storage_read_wait_done", {
      cid,
      holders,
      wait_ms: Math.round(performance.now() - started),
    });
  }

  // Archive eligible storage, then finish retirement under the reader fence.
  // Failure logs its cause at WARNING and returns false.
  async keepStore(
    cid: string,
    reason: ArchiveReason,
    key: string | undefined,
    finish: () => boolean | Promise<boolean>,
  ): Promise<boolean> {
    const conv = this.deps.load(cid);
    const retained =
      conv !== null && conv.service_principal == null && key !== undefined
        ? { conv, key }
        : null;
    try {
      await this.waitStorageReads(cid);
      const move = async () => {
        if (retained) {
          const { conv, key } = retained;
          await this.archive.keep(
            join(this.storagePath(cid), ".."),
            archivedAgent(
              cid,
              key,
              reason,
              conv,
              (parent) => this.deps.load(parent, ["title"])?.title,
            ),
          );
        }
        return finish();
      };
      const target = this.searchTarget(cid);
      return retained
        ? await this.messageSearch.rotate(target, move)
        : await this.messageSearch.withStores([target.path], move, true);
    } catch (error) {
      this.deps.log(
        "durable_archive_failed",
        { cid, reason, error: String(error) },
        WARNING,
      );
      return false;
    }
  }

  // Validate/copy external history off the event loop, before creating an
  // agent.
  importArchive(path: string): Promise<ArchivedAgent> {
    return importArchive(this, path);
  }

  /** What the first open of a revived conversation settled (revive_doc.ts). */
  async revived(cid: string): Promise<ReviveState | undefined> {
    const { harness, conversation } = await this.open(cid);
    const { ReviveDoc } = await runtime();
    return harness.snapshot(ReviveDoc, conversation.id, context);
  }

  // A conversation whose deletion started (the reap stamps reap_deferred
  // before any effect, and it is never cleared) or whose record is gone.
  deleting(cid: string): boolean {
    const conv = this.deps.load(cid, ["reap_deferred"]);
    return conv === null || Boolean(conv.reap_deferred);
  }

  /** Whether `conv` is a Durable conversation. */
  owns(conv: Rec | null | undefined): boolean {
    return conv?.backend === "durable";
  }

  /** Settings' shared models, custom providers and stored catalog. */
  async models(): Promise<MutableModels> {
    if (this.modelsValue === null) {
      const rt = await runtime();
      if (this.modelsValue === null) {
        this.modelsValue =
          this.deps.models ??
          rt.durableModels(
            this.deps.piAgentDir,
            (message, note) =>
              this.deps.log(
                note ? "pi_model_config_note" : "pi_model_config_invalid",
                { message },
                note ? undefined : WARNING,
              ),
            () => Object.keys(this.deps.customProviders?.() ?? {}),
            this.deps.config?.env,
          );
      }
      this.syncCustom ??= rt.customProviderSync(this.modelsValue, (provider) =>
        this.deps.customProviderEnvValue?.(provider),
      );
    }
    if (!this.deps.models) {
      this.catalogRefresh ??= this.modelsValue
        .refresh({ allowNetwork: false })
        .finally(() => {
          this.catalogRefresh = null;
        });
      await this.catalogRefresh;
    }
    try {
      this.syncCustom!(this.deps.customProviders?.() ?? {});
    } catch {
      // Invariant: An unreadable model-providers.json keeps the last providers.
    }
    return this.modelsValue;
  }

  /** A Settings provider login's token, as Pi gives `"auth": { "provider" }`
   * MCP servers; undefined when signed out. */
  async providerToken(provider: string): Promise<string | undefined> {
    return (await runtime()).providerToken(await this.models(), provider);
  }

  /** A root conversation's search store, without opening its Harness. */
  searchTarget(cid: string): SearchTarget {
    return { cid, path: this.storagePath(cid) };
  }

  storagePath(cid: string): string {
    return join(
      this.deps.dataDir,
      "conversations",
      cid,
      "durable",
      "session.sqlite",
    );
  }

  /** Background phases yield to other conversations' focused opens. */
  async yieldToFocus(
    excludeCid?: string,
    deadline = performance.now() + this.focusWaitMs,
  ): Promise<boolean> {
    const started = performance.now();
    for (;;) {
      const pending = [...this.onDemand].filter(
        ([, cid]) =>
          excludeCid === undefined ||
          (cid !== excludeCid &&
            this.deps.load(cid, ["side_of"])?.side_of !== excludeCid),
      );
      if (!pending.length) return true;
      const cids = pending
        .map(([, cid]) => cid)
        .slice(0, 3)
        .join(",");
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<true>((done) => {
        timer = setTimeout(
          done,
          Math.max(0, deadline - performance.now()),
          true,
        );
      });
      const settled = Promise.allSettled(pending.map(([opened]) => opened));
      const bounded = await Promise.race([settled.then(() => false), late]);
      clearTimeout(timer);
      const waited_ms = Math.round(performance.now() - started);
      if (bounded) {
        this.deps.log(
          "durable_focus_wait_bounded",
          { cids, waited_ms },
          WARNING,
        );
        return false;
      }
    }
  }

  supportsImport(conv: Rec): Promise<boolean> {
    return supportsImport(this, conv);
  }

  /** Build historical storage only; never open a Harness that can run tools. */
  importPi(
    conv: Rec,
    options: Pick<PiImportOptions, "state" | "publish">,
    signal: AbortSignal,
  ): Promise<PiImportResult> {
    return importPi(this, conv, options, signal);
  }

  /** An on-demand open never waits for a background-resume slot. */
  open(cid: string): Promise<Opened> {
    const opened = this.getOpened(cid);
    this.onDemand.set(opened, cid);
    const settled = () => this.onDemand.delete(opened);
    void opened.then(settled, settled);
    timingDetail("conversation_open_cid", cid);
    return timed("conversation_open_wait", () => opened);
  }

  getOpened(cid: string, background = false): Promise<Opened> {
    if (this.closing)
      return Promise.reject(new ServerStoppingError("server is stopping"));
    if (this.deleting(cid))
      return Promise.reject(new Error(`conversation is being deleted: ${cid}`));
    return this.owner(cid).open(background);
  }

  private async closeStartupReader(): Promise<void> {
    await this.startupReader
      ?.close()
      .catch((error) =>
        this.deps.log("durable_store_warm_failed", { error: String(error) }),
      );
  }

  /** Resume unfinished Durable work; idle conversations open on demand. */
  async openLive(): Promise<void> {
    const cids = this.deps
      .liveIds()
      .filter((cid) => this.owns(this.deps.load(cid, ["backend"])));
    let failed = false;
    const reader = (this.startupReader = this.deps.startupReader?.());
    try {
      for (const cid of cids) {
        if (this.closing) return;
        try {
          if ((await needsRecovery(this, cid, reader)) && !this.closing)
            await this.getOpened(cid, true);
          this.promotions.resume(cid);
        } catch (error) {
          failed = true;
          this.deps.log(
            "durable_open_live_failed",
            { cid, error: String(error) },
            WARNING,
          );
        }
      }
    } finally {
      await this.closeStartupReader();
    }
    this.allOpened = !failed;
    const plugins = await this.agentPlugins();
    plugins.onChange((started) => {
      for (const [cid, row] of this.liveRows) {
        if (!row.questions?.refresh()) continue;
        this.deps.rowChanged?.(cid);
        this.viewChanged(cid);
      }
      if (started) void plugins.calls.notify({ type: "agents.ready" });
    });
    await plugins.calls.notify({ type: "agents.ready" });
  }

  /**
   * Admit one input; resolves with its request id once Durable committed it,
   * or null when the conversation is being deleted (host/send.ts).
   */
  send(
    cid: string,
    content: string,
    requestId: string,
    options: SendOptions = {},
  ): Promise<string | null> {
    return send(this, cid, content, requestId, options);
  }

  /** Run `step` after the conversation's earlier sends and clear requests. */
  serial<T>(cid: string, step: () => Promise<T>): Promise<T> {
    const result = (this.chains.get(cid) ?? Promise.resolve()).then(step);
    // The caller awaits `result` and sees its failure; `tail` only orders steps.
    const tail = result.catch(() => undefined);
    this.chains.set(cid, tail);
    void tail.then(() => {
      if (this.chains.get(cid) === tail) this.chains.delete(cid);
    });
    return result;
  }

  /**
   * Withdraw one queued input by its request id (also one held by a clear).
   * False when it already reached the transcript or does not exist.
   */
  cancel(cid: string, requestId: string): Promise<boolean> {
    return cancel(this, cid, requestId);
  }

  /**
   * Leave the newest blocked prompt's failed turns out of later requests
   * (refusals.ts); `session` is the view page's session for this storage.
   */
  async removeBlockedPrompt(
    cid: string,
    session: string,
    reply: number,
  ): Promise<number | "compacting" | null> {
    const generation = session.startsWith(`${cid}:d-`)
      ? session.slice(cid.length + 3)
      : null;
    if (generation === null || this.deleting(cid)) return null;
    const { removeBlockedPrompt } = await runtime();
    return this.serial(cid, async () =>
      removeBlockedPrompt(
        (await this.open(cid)).conversation,
        generation,
        reply as EntryId,
        context,
      ),
    );
  }

  /** Clear once queued input has run and reports are delivered (clear.ts). */
  clear(cid: string): Promise<QueuedAction | null> {
    return requestClear(this, cid);
  }

  /** Queued rows, then the rows a clear holds. */
  pendingRows(cid: string): Rec[] {
    const held = (this.owners.get(cid)?.clear?.held ?? []).map((item) => ({
      id: item.requestId,
      role: "user",
      ...pendingUserFields(item.content),
    }));
    const row = this.liveRows.get(cid);
    const rows = [...(row?.pending ?? []), ...held];
    const error = row?.modelError;
    if (error !== undefined && rows[0]) rows[0] = { ...rows[0], error };
    return rows;
  }

  /** ["clear"] while a requested clear waits. */
  pendingActions(cid: string): string[] {
    return this.owners.get(cid)?.clear ? ["clear"] : [];
  }

  async live(cid: string): Promise<Readonly<LiveState> | undefined> {
    const { harness, conversation } = await this.open(cid);
    const { LiveDoc } = await runtime();
    return harness.snapshot(LiveDoc, conversation.id, context);
  }

  /**
   * Abort the matching run, retaining queued input; `expected` fences storage.
   * False when no matching run or opened storage remains.
   */
  async stop(
    cid: string,
    expectedRun?: string,
    expected?: Opened,
  ): Promise<boolean> {
    const opening = this.open(cid);
    const owner = this.owners.get(cid);
    const waiting = !expected && owner?.phase.is === "opening";
    const note: { run?: string; stopped?: boolean } = { run: expectedRun };
    if (waiting) {
      owner.stops.add(note);
      modelStep("AgentOwner", "AskStop", owner.trace);
    }
    try {
      const opened = await opening;
      if (expected && expected !== opened) return false;
      return note.stopped ?? this.abortRun(cid, opened, expectedRun);
    } catch (error) {
      if (waiting) modelStep("AgentOwner", "StopEnds", owner.trace);
      throw error;
    } finally {
      if (waiting) owner.stops.delete(note);
    }
  }

  async abortRun(cid: string, { harness, row }: Opened, expectedRun?: string) {
    this.invalidatePromptCache(cid);
    const scope = expectedRun ?? row.runId;
    while (row.runId === scope && row.runTaskId !== undefined) {
      const task = row.runTaskId;
      if ((await harness.abortTask(task, context)) === "marked") return true;
      // The generation handed over before the abort reached Pi.
      if (row.runTaskId === task) break;
    }
    return false;
  }

  // The user's /compact: start a manual compaction, which summarizes while
  // the conversation keeps working and places its summary at the next boundary.
  // Null when the conversation is being deleted.
  async compact(cid: string): Promise<QueuedAction | null> {
    if (this.deleting(cid)) return null;
    const opened = await this.open(cid);
    await opened.compact();
    return { id: cid, action: "compact", queued: this.isRunning(cid) };
  }

  // "Stop processes": stop the conversation's shell groups and scripts in
  // the background and log the outcome; the run, if any, keeps going. False
  // when deleting or an idle-only request races a new run.
  async stopProcesses(
    cid: string,
    { idleOnly = false } = {},
  ): Promise<boolean> {
    if (this.deleting(cid)) return false;
    const { harness, conversation } = await this.open(cid);
    const { LiveDoc, stopConversationShells } = await runtime();
    const inspection = idleOnly ? await harness.inspect(context) : undefined;
    if (
      inspection &&
      (await harness.snapshot(LiveDoc, conversation.id, context))?.run
    )
      return false;
    void stopConversationShells(
      harness,
      conversation.id,
      context,
      inspection,
    ).then(
      (result) => this.deps.log("durable_stop_processes", { cid, ...result }),
      (error) =>
        this.deps.log("durable_stop_processes_failed", {
          cid,
          error: String(error),
        }),
    );
    return true;
  }

  /** Authoritative run status for Stop, independent of the deferred tracker. */
  async stopStatus(cid: string): Promise<[string | null, string | null]> {
    const run = (await this.open(cid)).row.runId;
    return run === undefined ? [null, null] : ["running", run];
  }

  isRunning(cid: string): boolean {
    return this.liveRows.get(cid)?.runId !== undefined && !this.deleting(cid);
  }

  /** Commit-published [status, run id] for rows and lifecycle reads. */
  liveStatus(cid: string): [string | null, string | null] {
    const run = this.isRunning(cid) ? this.liveRows.get(cid)?.runId : undefined;
    return run === undefined ? [null, null] : ["running", run];
  }

  private openQuestions(cid: string) {
    const row = this.owners.get(cid)?.clear
      ? undefined
      : this.liveRows.get(cid);
    return [...(row?.questions?.listed.values() ?? [])];
  }

  /** The questions the user can still answer, oldest first. */
  questions(cid: string): OpenQuestion[] {
    return this.openQuestions(cid).flatMap(({ card, hidden }) =>
      hidden ? [] : [card],
    );
  }

  /** An open question, also of an agent that is not open yet. */
  async question(cid: string, id: unknown): Promise<OpenQuestion | undefined> {
    await this.open(cid);
    return this.openQuestions(cid).find(({ card }) => card.id === id)?.card;
  }

  /** Answer one question; false when it was answered or withdrawn before. */
  async answer(
    cid: string,
    id: string,
    answer: string | null,
  ): Promise<boolean> {
    if (!this.liveRows.has(cid)) await this.open(cid);
    const question = this.openQuestions(cid).find(({ card }) => card.id === id);
    return question ? question.answer(cid, id, answer) : false;
  }

  /** Withdraw every open question. */
  async cancelQuestions(cid: string): Promise<void> {
    await Promise.all(
      this.openQuestions(cid).map(({ card, answer }) =>
        answer(cid, card.id, null),
      ),
    );
  }

  /** Reap: close with verified cleanup, then retire storage (delete.ts). */
  async retire(cid: string, timeoutMs = RETIRE_CLOSE_MS): Promise<boolean> {
    if (this.closing) return false;
    if (!this.hasSession(cid) && !this.owns(this.deps.load(cid, ["backend"])))
      return true;
    return this.owner(cid).delete(timeoutMs);
  }

  /** The remote default environment's files; null when home is this computer. */
  home(): Home | null {
    if (this.defaultEnvironment === LOCAL_ENVIRONMENT) return null;
    if (this.#home?.label !== this.defaultEnvironment)
      this.#home = new Home(this.defaultEnvironment, this.places);
    return this.#home;
  }

  /** The conversation's current environment, as recorded, even once removed:
   * calls there are refused rather than run locally. */
  currentEnvironment(cid: string): string {
    const environment = this.deps.load(cid, ["machine"])?.machine;
    return typeof environment === "string" ? environment : LOCAL_ENVIRONMENT;
  }

  /** Where a conversation's shell records live. */
  shellState(cid: string, watch = true) {
    return {
      recoverRemote: watch
        ? (id: string, work: () => Promise<boolean>) =>
            this.places.recover(`${cid}:${id}`, async () => {
              try {
                return await work();
              } catch (error) {
                this.deps.log("remote_recovery_failed", {
                  cid,
                  error: String(error),
                });
                return false;
              }
            })
        : undefined,
      stateDir: join(this.storagePath(cid), "..", "shells"),
      stopRemote: (label: string, pgid: number, pairing?: string) =>
        this.places.stopRemote(label, pgid, cid, pairing),
    };
  }

  /** The latest captured request, for the inspector (host/reads.ts). */
  prompt(cid: string, includeSafetyReview = false): Promise<Rec> {
    return prompt(this, cid, includeSafetyReview);
  }

  /** Full payloads, addressed by their existing tool task identity. */
  toolDetails(
    cid: string,
    artifactId: string,
    includeOwnerFailure = false,
  ): Promise<Rec | null> {
    return toolDetails(this, cid, artifactId, includeOwnerFailure);
  }

  /**
   * Owner-only control for AgentNode.setSafety: commit request `rev`.
   * `admits` runs inside the commit: false commits nothing, returns false.
   */
  async setSafetyReviewOff(
    cid: string,
    off: boolean,
    rev?: number,
    admits?: () => boolean,
  ): Promise<boolean> {
    const { conversation, row } = await this.open(cid);
    const safety = await runtime();
    if (
      !(await safety.setSafetyReviewOff(
        conversation,
        off,
        context,
        rev,
        admits,
      ))
    )
      return false;
    row.safetyOff = off;
    row.safetyOffRev = off ? rev : undefined;
    if (off) row.safetyUnavailable = undefined;
    this.deps.safetyChanged?.(cid);
    return true;
  }

  /** The conversation's cwd on its current remote environment: the folder it
   * moved to there, else its agent folder; null on the local environment or
   * before that environment ever connected. */
  async environmentCwd(cid: string): Promise<string | null> {
    const label = this.currentEnvironment(cid);
    if (!this.places.place(label)) return null;
    const { conversation, harness } = await this.open(cid);
    const { EnvironmentsDoc: EnvironmentsDoc } = await runtime();
    const moved = (
      await harness.snapshot(EnvironmentsDoc, conversation.id, context)
    )?.cwds[label];
    if (moved) return moved;
    const agents = this.places.place(label)?.state().agents;
    return agents ? join(agents, cid) : null;
  }

  /** Durable's persisted chdir cwd, also used in runtime prompts. */
  async effectiveCwd(cid: string): Promise<string | null> {
    const { conversation } = await this.open(cid);
    return (await conversation.agent(context)).cwd ?? null;
  }

  // Atomically change tool environment overrides for the next tool call.
  // An empty change reads; invalid changes return refusal, not storage errors.
  async changeEnvironment(
    cid: string,
    change: EnvironmentChange,
  ): Promise<{ names: string[]; absent: string[] } | { refused: string }> {
    const { conversation, harness } = await this.open(cid);
    const { EnvironmentDoc, changedOverrides } = await runtime();
    let before: string[] = [];
    let refused: string | undefined;
    let after = (
      await harness.snapshot(EnvironmentDoc, conversation.id, context)
    )?.overrides;
    if (change.unset.length || Object.keys(change.set).length)
      after = await conversation.commit(async (tx) => {
        const doc = await tx.doc(EnvironmentDoc, conversation.id);
        // Invariant: The draft is only readable inside the transaction.
        before = Object.keys(doc.overrides);
        try {
          // Invariant: Pure validation: its throws are refusals, never storage
          // errors.
          return (doc.overrides = changedOverrides(doc.overrides, change));
        } catch (error) {
          refused = (error as Error).message;
          return undefined;
        }
      }, context);
    if (refused !== undefined) return { refused };
    return {
      names: Object.keys(after ?? {}).sort(),
      absent: change.unset.filter((name) => !before.includes(name)),
    };
  }

  /** Whether the newest safety request, recorded and accepted, is OFF at `rev`. */
  safetyOffAllowed(cid: string, rev: number): boolean {
    const record = this.deps.load(cid, ["safety_off", "safety_rev"]);
    const newest = this.deps.newestSafetyRev?.(cid) ?? rev;
    return (
      record?.safety_off === true && record.safety_rev === rev && newest === rev
    );
  }

  get reviewDisabled() {
    return this.ownPlugins?.access.reviewDisabled ?? false;
  }

  /** Whether the record's newest safety request is OFF. */
  safetyRequestedOff(cid: string): boolean {
    return this.deps.load(cid, ["safety_off"])?.safety_off === true;
  }

  /** Whether tools skip review now, as last read from recurse.safety. */
  safetyOffActive(cid: string): boolean {
    const rev = this.liveRows.get(cid)?.safetyOffRev;
    return rev !== undefined && this.safetyOffAllowed(cid, rev);
  }

  /** Load the Durable runtime modules (the server does before listening). */
  async loadRuntime(): Promise<void> {
    await runtime();
  }

  /** Build the shared Models and Settings' catalog before listening, so the
   * first open does neither on the main thread after it. Best-effort: on
   * failure it logs and the first open builds them as before. */
  async warmOpen(): Promise<void> {
    try {
      await this.models();
      this.deps.warmSettings?.();
    } catch (error) {
      this.deps.log(
        "durable_open_warm_failed",
        { error: String(error) },
        WARNING,
      );
    }
  }

  /** The agent's environment; today every agent's is the local one. */
  environment(): Promise<Connection> {
    if (this.closingTask) return Promise.reject(new ServerStoppingError());
    const environment = (this.localEnvironment ??= runtime().then((rt) =>
      rt.localEnvironment((text) =>
        this.deps.log("durable_environment_log", { cid: null, text }),
      ),
    ));
    environment.catch(() => {
      if (this.localEnvironment === environment) this.localEnvironment = null;
    });
    return environment;
  }

  /** How many Durable conversations have a run in progress. */
  runningCount(): number {
    return this.runningConversations().length;
  }

  /** The ids of the Durable conversations with a run in progress. */
  runningConversations(): string[] {
    return [...this.liveRows.keys()].filter((cid) => this.isRunning(cid));
  }

  /** The conversation's file collection: its agent environment's, as on Pi. */
  collection(cid: string, env: Record<string, string>): string {
    return (
      env.RECURSE_COLLECTION_DIR ||
      join(this.deps.dataDir, "conversations", cid, "files")
    );
  }

  // Read files by call ID for publish-CLI bash calls and legacy attachment
  // calls.
  // The bash environment names the publication's owning conversation and call.
  private async publishedFiles(
    cid: string,
    callIds: readonly string[],
  ): ReturnType<PublishedFiles> {
    const { filesForCalls } = await import("../../runtime/attachments");
    const conv = this.deps.load(cid)!;
    const path = this.deps.collectionPath
      ? this.deps.collectionPath(conv)
      : this.collection(cid, {});
    return filesForCalls(path, cid, callIds);
  }

  /** A prompt's context files and skills, read off the event loop. */
  async promptResources(
    cwd: string,
    agentDir: string,
    home?: string,
  ): Promise<PromptResources> {
    const { PromptResourcesWorker, loadPromptResources } =
      await import("../prompt_resources.ts");
    const skillPaths = this.ownPlugins?.skillPaths(true) ?? [];

    if (this.closing)
      return loadPromptResources(cwd, agentDir, skillPaths, home);
    this.promptWorker ??= new PromptResourcesWorker((error) =>
      this.deps.log(
        "durable_prompt_resources_fallback",
        { error: error.message },
        WARNING,
      ),
    );
    return this.promptWorker.load(cwd, agentDir, skillPaths, home);
  }

  /** The /view page; a deleting conversation has no available history. */
  async view(cid: string, options: PageOptions = {}): Promise<ViewPage> {
    if (this.closing) throw new ServerStoppingError("server is stopping");
    if (this.deleting(cid)) return unavailable();
    const owner = this.owners.get(cid);
    const opened = owner?.clear ? undefined : owner?.handle;
    if (opened) owner!.used();
    const files = (callIds: readonly string[]) =>
      this.publishedFiles(cid, callIds);
    const { view } = await import("./view");
    return view(this, cid, options, opened, files);
  }

  // Overlay live run, queue and effective safety state on metadata.
  metadata(cid: string): {
    status: string;
    active_run: string | null;
    active_run_start: number | null;
    run_state_clock: [string, number];
    running_hooks?: RunningHook[];
    questions?: OpenQuestion[];
    pending: Rec[];
    pending_actions: string[];
    safety_off_active: boolean;
    safety_unavailable: string | null;
  } {
    const row = this.liveRows.get(cid);
    const run = this.liveStatus(cid)[1];
    const off = this.safetyOffActive(cid);
    const hooks = this.hooks.running(cid);
    return {
      ...(hooks.length && { running_hooks: hooks }),
      ...(row?.questions?.listed.size && { questions: this.questions(cid) }),
      status: run === null ? "idle" : "running",
      active_run: run,
      active_run_start: row?.runFirstEntry ?? null,
      run_state_clock: runStateClock(),
      pending: this.pendingRows(cid),
      pending_actions: this.pendingActions(cid),
      safety_off_active: off,
      safety_unavailable: off ? null : (row?.safetyUnavailable ?? null),
    };
  }

  // Live shells from open Harness tasks, newest first, without I/O.
  // Include tasks still stopping groups not yet proven gone.
  shells(cid: string, nowMs = Date.now(), includeSilent = true) {
    const inputs = [...(this.liveRows.get(cid)?.shells.values() ?? [])];
    const items = inputs
      .filter((input) => includeSilent || !input.silent)
      .map((input) => ({
        id: input.shellId,
        pid: input.pid,
        pgid: input.pid,
        command: input.command,
        mode: input.mode,
        status: "running" as const,
        started_at: input.startedAt / 1000,
        elapsed_seconds: Math.max(0, (nowMs - input.startedAt) / 1000),
        left: input.left,
      }))
      .sort((a, b) => b.started_at - a.started_at);
    return {
      status: "ready" as const,
      items,
      truncated: false,
      active_count: items.length,
      // Without what finished commands left running, which nothing waits for.
      awaited_count: inputs.filter((shell) => !shell.left && !shell.silent)
        .length,
      background_count: items.length,
    };
  }

  /** The subagent CLI's transcript window (transcript.ts). */
  async transcript(cid: string, options: TranscriptQuery): Promise<Rec> {
    const { conversation } = await this.open(cid);
    const { transcriptWindow } = await import("../transcript.ts");
    return transcriptWindow(conversation, options, context);
  }

  /** Last usage committed while followed; null for cold or unsampled agents. */
  cachedContextUsage(cid: string): Rec | null {
    return this.liveRows.get(cid)?.contextUsage ?? null;
  }

  /** One 64-entry usage page and the latest bounded request capture. */
  contextUsage(cid: string): Promise<Rec> {
    return contextUsage(this, cid);
  }

  // Full thinking of the reply at entry `offset`, or of the live answer at -1.
  thinking(
    cid: string,
    offset: number,
    liveRow?: string,
  ): Promise<ThinkingText | null> {
    return thinking(this, cid, offset, liveRow);
  }

  /** The stored model input or reply, addressed by Durable entry id. */
  turnPrompt(cid: string, offset: number): Promise<TurnPrompt | null> {
    return turnPrompt(this, cid, offset);
  }

  // Stop recorded groups before Harness close, even for abort-ignoring tools.
  // Refuse later opens; pending close keeps storage under the directory lock.
  // Shell tasks survive for restart notices; reject naming any surviving pids.
  close(): Promise<void> {
    return (this.closingTask ??= this.shutdown());
  }

  private async shutdown(): Promise<void> {
    const failures = await closeAll(this);
    await this.closeStartupReader();
    await this.waitStorageReads();
    await this.messageSearch.close();
    await this.archive
      .close()
      .catch((error) =>
        this.deps.log("durable_archive_close_failed", { error: String(error) }),
      );
    await this.worker?.close();
    if (this.sourceStart) await this.ownPlugins?.close();
    (await this.localEnvironment?.catch(() => null))?.close();
    await this.promptWorker?.close();
    await this.captureWorker.close();
    if (failures.length)
      throw new Error(
        `shell processes survived shutdown: ${failures.join("; ")}`,
      );
  }
}
