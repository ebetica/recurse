// Harness extension order is hook order: guard, tools, hooks, side fork.
// Safety review is always installed; operator hooks run just before it, so it
// reviews the call as they changed it. RTK rewrites only after approval.
// Prompts snapshot per request; wrappers shorten help, not Pi tool behavior.
import type { RunEnd } from "../follow.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BACKGROUND_CONTEXT as context,
  awaitWithContext,
} from "@earendil-works/chord/context";
import type { Conversation, Registry } from "@earendil-works/pi-durable";
import type { DurableHost } from "./host.ts";
import type { RequestCaptures } from "../request_capture.ts";
import { BUILD_DIR } from "../../../build_dir.ts";
import { MCP_FILE_NAME } from "../../../mcp_config.ts";
import {
  hooksCompactionExtension,
  hooksExtension,
} from "../../../extensions/extra/hooks";
import { WARNING } from "../../../observability/runtime_logging";
import { startSlowSpan } from "../../../observability/slow-span";
import { modelRef } from "../model_selection";
import { modelStep, modelTracing } from "../../../utils";
import type { Opening } from "./open.ts";
import type { Runtime } from "./load.ts";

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
  "Scripts running over 10s continue in the background like bash. store(key,value)/load(key) persist JSON across calls. Native tools use the same arguments. Discover others with ALL_TOOLS, searchTools(query,{limit?,namespace?}), describeTool(name), describeNamespace(name).";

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
) {
  const inner = rt.createCodemodeTool({ sandbox, models: false });
  return {
    ...inner,
    // Invariant: Pi caches the agent across beforeTool/execute. Resolve
    // hook-installed tools afresh (codemode.js:215).
    execute: (
      args: { code?: unknown },
      api: Parameters<typeof inner.execute>[1],
      ctx: Parameters<typeof inner.execute>[2],
    ) =>
      inner.execute(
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
      ),
  };
}

/** Pi context retention; idle Harnesses and captures are evicted after it. */
export const CONTEXT_RETENTION_MS = 600_000;

