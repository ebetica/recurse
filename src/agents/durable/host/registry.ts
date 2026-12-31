// Harness extension order is hook order: guard, tools, hooks, side fork.
// Safety review is always installed; user hooks run just before it, so it
// reviews the call as they changed it.
// Prompts snapshot per request; wrappers shorten help, not Pi tool behavior.
import type { RunEnd } from "../follow.ts";
import { tmpdir } from "node:os";
import { realpath } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import {
  BACKGROUND_CONTEXT as context,
  awaitWithContext,
} from "@earendil-works/chord/context";
import type {
  Conversation,
  DocumentReader,
  Extension,
  HarnessOptions,
  Registry,
} from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { LOCAL_ENVIRONMENT } from "../../../shared/environment_label";
import type { DurableHost } from "./host.ts";
import type { Place } from "./places";
import type { RequestCaptures } from "../request_capture.ts";
import { DATA_IS_ON_HOME } from "../../../auth/agent_token";
import {
  ensureAgentToken,
  maskAgentToken,
} from "../../../auth/agent_token/index.ts";
import type { Models } from "@earendil-works/pi-ai";
import { Type as T } from "typebox";
import { point } from "../../../shared/extension_points";
import type { Points, WorkScope as HookScope } from "../../../plugin";
import { pluginEvents, scripts } from "../../../extensions/plugins/own";
import { WARNING } from "../../../observability/runtime_logging";
import { startSlowSpan } from "../../../observability/slow-span";
import { modelRef } from "../model_selection";
import { maskedStream, modelStep, modelTracing } from "../../../utils";
import type { Opening } from "./open.ts";
import {
  mcpServer,
  permitTools,
  permittedTools,
  toolEntry,
} from "./permitted_tools.ts";
import type { HomeData } from "./data_paths.ts";
import { agentFolders, currentPermissions } from "../../../permissions";
import type { Runtime } from "./load.ts";
import { transcriptPath } from "../../runtime";

const FILE_DESCRIPTIONS: Record<string, string> = {
  read: "Read text or jpg/png/gif/webp/bmp images (attached). Text is capped at 2,000 lines/50KB; use offset/limit and continue until complete.",
  write:
    "Write a file, overwriting existing content; creates parent directories.",
  edit: "Replace exact, unique, non-overlapping original-file text (not incrementally). Merge overlapping/nearby changes; omit large unchanged spans.",
};

/** Default whole-output budget of codemode scripts: room for one full read and more. */
const CODEMODE_MAX_OUTPUT_TOKENS = 25_000;
const CODEMODE_OPTIONS = "// @options:";

const CODEMODE_DESCRIPTION =
  "Run raw JavaScript (no JSON/fences) as a restart-resumable async function body in QuickJS; await/return work. No Node, filesystem, network or timers.\n" +
  "await tools.name(args) returns a string or declared object. Thrown errors reject; batch independent calls with Promise.allSettled. Object-returning tools may report failure in fields—check them. Pending calls are cancelled on script end; completed calls are not replayed after restart.\n" +
  'Optional first line: // @options: {"max_output_tokens":25000}; output over this limit (default 25000) is cut in the middle.\n' +
  "Output via text(value), image(dataUrlOrImageBlock), console.log(...) or return; exit() stops. Images also report a saved temporary path.\n" +
  "Scripts running over 10s continue in the background like bash. store(key,value)/load(key) persist JSON across calls. Native tools use the same arguments. Before first use, look up others with api(namespace | name | {query, namespace?}).";

/** Give a script without max_output_tokens Recurse's default output budget. */
function withDefaultBudget(code: string): string {
  if (code.trim() === "") return code;
  const newline = code.indexOf("\n");
  const first = newline === -1 ? code : code.slice(0, newline);
  if (!first.trimStart().startsWith(CODEMODE_OPTIONS))
    return `${CODEMODE_OPTIONS} {"max_output_tokens":${CODEMODE_MAX_OUTPUT_TOKENS}}\n${code}`;
  let options: unknown;
  try {
    options = JSON.parse(first.trimStart().slice(CODEMODE_OPTIONS.length));
  } catch {
    return code;
  }
  if (!options || typeof options !== "object" || Array.isArray(options))
    return code;
  if ("max_output_tokens" in options) return code;
  const merged = { ...options, max_output_tokens: CODEMODE_MAX_OUTPUT_TOKENS };
  return `${CODEMODE_OPTIONS} ${JSON.stringify(merged)}${code.slice(first.length)}`;
}

/** The codemode tool a script task runs: Recurse's default output budget,
 * and the agent resolved afresh. */
function codemodeTool(
  rt: Runtime,
  target: Opening,
  sandbox: InstanceType<Runtime["CodemodeSandbox"]>,
  work: Tools["scripts"],
) {
  const inner = rt.createCodemodeTool({ sandbox, models: false });
  return {
    ...inner,
    // Invariant: Pi caches the agent across beforeTool/execute. Resolve
    // hook-installed tools afresh (codemode.js:215).
    execute: async (
      args: { code?: unknown },
      api: Parameters<typeof inner.execute>[1],
      ctx: Parameters<typeof inner.execute>[2],
    ) => {
      const result = await inner.execute(
        { ...args, code: withDefaultBudget(String(args.code)) },
        {
          ...api,
          agent: async (readContext) =>
            (await target.harness!.conversation(
              api.conversationId,
              readContext,
            ))!.agent(readContext),
        },
        ctx,
      );
      if (result.kind) return result;
      return work.finish(result, { api, context: ctx });
    },
  };
}