export interface Tools {
  registry: Registry;
  context: ReturnType<Runtime["createContext"]>;
  shells: ReturnType<Runtime["createShells"]>;
  shellState: ReturnType<DurableHost["shellState"]>;
  search: Awaited<ReturnType<Runtime["createFff"]>>;
  mcp: InstanceType<Runtime["McpServers"]>;
  sandbox: InstanceType<Runtime["CodemodeSandbox"]>;
  captures: RequestCaptures;
  reviewCaptures: RequestCaptures;
  warmer: ReturnType<Runtime["createCacheWarm"]>;
  /** Model-bound copies of messages: the clock, then Codex replay cleanup. */
  transforms: ReturnType<Runtime["createModelClock"]>;
  /** The cwd and tool environment of the conversation's next tool call. */
  scope(): Promise<{
    cwd: string;
    env: Record<string, string>;
    /** Names the conversation's env tool overrides in `env`. */
    overrides: string[];
    /** What hooks set for bash commands (hooks/environment.ts). */
    hookEnvironment?: { text: string; names: string[]; shown: string[] };
  }>;
  /** The same cwd, with the environment hook files run in. */
  hookScope(): Promise<{ cwd: string; env: Record<string, string> }>;
  /** Close the shells, search, codemode workers and MCP servers. */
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

/** The conversation that owns Durable conversation `id`: a side's or main. */
const owner = (target: Opening, id: Conversation["id"] | undefined) =>
  (id === undefined ? undefined : target.owners.get(String(id))) ?? target.cid;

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
  const scope = async () => {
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
    const hookVars = (
      await target.harness!.snapshot(
        rt.HookEnvironmentDoc,
        conversation.id,
        context,
      )
    )?.vars;
    // Bash only: hook processes, codemode and MCP never get these.
    const hookEnvironment =
      hookVars && Object.keys(hookVars).length
        ? rt.hookEnvironmentText(
            hookVars,
            new Set((await host.hooks.files(cid)).map((file) => file.path)),
            names,
          )
        : undefined;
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
  const registry = rt.createRegistry();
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
  const transforms = rt.createModelClock({
    after: [rt.codexReplay],
    now: host.deps.wallClock,
  });
  const settingsConfig =
    host.deps.config ??
    rt.createConfig({
      env: { ...process.env, CHAT_DATA_DIR: host.deps.dataDir },
    });
  const contextExtension = rt.createContext({
    models: target.models,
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
    providerCompaction: (messages, agent, api, ctx) =>
      rt.requestCodexCompaction(
        target.models,
        // Invariant: keep request order without changing clock state.
        (m) =>
          transforms.transform(rt.systemBeforeUser(m), "openai-codex", true),
        messages,
        agent,
        api,
        ctx,
        target.followed.get(String(api.conversationId)) ?? target.conversation!,
      ),
  });
  // Hooks never get the agent's env overrides, so it can't change what they load.
  const hookScope = async () => ({
    cwd: (await scope()).cwd,
    env: { ...baseEnv, RECURSE_AGENT_ID: cid },
  });
  registry.install(hooksCompactionExtension(rt, host.hooks, cid, hookScope));
  for (const extension of contextExtension.extensions)
    registry.install(extension);
  const shellState = host.shellState(cid);
  // The codemode tool background scripts run, with the call's wrapper.
  let script: ReturnType<typeof codemodeTool> | undefined;
  const shells = rt.createShells({
    ...shellState,
    script: () => (script ??= codemodeTool(rt, target, sandbox)),
    scope: async () => ({
      key: cid,
      ...(await scope()),
      config: {
        logDir: join(baseEnv.TMPDIR || tmpdir(), "pi-bg-shell"),
        ...host.deps.shellConfig,
      },
    }),
    report: report("durable_shell_report"),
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
  registry.install(rt.createPublish(host.collection(cid, baseEnv), cid));
  const { removeArtifact } = host.deps;
  registry.install(
    rt.createArtifact(
      {
        artifactsDir:
          host.deps.config?.paths.ARTIFACTS_DIR ??
          join(host.deps.dataDir, "artifact_repos"),
        trashDir: host.deps.trashDir,
      },
      cid,
      removeArtifact && ((id, signal) => removeArtifact(id, cid, signal)),
    ),
  );
  const remotes = host.remoteSettings;
  registry.install(
    rt.createSettings(
      host.deps.config ??
        rt.createConfig({
          env: { ...process.env, CHAT_DATA_DIR: host.deps.dataDir },
        }),
      (id) => host.deps.load(id, ["id", "parent", "side_of"]),
      host.deps.sidebarScript && { script: host.deps.sidebarScript, by: cid },
      remotes && {
        request: (label, url) => remotes.request(label, url, cid),
        list: () =>
          remotes.listForAgents((id) => {
            const row = host.deps.load(id, ["id", "title"]);
            return row ? String(row.title ?? id) : undefined;
          }),
      },
    ),
  );
  await yieldToFocus();
  const search = await rt.createFff({
    worker: host.searchService(rt.FffWorker),
    cwd,
    owner: cid,
    flags: {
      "fff-frecency-db": join(path, "..", "search-frecency"),
      "fff-history-db": join(path, "..", "search-history"),
    },
  });
  phase("search");
  const mcp = new rt.McpServers({
    configPath: join(host.deps.piAgentDir, MCP_FILE_NAME),
    scope,
    own: (proc) => host.deps.ownProcess(proc, cid),
    release: (proc) => host.deps.releaseProcess(proc),
    report: report("durable_mcp_report"),
    status: (server, state, reason) =>
      host.deps.log("durable_mcp_status", { cid, server, state, reason }),
    providerToken: (provider) => host.providerToken(provider),
  });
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
  const warmer = rt.createCacheWarm({
    models: () => target.requestModels!,
    enabled: () => settingsConfig.keepPromptCacheWarm(),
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
            warmer.capture(id, capture, model, requestContext, requestOptions),
      host.captureWorker,
    );
  return {
    registry,
    context: contextExtension,
    shells,
    shellState,
    search,
    mcp,
    sandbox,
    captures: createCaptures(false),
    reviewCaptures: createCaptures(true),
    warmer,
    transforms,
    scope,
    hookScope,
    release: async (shellStop) => {
      warmer.close();
      host.cacheWarmers.delete(warmer);
      await (shellStop ?? shells.shutdown());
      await search.close();
      await sandbox.close();
      await Promise.all(workers);
      if (!(await mcp.close()))
        throw new Error("MCP server process groups survived");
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
  const { registry, mcp, sandbox, scope, hookScope } = tools;
  const trusted = Object.freeze({
    modelPolicy: baseEnv.RECURSE_MODEL_POLICY,
    workspaceRoot: baseEnv.RECURSE_WORKSPACE_ROOT,
    worktreesRoot: baseEnv.RECURSE_WORKTREES_ROOT,
    tempRoot: baseEnv.RECURSE_AGENT_TMPDIR,
    home: baseEnv.HOME,
    dataDir: host.deps.dataDir,
    statsRoot: baseEnv.RECURSE_SAFETY_DIR,
  });
  const mcpServers = new Map<string, string>();
  const catalog = rt.trustedModelCatalog(target.models);
  const { models: reviewModels } = rt.createCodex({
    models:
      host.deps.usageLimits && catalog !== target.models
        ? rt.observeUsageLimits(catalog, host.deps.usageLimits)
        : catalog,
    reviewer: true,
  });
  const review = rt.createDurableSafety({
    mcpServer: (name) => mcpServers.get(name),
    models: target.models,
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
    shells: () => host.shells(cid).items,
    reviewOffAllowed: (id, rev) => host.safetyOffAllowed(id, rev),
    agent: async (api?: { conversationId: Conversation["id"] }) => {
      const id = owner(target, api?.conversationId);
      const title = (host.deps.load(id, ["title"]) ?? conv).title;
      return {
        id,
        title: typeof title === "string" ? title : undefined,
        ...(await scope()),
        conversation:
          target.followed.get(String(api?.conversationId)) ??
          target.conversation!,
        stopRun: () => void host.stop(id),
        stopScripts: () => tools.shells.holdScripts(),
      };
    },
  });
  // One extension per MCP server: Pi groups code-mode namespaces by the
  // extension that brings the tools.
  let mcpExtensions: string[] = [];
  const readyMcp = async (code?: string) => {
    const tools = await mcp.tools(code);
    mcpServers.clear();
    for (const tool of tools) mcpServers.set(tool.name, tool.server);
    const servers = Map.groupBy(tools, (tool) => tool.server);
    const names = [...servers.keys()].map((server) => `recurse-mcp:${server}`);
    for (const name of mcpExtensions)
      if (!names.includes(name))
        registry.uninstall(rt.defineExtension({ name }));
    for (const [server, group] of servers)
      registry.install(
        rt.defineExtension({
          name: `recurse-mcp:${server}`,
          tools: group,
          ...(group[0]!.namespace && {
            namespace: {
              ...group[0]!.namespace,
              description:
                group[0]!.namespace.description ?? `MCP server ${server}`,
            },
          }),
        }),
      );
    mcpExtensions = names;
  };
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
              // Invariant: name model-callable deferred tools (Pi's
              // agent.deferred); mcp_servers names on-demand MCP servers.
              const scripts = input.agent.callable.filter(
                (tool) =>
                  (!tool.deferred || input.agent.deferred.includes(tool)) &&
                  !input.agent.tools.some(
                    (native) => native.name === tool.name,
                  ),
              );
              return scripts.length
                ? `Other tools scripts can call: ${scripts.map((tool) => tool.name).join(", ")}. Use describeTool for arguments.`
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
                  readyMcp(String(call.arguments.code ?? "")),
                  ctx,
                );
              return undefined;
            },
            afterTool: async (call, result) => {
              if (call.name !== "codemode" || call.parent) return;
              const unavailable = await mcp.unavailable();
              if (unavailable)
                return {
                  ...result,
                  output: [
                    ...(result.output ?? []),
                    { type: "text", text: `\n${unavailable}` },
                  ],
                };
              return undefined;
            },
          }),
        ],
      }),
    ],
  };
  const codex = rt.createCodex({ models: tools.context.models });
  const { transforms } = tools;
  let hooksSection: Promise<string> | undefined;
  const prompt = rt.createPromptExtension(
    async (input) => ({
      ...(await host.deps.promptSnapshot(
        host.deps.load(owner(target, input.conversationId)) ?? conv,
        input.env?.cwd ?? input.agent.cwd ?? cwd,
      )),
      // Once per session, so the list doesn't change the prompt mid-session.
      recurse_hooks: await (hooksSection ??= host.hooks.section(cid)),
      mcp_servers: await mcp.section(),
    }),
    cid,
  );
  const byId = async (id: Conversation["id"]) =>
    target.followed.get(String(id)) ??
    (await target.harness!.conversation(id, context)) ??
    target.conversation!;
  registry.install(rt.refusalsExtension(byId));
  for (const extra of [
    tools.search,
    {
      extensions: [
        hooksExtension(rt, host.hooks, cid, hookScope, byId),
        prompt,
        review,
      ],
    },
    codemode,
    rt.createRtk({ scope, buildDir: BUILD_DIR, baseEnv }),
    transforms,
  ])
    for (const extension of extra.extensions) registry.install(extension);
  registry.install(
    rt.createCodexCheckpoints({
      models: target.models,
      conversation: (_ctx, id) => byId(id),
      report: (event, error) => failureLog(host, cid)(event)(error),
    }),
  );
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
  const runHooks = {
    settled: (end: RunEnd) => void host.hooks.settled(cid, hookScope, end),
  };
  return { side, transforms, models: codex.models, readyMcp, runHooks };
}