/** Pi context retention; idle Harnesses and captures are evicted after it. */
export const CONTEXT_RETENTION_MS = 600_000;

export interface Tools {
  registry: Registry;
  context: ReturnType<Runtime["createContext"]>;
  shells: ReturnType<Runtime["createShells"]>;
  /** File writes after user hooks have expanded or changed the path. */
  folderLimits: Extension;
  onDemand: Extension;
  permissionAnswer: ReturnType<Runtime["createFolderLimits"]>["answered"];
  /** Read again what the owner allowed once, which ends with its run. */
  refreshOnce(): Promise<void>;
  shellState: ReturnType<DurableHost["shellState"]>;
  scripts: ReturnType<typeof scripts>;
  sandbox: InstanceType<Runtime["CodemodeSandbox"]>;
  captures: RequestCaptures;
  reviewCaptures: RequestCaptures;
  warmer: ReturnType<Runtime["createCacheDeadline"]>;
  /** The local environment's pi-env connection for file tools, shells and MCP servers. */
  environment: ReturnType<Runtime["localEnvironment"]>;
  files(
    label: string,
    id: Conversation["id"],
  ): Promise<{ env: ExecutionEnv; collection: string }>;
  /** The tool environment of a conversation, on its current environment. */
  env(
    target: Parameters<NonNullable<HarnessOptions["env"]>>[0],
    context: Context,
  ): Promise<ExecutionEnv>;
  turn(models: Models): Models["streamSimple"];
  review(models: Models, id: string): Models["completeSimple"];
  fallbackSummary: Parameters<Runtime["withCurrentToolNamesReplayed"]>[1];
  /** The cwd and tool environment of the conversation's next tool call. */
  scope(): Promise<{
    cwd: string;
    env: Record<string, string>;
    /** Names the conversation's env tool overrides in `env`. */
    overrides: string[];
    /** What hooks set for bash commands, by environment (hooks/environment.ts). */
    hookEnvironment: Record<
      string,
      { text: string; names: string[]; shown: string[] }
    >;
  }>;
  /** The agent's per-agent token, minted on first use. */
  agentToken(): Promise<string>;
  /** Where hook files run: the cwd and environment, and a remote environment. */
  hookScope: HookScope;
  events: Extension;
  /** Close the shells, search, codemode workers, MCP servers and environment. */
  release(shellStop?: Promise<void>): Promise<void>;
}

function reviewCaptureFailed(host: DurableHost, cid: string): void {
  try {
    host.deps.log("safety_review_capture_failed", { cid }, WARNING);
  } catch {} // The logger itself failed; nothing is left to report to.
}

/** Log a failure as `event`, with the conversation and the error's message. */
export const failureLog =
  (host: DurableHost, cid: string) => (event: string) => (error: unknown) =>
    host.deps.log(event, {
      cid,
      error: error instanceof Error ? error.message : String(error),
    });

/** The transcript Agent context names: none while a remote home is offline. */
const transcript = (host: DurableHost, cid: string) => {
  const home = host.home();
  const dataDir = home === null ? host.deps.dataDir : home.dataDir;
  return dataDir === null ? undefined : transcriptPath(dataDir, cid);
};

/** The conversation that owns Durable conversation `id`: a side's or main. */
const owner = (target: Opening, id: Conversation["id"] | undefined) =>
  (id === undefined ? undefined : target.owners.get(String(id))) ?? target.cid;

const shellLabel = (
  host: DurableHost,
  target: Opening,
  id: Conversation["id"],
  label: string | undefined,
) => label ?? host.currentEnvironment(owner(target, id));

/** Install the side guard and the conversation's tools; open its search,
 * MCP servers, codemode sandbox and request captures. */
export async function installTools(
  host: DurableHost,
  rt: Runtime,
  target: Opening,
  yieldToFocus: () => Promise<void>,
  phase: (name: string) => void,
): Promise<Tools> {
  const { cid, conv, cwd, path, env: baseEnv } = target;
  const report = failureLog(host, cid);
  // The agent's own credential for Recurse tools (auth/agent_token.ts); its
  // processes find the file, so it is never in the environment or prompt.
  let minted: Promise<string> | undefined;
  const agentToken = () =>
    (minted ??= (
      host.deleting(cid) || host.deps.load(cid, ["id"]) == null
        ? Promise.reject(new Error(`agent ${cid} no longer exists`))
        : ensureAgentToken(host.deps.dataDir, cid)
    ).catch((error) => {
      minted = undefined;
      throw error;
    }));
  const scope = async () => {
    await agentToken().catch(report("agent_token_failed"));
    const conversation = target.conversation!;
    const agent = await conversation.agent(context);
    const overrides = (
      await target.harness!.snapshot(
        rt.EnvironmentDoc,
        conversation.id,
        context,
      )
    )?.overrides;
    const effectiveCwd = agent.cwd ?? cwd;
    const names = Object.keys(rt.unprotectedOverrides(overrides ?? {}));
    const hookDoc = await target.harness!.snapshot(
      rt.HookEnvironmentDoc,
      conversation.id,
      context,
    );
    // Bash only: hook processes, codemode and MCP never get these. Each
    // environment's bash gets only what hooks that ran there set.
    const hookEnvironment: Record<
      string,
      { text: string; names: string[]; shown: string[] }
    > = {};
    const perEnvironment = Object.entries({
      ...hookDoc?.machines,
      [LOCAL_ENVIRONMENT]: hookDoc?.vars ?? {},
    }).filter(([, vars]) => Object.keys(vars).length);
    if (perEnvironment.length) {
      const live = await plugins.calls.environmentSources(cid);
      for (const [label, vars] of perEnvironment) {
        const text = rt.hookEnvironmentText(vars, live, names);
        if (text) hookEnvironment[label] = text;
      }
    }
    return {
      cwd: effectiveCwd,
      env: {
        ...rt.scopedEnvironment(baseEnv, overrides),

        RECURSE_AGENT_ID: cid,
        RECURSE_COLLECTION_DIR: host.collection(cid, baseEnv),
        RECURSE_WORKDIR: effectiveCwd,
      },
      overrides: names,
      hookEnvironment,
    };
  };
  // Invariant: Each Harness owns its Registry; safety hooks resolve their
  // conversation only from the Harness where the extension is installed.
  /** Home and this agent's scratch folders (data_paths.ts). */
  const homeData = (): HomeData => {
    const remote = host.home();
    const label = remote ? remote.label : LOCAL_ENVIRONMENT;
    const tmpOn = (on: string) => {
      if (on === LOCAL_ENVIRONMENT) return baseEnv.RECURSE_AGENT_TMPDIR;
      const agents = host.places.place(on)?.state().agents;
      return agents ? join(agents, cid, "tmp") : undefined;
    };
    return {
      label,
      dataDir: remote ? remote.dataDir : host.deps.dataDir,
      tmpOn,
    };
  };
  const multiEnvironment = () =>
    host.places.labels(host.currentEnvironment(cid)).length > 1 ||
    host.currentEnvironment(cid) !== LOCAL_ENVIRONMENT;
  const mayDo = () =>
    currentPermissions(
      host.deps.load(cid, ["permissions", "allowed_once"]) ?? conv,
    );
  const created = rt.createRegistry();
  const plugins = await host.agentPlugins();
  const values = {
    permissions: () => folderLimits.permissions(),
    id: cid,
    agentOf: (id: Conversation["id"]) => owner(target, id),
    environment: (id: string) => host.currentEnvironment(id),
  };
  const work = scripts(values);
  const everything = plugins.wrapRegistry(
    created,
    values,
    () => mayDo().set,
    permittedTools,
  );
  const registry = permitTools(created, mayDo, cid, {
    dataDir: host.deps.dataDir,
    piAgentDir: host.deps.piAgentDir,
    cwd: async () => (await target.conversation!.agent(context)).cwd ?? cwd,
    environment: () => host.currentEnvironment(cid),
    environmentArguments: () => multiEnvironment(),
    home: () => (host.home() === null ? null : host.defaultEnvironment),
    homeData,
    places: host.places,
  });
  registry.install(rt.sideGuard((id) => owner(target, id) !== cid));
  const fileTools = [
    rt.createReadTool({ images: await host.imageService() }),
    rt.createWriteTool(),
    rt.createEditTool(),
  ];
  registry.install(
    rt.defineExtension({
      name: "recurse-file-tools",
      tools: fileTools,
      wraps: fileTools.map((tool) =>
        rt.wrapTool(tool, (inner) => ({
          ...inner,
          description: FILE_DESCRIPTIONS[inner.name] ?? inner.description,
        })),
      ),
    }),
  );
  type ModelRequest = Parameters<Points["model.request"]>[0];
  const refreshes = new WeakMap<object, NonNullable<ModelRequest["cache"]>>();
  const session = {};
  const watch = <A extends unknown[]>(callback?: (...args: A) => unknown) =>
    callback &&
    ((...args: A) => {
      void Promise.resolve()
        .then(() => callback(...structuredClone(args)))
        .catch(() => {}); // Observer errors cannot turn a denial into an unavailable review.
    });
  const streamResult = {
    sync: true,
    once: true,
    layers: () => plugins.hostLayers.get("model.request")!,
    schema: T.Refine(T.Unknown(), (value) => {
      const stream = value as ReturnType<Models["streamSimple"]> | undefined;
      return (
        typeof stream?.result === "function" &&
        typeof stream[Symbol.asyncIterator] === "function"
      );
    }),
    error: "Return the model stream synchronously.",
  };
  const stream =
    (
      models: Models,
      purpose: ModelRequest["purpose"],
      agent?: string,
    ): Models["streamSimple"] =>
    (model, context, options) => {
      const id = agent ?? target.sessions.get(options?.sessionId ?? "") ?? cid;
      const replay = rt.compactionReplay(
        context.messages,
        transcript(host, cid),
      );
      const request = point(
        "model.request",
        ({ model, context, options, cache, checkpoint }) => {
          const final = replay.apply(
            context.messages,
            model,
            models,
            options,
            checkpoint?.block,
          );
          if (purpose === "turn" && final.options && cache)
            refreshes.set(final.options, cache);
          return models.streamSimple(
            model,
            { ...context, messages: final.messages },
            final.options,
          );
        },
        streamResult,
      );
      // Pi's payload hook belongs to the running task; only wrapper transforms survive for cache refresh.
      let prior = purpose === "turn" ? options?.onPayload : undefined;
      const response = request({
        agent: id,
        checkpoint: replay.checkpoint,
        session,
        now: (host.deps.wallClock ?? Date.now)(),
        purpose,
        model,
        context,
        options: prior
          ? {
              ...options,
              onPayload: (payload, actual) => prior?.(payload, actual),
            }
          : options,
      });
      if (prior) {
        const release = () => {
          prior = undefined;
        };
        void response.result().then(release, release);
      }
      return response;
    };
  const settingsConfig =
    host.deps.config ??
    rt.createConfig({
      env: { ...process.env, CHAT_DATA_DIR: host.deps.dataDir },
    });
  const compact = point("model.compact", async () => undefined, {
    layers: () => plugins.hostLayers.get("model.compact")!,
    once: true,
    schema: T.Union([
      T.Undefined(),
      T.Object(
        {
          type: T.Literal("compaction"),
          id: T.String({ minLength: 1, maxLength: 1024 }),
          encrypted_content: T.String({
            minLength: 1,
            maxLength: 16 * 1024 * 1024,
          }),
        },
        { additionalProperties: false },
      ),
    ]),
  });
  const contextExtension = rt.createContext({
    models: target.models,
    summary: (id) => stream(target.models, "summary", owner(target, id)),
    idleCompactionCacheMiss: (id) =>
      host.deps.log("durable_idle_compaction_cache_miss", {
        cid: owner(target, id),
        cache_read_tokens: 0,
      }),
    maximumContextWindow: () => host.deps.maximumContextWindow?.() ?? Infinity,
    currentModel: () =>
      modelRef(
        host.deps.settings(
          host.deps.load(cid, ["side_of", "level", "model", "effort"]) ?? conv,
        )[0],
      ),
    conversation: (id) => {
      const found = target.followed.get(String(id));
      return host.closing || host.deleting(cid) || found === undefined
        ? null
        : { harness: target.harness!, conversation: found };
    },
    report: (event, error) => report(event)(error),
    transcript: () => transcript(host, cid),
    providerCompaction: (messages, agent, api, ctx, onUsage) =>
      rt.requestProviderCompaction(
        compact,
        target.models,
        stream(target.models, "compaction", owner(target, api.conversationId)),
        rt.systemBeforeUser(messages),
        agent,
        api,
        ctx,
        transcript(host, cid),
        onUsage,
      ),
  });
  // Hooks never get the agent's env overrides, so it can't change what they load.
  // They run on the environment of the work they see (by default the agent's
  // current environment), global ones too.
  const hookScope: HookScope = async (label = host.currentEnvironment(cid)) => {
    const remote = await remotePlace(label);
    return remote
      ? {
          cwd: remote.cwd,
          env: remoteEnvironment(label, remote.state),
          environment: {
            connection: remote.connection,
            install: remote.install,
          },
        }
      : {
          cwd: (await scope()).cwd,
          env: { ...baseEnv, RECURSE_AGENT_ID: cid },
        };
  };
  const events = pluginEvents(
    values,
    hookScope,
    async (id) =>
      target.followed.get(String(id)) ??
      (await target.harness!.conversation(id, context)) ??
      target.conversation!,
    rt.HookEnvironmentDoc,
    () => plugins.calls.environmentSources(cid),
  );
  registry.install(events.compact);
  for (const extension of contextExtension.extensions)
    registry.install(extension);
  const shellState = host.shellState(cid);
  // The codemode tool background scripts run, with the call's wrapper.
  let script: ReturnType<typeof codemodeTool> | undefined;
  const shells = rt.createShells({
    ...shellState,
    baseEnv,
    connection: () => environment,
    environmentFor: (api, label, ctx) => shellEnvironment(api, label, ctx),
    script: () => (script ??= codemodeTool(rt, target, sandbox, work)),
    scope: async () => ({
      key: cid,
      ...(await scope()),
      // scope() above already logged agent_token_failed.
      hidden: await agentToken().catch(() => undefined),
      config: {
        logDir: join(baseEnv.TMPDIR || tmpdir(), "pi-bg-shell"),
        ...host.deps.shellConfig,
      },
    }),
    limits: async ({ cwd, env }, _api, ctx) =>
      rt.sandboxOn(settingsConfig)
        ? rt.limitCommand(rt.sandboxCommand, {
            allowed: mayDo().set,
            dataDir: settingsConfig.paths.DATA_DIR,
            scratch: baseEnv.RECURSE_AGENT_TMPDIR!,
            worktrees: settingsConfig.paths.WORKTREES,
            folders: await folderLimits.writable(),
            cwd,
            env,
            canAsk: folderLimits.canAsk(),
            signal: ctx.abortSignal,
          })
        : undefined,
    report: report("durable_shell_report"),
    longWait: (waiting) => host.reportHolds.longWait(cid, waiting),
  });
  registry.install(shells.extension);
  registry.install(
    rt.managedTools(
      (cwd, signal) =>
        host.deps.claimWorkdir?.(cid, cwd, signal) ?? Promise.resolve(),
      (change) => host.changeEnvironment(cid, change),
      async (cwd) => host.deps.cwdChanged?.(cid, cwd),
    ),
  );
  const folderLimits = rt.createFolderLimits({
    ownFolders: () =>
      agentFolders(
        settingsConfig.paths,
        host.deps.load(cid, ["id", "workdir"]) ?? { id: cid },
      ),
    allowed: () => mayDo().set,
    allowAlways: async (added, tree) =>
      host.deps.allowAlways!(cid, added, tree),
    allowOnce: (added) => host.deps.allowOnce?.(cid, added),
    entryFor: (tool) =>
      toolEntry(everything(), host.deps.config?.pluginSwitches() ?? {}, tool),
    pluginTitle: (name) => host.ownPlugins?.titleOf(name) ?? name,
    inTree: () => host.deps.inTree?.(cid) ?? false,
    scope,
    conversation: () => target.conversation!,
    documents: () => target.harness!,
    storage: () => target.storage!,
    // Unknown switch: keep folder limits, but allow file repairs in permitted folders.
    enabled: () => {
      const { sandbox } = settingsConfig.pluginSwitches();
      return (
        settingsConfig.loadingPlugins ||
        (sandbox !== undefined && sandbox !== false)
      );
    },
    canAsk: () =>
      registry
        .snapshot()
        .tools()
        .some(({ tool }) => tool.name === "extend_permissions"),
    environment: () => host.currentEnvironment(cid),
  });
  await yieldToFocus();
  const closePlugins = await plugins.openAgent(
    Object.assign(values, {
      cwd,
      dataDir: join(path, ".."),
      scope: async () => {
        if (!target.conversation) throw new Error("Agent is still opening");
        const remote = await remotePlace();
        const { cwd, env } = remote ?? (await scope());
        return {
          cwd,
          env,
          connection: remote?.connection ?? environment,
          inheritEnv: !!remote,
        };
      },
      streamMask: async (emit: (text: string) => void) =>
        // A failed mint was logged by scope().
        maskedStream(await agentToken().catch(() => undefined), emit),
      // Side chats have no tool to wait for a shell or stop one.
      background: ((job, api, context) =>
        owner(target, api.conversationId) === cid
          ? shells.background(job, api, context)
          : job.run(context)) satisfies typeof shells.background,
    }),
  );
  phase("search");
  const environment = rt.localEnvironment((text) =>
    host.deps.log("durable_environment_log", { cid, text }),
  );
  const { places } = host;
  // Remote environments this Harness attached to, detached when it closes.
  const attached = new Map<string, Place>();
  /** What commands on a remote environment add to its own environment. */
  const remoteEnvironment = (
    label: string,
    welcome: ReturnType<Place["state"]>,
    overrides?: Record<string, string>,
  ) => {
    const dir = welcome?.agents ? join(welcome.agents, cid) : null;
    const scratch = dir ? join(dir, "tmp") : null;
    return {
      ...rt.unprotectedOverrides(overrides ?? {}),
      RECURSE_AGENT_ID: cid,
      // Only home holds the data folder; elsewhere a command that uses it fails.
      CHAT_DATA_DIR:
        label === host.defaultEnvironment && welcome?.data
          ? welcome.data
          : DATA_IS_ON_HOME,
      RECURSE_HOME_ENVIRONMENT: host.defaultEnvironment,
      // Invariant: worktrees live in that environment's own data folder, set
      // after the overrides so `env set` can't redirect it.
      ...(welcome?.data ? { WORKTREE_ROOT: welcome.data } : {}),
      ...(welcome?.install ? { RECURSE_SRC: welcome.install.root } : {}),
      // Where Recurse tools there find .recurse/server.json (never the token).
      ...(dir ? { RECURSE_ENVIRONMENT_AGENT_DIR: dir } : {}),
      ...(scratch
        ? {
            RECURSE_AGENT_TMPDIR: scratch,
            TMPDIR: scratch,
            TMP: scratch,
            TEMP: scratch,
          }
        : {}),
    };
  };

  /** An environment whose every use fails with `error`. */
  const refusingEnv = (error: unknown) =>
    new Proxy({} as ExecutionEnv, {
      get: (_, key) =>
        key === "cwd"
          ? "/"
          : key === "then"
            ? undefined
            : () => {
                throw error;
              },
    });
  const remoteFiles = async (
    label: string,
    id: Conversation["id"],
    read: Pick<DocumentReader, "snapshot">,
    ctx: Context,
  ) => {
    const overrides = (await read.snapshot(rt.EnvironmentDoc, id, ctx))
      ?.overrides;
    const directory = (await read.snapshot(rt.EnvironmentsDoc, id, ctx))?.cwds[
      label
    ];
    // scope() already logged agent_token_failed.
    const token = await agentToken().catch(() => undefined);
    const place = await places.usable(label, ctx.abortSignal);
    const pairing = places.pairing(place);
    const state = place.state();
    const env = remoteEnvironment(label, state, overrides);
    attached.set(`${label}:${pairing}`, place);
    const files = await rt.remoteFiles(
      place.connection(cid, token),
      label,
      directory,
      env,
    );
    return { files, env, state, pairing };
  };

  /** An environment on `label` in the conversation's directory there. */
  const environmentEnv = async (
    label: string,
    id: Conversation["id"],
    read: Pick<DocumentReader, "snapshot">,
    ctx: Context,
    localCwd?: string,
  ): Promise<ExecutionEnv> => {
    if (label !== LOCAL_ENVIRONMENT)
      return (await remoteFiles(label, id, read, ctx)).files;
    const overrides = (await read.snapshot(rt.EnvironmentDoc, id, ctx))
      ?.overrides;
    const at =
      localCwd ??
      (
        await (target.followed.get(String(id)) ?? target.conversation!).agent(
          ctx,
        )
      ).cwd ??
      cwd;
    return rt.localFiles(environment, at, {
      ...rt.scopedEnvironment(baseEnv, overrides),
      RECURSE_WORKDIR: at,
    });
  };
  /** Where a bash call runs when that is a remote environment (shells' seam). */
  const shellEnvironment = async (
    api: { conversationId: Conversation["id"] } & DocumentReader,
    label: string | undefined,
    ctx: Context,
  ) => {
    const where = shellLabel(host, target, api.conversationId, label);
    if (where === LOCAL_ENVIRONMENT) return undefined;
    const { files, env, pairing } = await remoteFiles(
      where,
      api.conversationId,
      api,
      ctx,
    );
    return {
      cwd: files.cwd,
      environment: { label: where, pairing, connection: files.connection, env },
    };
  };
  /** Remote environment `label` (default: the agent's current one), where its
   * hooks and MCP servers run, with its cwd there; undefined when local. */
  const remotePlace = async (label = host.currentEnvironment(cid)) => {
    if (label === LOCAL_ENVIRONMENT) return undefined;
    const conversation = target.conversation!;
    const { files, env, state } = await remoteFiles(
      label,
      conversation.id,
      target.harness!,
      context,
    );
    if (!state.install)
      throw new Error(`environment ${label} is not connected`);
    return {
      connection: files.connection,
      cwd: files.cwd,
      env,
      install: state.install,
      state,
    };
  };
  const environmentTools = rt.environmentTools({
    labels: () => places.labels(host.currentEnvironment(cid)),
    current: (id) => host.currentEnvironment(owner(target, id)),
    env: (label, id, ctx) => environmentEnv(label, id, target.harness!, ctx),
    credential: async (path) => {
      const real = async (at: string) => realpath(at).catch(() => at);
      const [dir, target] = await Promise.all([
        real(host.deps.piAgentDir),
        real(path),
      ]);
      const child = relative(dir, target);
      return child === "" || (!child.startsWith("..") && !isAbsolute(child));
    },
    select: async (id, label) => {
      host.deps.environmentChanged?.(owner(target, id), label);
      placeEnvironmentTools();
    },
  });
  // Invariant: With one environment, no tool changes, so the prompt is unchanged;
  // an agent still on a removed environment keeps them to chdir to local.
  const placeEnvironmentTools = () => {
    if (multiEnvironment()) registry.install(environmentTools);
    else registry.uninstall(environmentTools);
  };
  placeEnvironmentTools();
  const unwatchEnvironments = places.onChange(placeEnvironmentTools);
  const workers = new Set<Promise<void>>();
  let finishWorkerStart: (() => void) | undefined;
  const sandbox = new rt.CodemodeSandbox({
    memoryLimitBytes: 256 * 1024 * 1024,
    acquireWorker: () => {
      // Invariant: Pi brackets Worker setup synchronously after loading Wasm.
      const finish = startSlowSpan("codemode_worker_create", cid);
      finishWorkerStart = finish;
      return finish;
    },
    onWorkerStarted: (exited) => {
      finishWorkerStart?.();
      finishWorkerStart = undefined;
      workers.add(exited);
      void exited.then(() => workers.delete(exited));
    },
  });
  const warmer = rt.createCacheDeadline({
    send: (model, context, options) =>
      target.requestModels!.streamSimple(model, context, options).result(),
    failed: (signal, error) =>
      plugins.hostLayers
        .get("model.request")!
        .find(({ build }) => build.signal === signal)
        ?.build.fail("Cache refresh", error),
    compactIdle: () => settingsConfig.compactIdleConversations(),
    minimumTokens: () => settingsConfig.idleCompactionMinimumTokens(),
    compact: async (id, allowed) => {
      const conversation = [...target.followed.values()].find(
        (conversation) => owner(target, conversation.id) === id,
      );
      if (conversation && target.harness && allowed())
        await contextExtension.compact(
          target.harness,
          conversation,
          context,
          allowed,
        );
    },
    busy: (id, includeBackground) => host.cacheWarmBusy(id, includeBackground),
    current: (id, model) => {
      const record = host.deps.load(id);
      if (host.closing || host.deleting(id) || !record) return false;
      const ref = modelRef(host.deps.settings(record)[0]);
      return ref.provider === model.provider && ref.modelId === model.id;
    },
    owner: (id) => owner(target, id),
    conversationId: (cid) => {
      for (const conversation of target.followed.values())
        if (owner(target, conversation.id) === cid) return conversation.id;
      return undefined;
    },
    conversation: async (id) =>
      target.followed.get(String(id)) ??
      (await target.harness!.conversation(id, context))!,
    clock: host.deps.warmingClock,
    changed: (id) => host.viewChanged(id),
    report: report("durable_cache_warm_failed"),
    ...(modelTracing && {
      modelStep: (model, action, id, observation) =>
        modelStep(model, action, host.traceInstance(id), observation),
    }),
  });
  host.cacheWarmers.add(warmer);
  registry.install(warmer.extension);
  const createCaptures = (review: boolean) =>
    new rt.RequestCaptures(
      (sessionId) => target.sessions.get(sessionId) ?? cid,
      {
        // Invariant: A side conversation has no durable directory of its own;
        // its capture file lives in its parent's, which a clear retires.
        path: (id) =>
          join(
            path,
            "..",
            `${review ? "last-review-request" : "last-request"}${id === cid ? "" : `-${id}`}.json`,
          ),
        idleMs: host.deps.captureIdleMs ?? CONTEXT_RETENTION_MS,
        failed: (id, error) =>
          review
            ? reviewCaptureFailed(host, id)
            : host.deps.log(
                "durable_capture_write_failed",
                { cid: id, error: String(error) },
                WARNING,
              ),
      },
      review
        ? undefined
        : (id, capture, model, requestContext, requestOptions) =>
            warmer.capture(
              id,
              capture,
              model,
              requestContext,
              requestOptions,
              requestOptions && refreshes.get(requestOptions),
            ),
      host.captureWorker,
    );
  return {
    registry,
    context: contextExtension,
    shells,
    folderLimits: folderLimits.extension,
    onDemand: rt.onDemandTools(),
    permissionAnswer: folderLimits.answered,
    refreshOnce: () => folderLimits.refreshOnce(context),
    shellState,
    scripts: work,
    sandbox,
    captures: createCaptures(false),
    reviewCaptures: createCaptures(true),
    warmer,
    environment: environment,
    files: async (label, id) => ({
      env: await environmentEnv(label, id, target.harness!, context),
      collection: host.collection(owner(target, id), baseEnv),
    }),
    // Every call resolves this default; on an unusable current environment it
    // refuses each use, so calls naming environment: local still work.
    env: (envTarget, ctx) =>
      environmentEnv(
        host.currentEnvironment(owner(target, envTarget.conversationId)),
        envTarget.conversationId,
        envTarget.read,
        ctx,
        envTarget.cwd ?? cwd,
      ).catch((error: unknown) => refusingEnv(error)),
    turn: (models) => stream(models, "turn"),
    review: (models, agent) => (model, context, options) => {
      // Only observations cross back from the wrapper chain. It never owns the send or the reply.
      const copy = rt.createAssistantMessageEventStream();
      const hooks: NonNullable<typeof options> = {};
      try {
        point(
          "model.request",
          ({ options: watched }) => {
            hooks.onResponse = watch(watched?.onResponse);
            hooks.onProviderStreamEvent = watch(watched?.onProviderStreamEvent);
            return copy;
          },
          streamResult,
        )({
          purpose: "review",
          agent,
          session,
          now: (host.deps.wallClock ?? Date.now)(),
          ...structuredClone({
            model,
            context,
            options: { ...options, signal: undefined, onPayload: undefined },
          }),
        });
      } catch {
        // A broken observer must not make review unavailable.
      }
      const result = models.completeSimple(model, context, {
        ...options,
        ...hooks,
      });
      void result
        .then((reply) => copy.end(structuredClone(reply)))
        .catch(() => {}); // The reviewer handles the original request failure.
      return result;
    },
    fallbackSummary: (messages, session) => {
      const id = target.sessions.get(session ?? "") ?? cid;
      const conversation =
        [...target.followed.values()].find((c) => owner(target, c.id) === id) ??
        target.conversation!;
      return rt.readableCompactionMessages(
        target.harness!,
        conversation.id,
        messages,
        context,
        {
          transcript: transcript(host, cid),
        },
      );
    },
    scope,
    hookScope,
    events: events.main,
    agentToken,
    release: async (shellStop) => {
      warmer.close();
      host.cacheWarmers.delete(warmer);
      try {
        await (shellStop ?? shells.shutdown());
        await closePlugins();
        await sandbox.close();
        await Promise.all(workers);
      } finally {
        unwatchEnvironments();
        for (const place of attached.values()) places.release(place, cid);
        // Last: shells stopped with TERM first; its daemon KILLs the rest.
        environment.close();
      }
    },
  };
}

/** Install the hooks around requests and tool calls: search, safety review,
 * codemode, RTK, prompt sections, request transforms, Codex compaction items,
 * reply times, refusals and, unselected except by side forks, the side
 * extension. */
export function installHooks(
  host: DurableHost,
  rt: Runtime,
  target: Opening,
  tools: Tools,
) {
  const { cid, conv, cwd, env: baseEnv } = target;
  const { registry, sandbox, scope, hookScope, agentToken } = tools;
  const trusted = Object.freeze({
    modelPolicy: baseEnv.RECURSE_MODEL_POLICY,
    workspaceRoot: baseEnv.RECURSE_WORKSPACE_ROOT,
    worktreesRoot: baseEnv.RECURSE_WORKTREES_ROOT,
    tempRoot: baseEnv.RECURSE_AGENT_TMPDIR,
    home: baseEnv.HOME,
    dataDir: host.deps.dataDir,
    statsRoot: baseEnv.RECURSE_SAFETY_DIR,
  });
  const reviewModels = rt.trustedModelCatalog(target.models);
  const review = rt.createDurableSafety({
    reviewDisabled: () => host.reviewDisabled,
    wrapReview: (base) => host.ownPlugins?.access.review(base) ?? base,
    mcpServer: (name) => {
      const match = registry
        .snapshot()
        .tools()
        .find(({ tool }) => tool.name === name);
      return match ? mcpServer(match.extension, match.tool) : undefined;
    },
    complete: tools.review,
    reviewModels: (id) =>
      rt.captureRequests(reviewModels, tools.reviewCaptures, id, (failedId) =>
        reviewCaptureFailed(host, failedId),
      ),
    configDir: host.deps.piAgentDir,
    log: (event, fields) => host.deps.log(event, fields, WARNING),
    trusted: () => trusted,
    ...(host.deps.config
      ? {
          modelPolicy: (acting: { provider: string; id: string }) =>
            host.deps.config!.safetyReview.trustedModelPolicy(acting),
        }
      : {}),
    shells: () => host.shells(cid, Date.now(), false).items,
    reviewOffAllowed: (id, rev) => host.safetyOffAllowed(id, rev),
    agent: async (api?: { conversationId: Conversation["id"] }) => {
      const id = owner(target, api?.conversationId);
      const title = (host.deps.load(id, ["title"]) ?? conv).title;
      return {
        id,
        title: typeof title === "string" ? title : undefined,
        ...(await scope()),
        ...(host.currentEnvironment(id) === LOCAL_ENVIRONMENT
          ? {}
          : { environment: host.currentEnvironment(id) }),
        conversation:
          target.followed.get(String(api?.conversationId)) ??
          target.conversation!,
        stopRun: () => void host.stop(id),
        stopScripts: () => tools.shells.holdScripts(),
      };
    },
  });
  const codemode = {
    extensions: [
      rt.createCodemodeExtension({
        sandbox,
        models: false,
      }),
      rt.defineExtension({
        name: "recurse-codemode",
        wraps: [
          rt.wrapSection("codemode", (inner) => ({
            ...inner,
            render: (input) => {
              // tools_on_demand and mcp_servers name the deferred ones.
              const scripts = input.agent.callable.filter(
                (tool) =>
                  !tool.deferred &&
                  !input.agent.tools.some(
                    (native) => native.name === tool.name,
                  ),
              );
              return scripts.length
                ? `Other tools scripts can call: ${scripts.map((tool) => tool.name).join(", ")}. Use api(name) for arguments.`
                : undefined;
            },
          })),
          rt.wrapTool(
            rt.createCodemodeTool({ sandbox, models: false }),
            (inner) => ({
              ...inner,
              description: CODEMODE_DESCRIPTION,
              // A recurse.script task runs the script (shells/scripts.ts).
              execute: (args, api, ctx) =>
                tools.shells.codemode(String(args.code), api, ctx),
            }),
          ),
        ],
        hooks: [
          rt.hook(rt.ToolTask, {
            beforeTool: async (call, _api, ctx) => {
              if (call.name === "codemode" && !call.parent)
                await awaitWithContext(
                  tools.scripts.prepare(String(call.arguments.code ?? "")),
                  ctx,
                );
              return undefined;
            },
          }),
        ],
      }),
    ],
  };
  /** Prompt state; resources load from the local cwd, and with more than one
   * environment the runtime context names the current environment and its cwd. */
  const promptSnapshot = (input: {
    conversationId: Conversation["id"];
    env?: { cwd: string };
    agent: { cwd?: string };
  }) => {
    const id = owner(target, input.conversationId);
    const record = host.deps.load(id) ?? conv;
    const current = host.currentEnvironment(id);
    const labels = host.places.labels(current);
    if (labels.length < 2)
      return host.deps.promptSnapshot(
        record,
        input.env?.cwd ?? input.agent.cwd ?? cwd,
      );
    const local = input.agent.cwd ?? cwd;
    return host.deps.promptSnapshot(record, local, {
      current,
      labels,
      home: host.defaultEnvironment,
      ...(current !== LOCAL_ENVIRONMENT && input.env
        ? { cwd: input.env.cwd }
        : {}),
    });
  };
  const prompt = rt.createPromptExtension(
    async (input) => ({
      ...(await promptSnapshot(input)),
    }),
    cid,
  );
  const byId = async (id: Conversation["id"]) =>
    target.followed.get(String(id)) ??
    (await target.harness!.conversation(id, context)) ??
    target.conversation!;
  registry.install(rt.refusalsExtension(byId));
  for (const extra of [
    { extensions: [prompt, rt.createBasicSearch()] },
    {
      extensions: [
        tools.events,
        // After hooks, which can change a path; before review, which only
        // expands it.
        tools.folderLimits,
        { name: "recurse-system-order", hooks: [rt.systemBeforeUserHook] },
        review,
      ],
    },
    codemode,
  ])
    for (const extension of extra.extensions) registry.install(extension);
  registry.install(
    rt.serverCheckpoints({
      transcript: () => transcript(host, cid),
      conversation: byId,
      report: (event, error) => failureLog(host, cid)(event)(error),
    }),
  );
  registry.install(tools.onDemand);
  registry.install(rt.replyTimesExtension(byId));
  const side = rt.sideExtension(
    async (id, message) => {
      const sent = await host.deps.returnToMain?.(owner(target, id), message);
      if (!sent)
        throw new Error("the main conversation did not accept the message");
      return sent;
    },
    (id) => owner(target, id) !== cid,
  );
  registry.install(side);
  // Installed last so every earlier afterTool hook's output is masked too.
  registry.install(
    rt.defineExtension({
      name: "recurse-agent-token-mask",
      hooks: [
        rt.hook(rt.ToolTask, {
          afterTool: async (_call, result) => {
            const token = await agentToken().catch(() => null);
            return token === null ? undefined : maskAgentToken(result, token);
          },
        }),
      ],
    }),
  );
  const runHooks = {
    settled: (end: RunEnd) => {
      void tools
        .refreshOnce()
        .catch(failureLog(host, cid)("allowed_once_read_failed"));
      void host.hooks.settled(cid, hookScope, end);
    },
  };
  return { side, models: tools.context.models, runHooks };
}
