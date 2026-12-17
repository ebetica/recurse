// Thin operator Settings/provider-auth routes; agent markers never qualify.
// Auth bumps revision/refreshes snapshot, then rewrites catalog best-effort.
// Provider credentials and instance storage retain separate ownership.
// Home sync uses only settings_sync's route inventory.

import type { Config } from "../config";
import type {
  ApiReply,
  OpenAIStatus,
  ProviderStatus,
} from "../shared/api/index";
import {
  PI_MODEL_ROUTES,
  THINKING_LEVELS,
  type PiModelUpdater,
} from "../models";
import { hasAnthropicFederation } from "../auth";
import type { StoredModelSignIns } from "../safety_review";
import {
  brandingFile,
  brandResponse,
  readBrand,
  readIcon,
  writeBrand,
} from "../branding";
import { join } from "node:path";
import {
  mcpConfig,
  mcpStatuses,
  mcpStatusVersion,
  recordMcpStatus,
} from "../extensions/extra/mcp/status.ts";
import { signsIn } from "../extensions/extra/mcp/mcp.ts";
import {
  callbackUrl,
  finishMcpSignIn,
  MCP_CALLBACK_PATH,
  mcpSignedIn,
  McpSignInError,
  pastedAnswer,
  signInEntry,
  signOutMcp,
  startMcpSignIn,
} from "../mcp_sign_in";
import { htmlResponse } from "./request_auth";
import { readTheme, writeTheme, themeResponse } from "../themes";
import { AuthInputError, HttpStatusError } from "../auth/oauth";
import type { AnthropicAuth } from "../auth/anthropic";
import type { CodexAuth } from "../auth/codex";
import type { MuseAuth } from "../auth/muse";
import type { OpenRouterAuth } from "../auth/openrouter";
import type { ProviderSnapshot } from "../auth/provider_snapshot";
import type {
  UsageLimits,
  UsageProvider,
} from "../extensions/extra/usage-limits/usage-limits.ts";
import {
  GEMINI_CREDENTIAL,
  GEMINI_MIN_KEY_LENGTH,
  pyStrip,
} from "../auth/provider_store";
import {
  McpConfigError,
  MCP_FILE_NAME,
  readMaskedMcpConfig,
  saveMcpConfig,
} from "../mcp_config";
import { conditionalJson } from "./caching";
import { apiBody, jsonDictBody } from "./request";
import { HttpError, jsonResponse, sendReply, type Router } from "./router";
import type { RecurseUpdates } from "../recurse_update";
import { requireOperator } from "./backend_keys";
import { McpCheckBusy, type McpChecks } from "../mcp_checks";

type Rec = Record<string, unknown>;

/** Pi's model providers and their labels, in menu order. */
const PI_PROVIDER_LABELS: readonly (readonly [string, string])[] = [
  ["claude", "Claude"],
  ["openai", "OpenAI"],
  ["gemini", "Gemini"],
  ["openrouter", "OpenRouter"],
];

// Serve ladder choices separately from full searchable Settings catalog.
// Stored unlisted/logged-out IDs stay visible with a reachability reason.
function ladderModels(
  config: Config,
  levels: Record<number, { model: string }>,
): ApiReply<"GET /api/settings/effort-levels">["models"] {
  const catalog = new Map(
    config.models.chatModels().map((option) => [option.id, option]),
  );
  const shown: ApiReply<"GET /api/settings/effort-levels">["models"] = [];
  const seen = new Set<string>();
  for (const level of Object.keys(levels)
    .map(Number)
    .sort((a, b) => a - b)) {
    const model = levels[level]!.model;
    if (seen.has(model)) continue;
    seen.add(model);
    const option = catalog.get(model);
    const policy = option ? null : config.models.modelPolicy(model);
    shown.push({
      id: model,
      label: option ? option.label : policy!.label,
      context_window: option
        ? (option.context_window ?? null)
        : policy!.context_window,
    });
  }
  return shown;
}

/** Every model a Settings model box offers: logged-in routes and configured
 * custom providers only, Anthropic, ChatGPT subscription, OpenAI API key,
 * Gemini, OpenRouter, then custom, each in Pi's order. `reasoning_levels` is null
 * when Pi's list does not give a model's levels; any level is then allowed. */
function settingsModelList(
  config: Config,
): ApiReply<"GET /api/settings/model-list">["models"] {
  return config.models.authedChatModels().map((option) => ({
    id: option.id,
    label: option.label,
    route: option.provider,
    context_window: option.context_window ?? null,
    reasoning_levels: config.models.modelReasoningLevels(option.id),
  }));
}

function logicalProviderAuthed(
  provider: string,
  authed: ReadonlySet<string>,
): boolean {
  if (provider === "claude") return authed.has("anthropic");
  if (provider === "openai")
    return authed.has("openai-codex") || authed.has("openai");
  if (provider === "gemini") return authed.has("google");
  if (provider === "openrouter") return authed.has("openrouter");
  return false;
}

interface SettingsRoutesDeps {
  readonly config: Config;
  promptCacheWarmingChanged?(): void;
  readonly modelUpdates: Pick<PiModelUpdater, "start" | "status">;
  readonly recurseUpdates: Pick<RecurseUpdates, "apply" | "status">;
  readonly mcpChecks?: Pick<McpChecks, "start" | "statuses" | "resolve">;
  readonly anthropic: AnthropicAuth;
  readonly codex: CodexAuth;
  readonly muse: MuseAuth;
  readonly openrouter: OpenRouterAuth;
  /** auth.oauth replace_credentials/remove_credentials. */
  readonly credentials: {
    replaceCredentials(provider: string, credential: Rec): Promise<unknown>;
    removeCredentials(providers: string[]): Promise<void>;
    storedModelProviders(): Promise<StoredModelSignIns>;
  };
  readonly providers: Pick<ProviderSnapshot, "refresh" | "refreshOpenAI">;
  /** The subscription usage limits model responses last reported. */
  readonly usageLimits: Pick<UsageLimits, "read" | "changeLogin">;
  /** The prepared Pi agent dir that holds mcp.json. */
  piAgentDir(): Promise<string>;
  /** mutation_guard.mutate_external_storage: run under the lifecycle lease. */
  mutateExternalStorage<T>(work: () => Promise<T>): Promise<T>;
}

/**
 * The MCP servers file as masked JSON text, `{text}` both ways. A refused
 * save or an unreadable file is a 400 with a message safe to show.
 */
export function registerMcpServerRoutes(
  router: Router,
  deps: Pick<
    SettingsRoutesDeps,
    "piAgentDir" | "mutateExternalStorage" | "mcpChecks"
  >,
): void {
  const plain = async (work: () => Promise<string>) => {
    try {
      return { text: await work() };
    } catch (error) {
      if (error instanceof McpConfigError)
        throw new HttpError(400, error.message);
      throw error;
    }
  };
  const PRIVATE = {
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
  };
  const configPath = async () => join(await deps.piAgentDir(), MCP_FILE_NAME);
  const resolve = async (value: string) => {
    if (!deps.mcpChecks) throw new Error("MCP checks unavailable");
    return deps.mcpChecks.resolve(value);
  };
  router.api("GET /api/settings/mcp-servers/status", async () => {
    try {
      const path = await configPath();
      const servers = deps.mcpChecks
        ? await deps.mcpChecks.statuses()
        : await mcpStatuses(path);
      const signedIn = mcpSignedIn(path, await mcpConfig(path));
      return {
        servers: servers.map((server) =>
          signedIn.has(server.name)
            ? { ...server, signedIn: signedIn.get(server.name) }
            : server,
        ),
      };
    } catch {
      throw new HttpError(400, "MCP configuration unavailable");
    }
  });
  const signIn = async <T>(work: (path: string) => Promise<T>) => {
    try {
      const path = await configPath();
      return await deps.mutateExternalStorage(() => work(path));
    } catch (error) {
      if (error instanceof McpSignInError)
        throw new HttpError(400, error.message);
      throw new HttpError(400, "MCP configuration unavailable");
    }
  };
  router.api(
    "POST /api/settings/mcp-servers/sign-in",
    async (ex) => {
      const name = field(await apiBody(ex), "name");
      if (typeof name !== "string") throw new HttpError(400, "name required");
      const started = await signIn(async (path) =>
        startMcpSignIn(
          path,
          signInEntry(await mcpConfig(path), name),
          callbackUrl(ex.request.headers),
          resolve,
        ),
      );
      return started ?? { signedIn: true };
    },
    { longRunning: true },
  );
  router.api("POST /api/settings/mcp-servers/sign-out", async (ex) => {
    const name = field(await apiBody(ex), "name");
    if (typeof name !== "string") throw new HttpError(400, "name required");
    await signIn(async (path) => {
      const entry = (await mcpConfig(path)).find((each) => each.name === name);
      if (!entry || !signsIn(entry.config))
        throw new McpSignInError("Unknown MCP server");
      await signOutMcp(path, name, entry.config.url);
      await recordMcpStatus(
        path,
        name,
        { needsSignIn: true },
        () => {},
        mcpStatusVersion(path),
      );
    });
    return { signedIn: false };
  });
  router.get(
    MCP_CALLBACK_PATH,
    async (ex) => {
      let name: string;
      try {
        name = await signIn(async (path) =>
          finishMcpSignIn(
            path,
            await mcpConfig(path),
            ex.url.searchParams,
            (redirect) =>
              new URL(redirect).pathname === MCP_CALLBACK_PATH &&
              new URL(redirect).host === ex.request.headers.get("host"),
            resolve,
          ),
        );
      } catch (error) {
        const detail =
          error instanceof HttpError ? String(error.detail) : "Sign-in failed";
        return htmlResponse(
          `<!doctype html><meta name="viewport" content="width=device-width"><title>MCP sign-in failed</title><p>MCP sign-in failed: ${Bun.escapeHTML(detail)}.</p><p><a href="/">Back to Recurse</a></p>`,
          400,
          PRIVATE,
        );
      }
      await deps.mcpChecks?.start(name).catch(() => {});
      return new Response(null, {
        status: 303,
        headers: { ...PRIVATE, location: "/" },
      });
    },
    { longRunning: true },
  );
  router.api(
    "POST /api/settings/mcp-servers/finish-sign-in",
    async (ex) => {
      const url = field(await apiBody(ex), "url");
      if (typeof url !== "string") throw new HttpError(400, "url required");
      const name = await signIn(async (path) => {
        const { query, accepts } = pastedAnswer(url);
        return finishMcpSignIn(
          path,
          await mcpConfig(path),
          query,
          accepts,
          resolve,
        );
      });
      await deps.mcpChecks?.start(name).catch(() => {});
      return { signedIn: true };
    },
    { longRunning: true },
  );
  router.api("POST /api/settings/mcp-servers/check", async (ex) => {
    const name = field(await apiBody(ex), "name");
    if (typeof name !== "string") throw new HttpError(400, "name required");
    if (!deps.mcpChecks) throw new HttpError(503, "MCP checks unavailable");
    try {
      await deps.piAgentDir();
      await deps.mcpChecks.start(name);
    } catch (error) {
      if (error instanceof McpCheckBusy)
        throw new HttpError(409, "An MCP check is already running");
      if (error instanceof McpConfigError)
        throw new HttpError(400, error.message);
      throw new HttpError(400, "MCP configuration unavailable");
    }
    return sendReply(ex, { checking: true }, (data) => jsonResponse(data, 202));
  });
  router.api("GET /api/settings/mcp-servers", async () =>
    plain(async () => readMaskedMcpConfig(await deps.piAgentDir())),
  );
  router.api("PUT /api/settings/mcp-servers", async (ex) => {
    const text = field(await apiBody(ex), "text");
    if (typeof text !== "string") throw new HttpError(400, "text required");
    return plain(() =>
      deps.mutateExternalStorage(async () => {
        const path = await configPath();
        const before = await mcpConfig(path).catch(() => []);
        const saved = await saveMcpConfig(await deps.piAgentDir(), text);
        const after = await mcpConfig(path).catch(() => []);
        // Invariant: Remove sign-in when a server, URL or OAuth app changes.
        for (const { name, config } of before)
          if (
            signsIn(config) &&
            !after.some(
              (next) =>
                next.name === name &&
                signsIn(next.config) &&
                next.config.url === config.url &&
                JSON.stringify(next.config.oauth) ===
                  JSON.stringify(config.oauth),
            )
          )
            await signOutMcp(path, name, config.url);
        return saved;
      }),
    );
  });
}

const isValueError = (error: unknown) =>
  error instanceof AuthInputError ||
  (error instanceof Error && error.name === "ValueError");

/** Python str(exc) for the 502 texts. */
function excText(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  if (["KeyError", "AuthKeyError"].includes(error.name))
    return /^'.*'$/s.test(error.message) ? error.message : `'${error.message}'`;
  return error.message;
}

/** Python truthiness of a parsed JSON value. */
function truthy(value: unknown): boolean {
  if (value === undefined || value === null || value === false) return false;
  if (value === 0 || value === "") return false;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "object") return Object.keys(value).length > 0;
  return true;
}

/** `(body or {}).get(name, fallback)`. */
const field = <B extends object>(
  body: B,
  name: keyof B & string,
  fallback: unknown = null,
) => (Object.hasOwn(body, name) ? (body as Rec)[name] : fallback);

export function registerSettingsRoutes(
  router: Router,
  deps: SettingsRoutesDeps,
): void {
  const { config } = deps;
  const json = (value: unknown) => jsonResponse(value);
  const long = { longRunning: true };
  const brandPath = brandingFile(config.paths.CONFIG_DIR);
  router.api("GET /api/settings/branding", async () =>
    brandResponse(await readBrand(brandPath), config.displayName),
  );
  router.api("POST /api/settings/branding", async (ex) => {
    const fields = await apiBody(ex);
    if (
      fields.name !== undefined &&
      fields.name !== null &&
      typeof fields.name !== "string"
    )
      throw new HttpError(400, "Name must be text.");
    if (fields.icon !== undefined && fields.icon !== null)
      throw new HttpError(400, "Upload an icon file instead.");
    try {
      return brandResponse(
        await writeBrand(brandPath, {
          ...(fields.name === undefined
            ? {}
            : { name: fields.name as string | null }),
          ...(fields.icon === null ? { icon: null } : {}),
        }),
        config.displayName,
      );
    } catch (error) {
      throw new HttpError(400, (error as Error).message);
    }
  });
  router.post("/api/settings/branding/icon", async (ex) => {
    try {
      if (!ex.request.body) throw new Error("Choose a PNG or SVG icon.");
      const icon = await readIcon(ex.request.body);
      return json(
        brandResponse(
          await writeBrand(brandPath, { icon }),
          config.displayName,
        ),
      );
    } catch (error) {
      throw new HttpError(400, (error as Error).message);
    }
  });
  router.api("GET /api/settings/slide-themes", async () =>
    (await readTheme(config.paths.THEMES_FILE)).themes.map(
      ({ name, slideColors }) => ({ name, slideColors }),
    ),
  );
  router.api("GET /api/settings/theme", async () =>
    themeResponse(await readTheme(config.paths.THEMES_FILE)),
  );
  router.api("POST /api/settings/theme", async (ex) => {
    const fields = await apiBody(ex);
    try {
      return themeResponse(await writeTheme(config.paths.THEMES_FILE, fields));
    } catch (error) {
      throw new HttpError(400, (error as Error).message);
    }
  });

  async function providerAuthUpdated<T>(value: T): Promise<T> {
    await deps.providers.refresh();
    return value;
  }

  const mutate = async <T>(work: () => T): Promise<T> => {
    try {
      return await deps.mutateExternalStorage(async () => work());
    } catch (error) {
      if (isValueError(error))
        throw new HttpError(422, (error as Error).message);
      throw error;
    }
  };

  router.api("GET /api/models", async (ex) => {
    // Invariant: Only models whose provider is logged in are offered;
    // `providers` reports each login state so the UI can prompt a first login.
    await deps.providers.refreshOpenAI();
    const authed = config.models.authedModelProviders();
    const custom = config.models.customModelProviders();
    const providers: ApiReply<"GET /api/models">["providers"] =
      PI_PROVIDER_LABELS.filter(
        ([id]) => id !== "gemini" || !Object.hasOwn(custom, "google"),
      ).map(([id, label]) => ({
        id,
        label,
        authed: logicalProviderAuthed(id, authed),
      }));
    const catalog = config.models.signedInChatModels(authed);
    for (const name of Object.keys(custom))
      providers.push({
        id: name,
        label: name,
        custom: true,
        authed: authed.has(name),
      });
    const reply = {
      default: config.models.signedInDefaultChatModel(catalog),
      models: catalog,
      backend: "pi",
      providers,
    };
    return sendReply(ex, reply, (data) => conditionalJson(ex.request, data));
  });

  // Invariant: Settings > Update model list: the only trigger that refreshes
  // Pi's model catalogs from pi.dev. POST starts (or joins) a background
  // update; GET reads its status. Neither waits for the update.
  router.api("GET /api/settings/model-list-update", async () =>
    deps.modelUpdates.status(),
  );
  router.api("POST /api/settings/model-list-update", async (ex) =>
    sendReply(ex, deps.modelUpdates.start(), (data) => jsonResponse(data, 202)),
  );

  router.api("GET /api/settings/update", async () =>
    deps.recurseUpdates.status(),
  );
  // Invariant: Only an operator session checks on demand or updates Recurse;
  // agents, service principals, backend keys and loopback tokens never do.
  router.api("POST /api/settings/update/check", async (ex) => {
    requireOperator(ex);
    const status = await deps.recurseUpdates.status({ checkNow: true });
    if (status.skipped) throw new HttpError(409, status.skipped);
    return sendReply(ex, status, (data) => jsonResponse(data, 202));
  });
  router.api("POST /api/settings/update", async (ex) => {
    requireOperator(ex);
    const refused = deps.recurseUpdates.apply();
    if (refused) throw new HttpError(409, refused);
    return sendReply(ex, await deps.recurseUpdates.status(), (data) =>
      jsonResponse(data, 202),
    );
  });

  router.api("GET /api/settings/deleted-agent-history", async () => ({
    days: config.deletedAgentHistoryDays(),
  }));
  router.api("POST /api/settings/deleted-agent-history", async (ex) => {
    const body = await apiBody(ex);
    return {
      days: await mutate(() =>
        config.setDeletedAgentHistoryDays(field(body, "days")),
      ),
    };
  });

  async function reviewSignIns() {
    const signIns = await deps.credentials.storedModelProviders();
    if (signIns.has("anthropic") || !hasAnthropicFederation(config.env))
      return signIns;
    // Pi resolves federation through the Anthropic API-key provider.
    return new Map(signIns).set("anthropic", "api_key");
  }

  router.api("GET /api/settings/safety-review-model", async () => {
    const model = config.safetyReview.model();
    const route = PI_MODEL_ROUTES.find(
      ([id]) => id === model?.split("/")[0],
    )?.[1];
    const unusable = config.safetyReview.unusableLevelOnePin();
    return {
      model: model ?? null,
      invalid: model === undefined,
      ...(route && { route }),
      ...(unusable && { level_one_unusable: unusable }),
      models: await config.safetyReview.modelsForSignIns(await reviewSignIns()),
    };
  });
  router.api("POST /api/settings/safety-review-model", async (ex) => {
    const body = await apiBody(ex);
    return {
      model: await mutate(() =>
        config.safetyReview.setModel(field(body, "model"), reviewSignIns),
      ),
    };
  });

  router.api("GET /api/settings/prompt-cache-warming", async () => ({
    enabled: config.keepPromptCacheWarm(),
  }));
  router.api("POST /api/settings/prompt-cache-warming", async (ex) => {
    const body = await apiBody(ex);
    const enabled = await mutate(() =>
      config.setKeepPromptCacheWarm(field(body, "enabled")),
    );
    deps.promptCacheWarmingChanged?.();
    return { enabled };
  });

  router.api("GET /api/settings/idle-compaction", async () => ({
    enabled: config.compactIdleConversations(),
    minimum_tokens: config.idleCompactionMinimumTokens(),
  }));
  router.api("POST /api/settings/idle-compaction", async (ex) => {
    const body = await apiBody(ex);
    const enabled = await mutate(() =>
      config.setCompactIdleConversations(
        field(body, "enabled"),
        field(body, "minimum_tokens", config.idleCompactionMinimumTokens()),
      ),
    );
    deps.promptCacheWarmingChanged?.();
    return {
      enabled,
      minimum_tokens: config.idleCompactionMinimumTokens(),
    };
  });

  router.api("GET /api/settings/maximum-context-window", async () => ({
    maximum_context_window: config.maximumContextWindow(),
  }));

  router.get("/api/settings/default-efforts", async () => {
    const overrides = config.models.defaultEfforts();
    return json({
      levels: [...THINKING_LEVELS],
      efforts: overrides,
      models: config.models.authedChatModels().map((option) => ({
        id: option.id,
        label: option.label,
        effort: option.effort,
        suggested: String(config.models.suggestedEffort(option.id)),
        override: overrides[option.id] ?? null,
        context_window: option.context_window ?? null,
      })),
    });
  });

  router.api("GET /api/settings/model-list", async (ex) => {
    await deps.providers.refreshOpenAI();
    return sendReply(
      ex,
      { models: settingsModelList(config), reasoning: [...THINKING_LEVELS] },
      (data) => conditionalJson(ex.request, data),
    );
  });

  router.api("GET /api/settings/effort-levels", async (ex) => {
    // Invariant: Content-derived validator: reachability flips on login without
    // touching the ladder file, so an unchanged ladder is a cheap 304 only
    // while the payload is identical.
    await deps.providers.refreshOpenAI();
    const levels = config.levels.effortLevels();
    const reachability = config.levels.effortLevelReachability();
    const byLevel = <T>(record: Record<number, T>) =>
      Object.fromEntries(
        Object.keys(record)
          .map(Number)
          .sort((a, b) => a - b)
          .map((level) => [String(level), record[level]]),
      );
    return sendReply(
      ex,
      {
        default_level: config.levels.defaultEffortLevel(),
        levels: byLevel(levels),
        reachability: byLevel(reachability),
        models: ladderModels(config, levels),
        reasoning: [...THINKING_LEVELS],
      },
      (data) => conditionalJson(ex.request, data),
    );
  });

  router.api("POST /api/settings/effort-levels", async (ex) => {
    const body = await apiBody(ex);
    return {
      levels: await mutate(() => config.levels.setEffortLevels(body)),
    };
  });

  router.post("/api/settings/default-efforts", async (ex) => {
    const body = await jsonDictBody(ex);
    return json({
      efforts: await mutate(() =>
        config.models.setDefaultEfforts(field(body, "efforts")),
      ),
    });
  });

  router.api("POST /api/settings/maximum-context-window", async (ex) => {
    const body = await apiBody(ex);
    return {
      maximum_context_window: await mutate(() =>
        config.setMaximumContextWindow(field(body, "maximum_context_window")),
      ),
    };
  });

  registerMcpServerRoutes(router, deps);

  async function withUsage<T extends object>(
    subscription: UsageProvider,
    status: T,
  ) {
    if ("subscription" in status && status.subscription !== "signed_in")
      return status;
    const usage = await deps.usageLimits.read(subscription);
    return { ...status, ...(usage && { usage_limits: usage }) };
  }

  /** The code-exchange routes of Claude and Codex share one error mapping. */
  function oauthRoutes(
    prefix: "/api/pi/auth" | "/api/pi/codex-auth",
    title: string,
    auth: AnthropicAuth | CodexAuth,
    importAmbient: (() => Promise<boolean>) | null,
    subscription: UsageProvider,
  ) {
    // Invariant: Usage limits belong to one login.
    const changeLogin = <T>(change: () => Promise<T>): Promise<T> =>
      deps.usageLimits.changeLogin(subscription, change);
    router.api(`GET ${prefix}`, async () => {
      if (await importAmbient?.()) await deps.providers.refresh();
      return await withUsage(subscription, await auth.authStatus());
    });

    router.api(`POST ${prefix}/login-url`, async () => await auth.startLogin());

    router.api(
      `POST ${prefix}/code`,
      async (ex) => {
        // Invariant: A rate-limited server-side exchange falls back to a
        // command the operator runs from their own IP: {"fallback": "local",
        // ...}.
        const body = await apiBody(ex);
        const code = field(body, "code", "") as string;
        try {
          return await providerAuthUpdated(
            await changeLogin<ProviderStatus | OpenAIStatus>(() =>
              auth.completeLogin(code),
            ),
          );
        } catch (error) {
          if (isValueError(error))
            throw new HttpError(422, (error as Error).message);
          if (error instanceof HttpStatusError && error.status === 429) {
            try {
              return {
                fallback: "local" as const,
                ...(await auth.localExchangeCommand(code)),
              };
            } catch (inner) {
              if (isValueError(inner))
                throw new HttpError(422, (inner as Error).message);
              throw inner;
            }
          }
          throw new HttpError(502, `${title} login failed: ${excText(error)}`);
        }
      },
      long,
    );

    router.api(
      `POST ${prefix}/token-json`,
      async (ex) => {
        // Invariant: The pasted JSON carries tokens: it stays on this channel,
        // unlogged.
        const body = await apiBody(ex);
        try {
          return await providerAuthUpdated(
            await changeLogin<ProviderStatus | OpenAIStatus>(() =>
              auth.completeLoginWithToken(field(body, "token", "") as string),
            ),
          );
        } catch (error) {
          if (isValueError(error))
            throw new HttpError(422, (error as Error).message);
          throw new HttpError(502, `${title} login failed: ${excText(error)}`);
        }
      },
      long,
    );

    router.api(
      `POST ${prefix}/logout`,
      async () => {
        await changeLogin(() => auth.logout());
        return await providerAuthUpdated(await auth.authStatus());
      },
      long,
    );
  }

  function apiKeyRoute(
    prefix: "/api/pi/auth" | "/api/pi/codex-auth",
    save: (key: string) => Promise<ProviderStatus | OpenAIStatus>,
  ) {
    router.api(
      `POST ${prefix}/api-key`,
      async (ex) => {
        const body = await apiBody(ex);
        try {
          return await providerAuthUpdated(
            await save(field(body, "key", "") as string),
          );
        } catch (error) {
          if (isValueError(error))
            throw new HttpError(422, (error as Error).message);
          throw error;
        }
      },
      long,
    );
  }

  const claude = "/api/pi/auth" as const;
  // Each OpenAI route changes alone; subscription usage survives key changes.
  // Codex CLI sign-in auto-imports only before either is saved or removed.
  const openai = "/api/pi/codex-auth" as const;
  oauthRoutes(
    claude,
    "Claude",
    deps.anthropic,
    () => deps.anthropic.importClaudeCodeLogin(),
    "anthropic",
  );
  oauthRoutes(openai, "ChatGPT", deps.codex, null, "openai-codex");
  apiKeyRoute(claude, async (key) => {
    await deps.usageLimits.changeLogin("anthropic", () =>
      deps.anthropic.setApiKey(key),
    );
    return deps.anthropic.authStatus();
  });
  apiKeyRoute(openai, async (key) => {
    await deps.codex.setApiKey(key);
    return withUsage("openai-codex", await deps.codex.authStatus());
  });
  router.api(
    "POST /api/pi/codex-auth/api-key/remove",
    async () => {
      await deps.codex.removeApiKey();
      return await providerAuthUpdated(
        await withUsage("openai-codex", await deps.codex.authStatus()),
      );
    },
    long,
  );

  router.api("GET /api/pi/muse-auth", async () => await deps.muse.authStatus());

  router.api(
    "POST /api/pi/muse-auth/start",
    async () => {
      try {
        return await deps.muse.startLogin();
      } catch (error) {
        throw new HttpError(502, `Muse login failed: ${excText(error)}`);
      }
    },
    long,
  );

  router.api(
    "POST /api/pi/muse-auth/poll",
    async () => {
      let result: Rec;
      try {
        result = await deps.muse.pollLogin();
      } catch (error) {
        if (isValueError(error))
          throw new HttpError(422, (error as Error).message);
        throw new HttpError(502, `Muse login failed: ${excText(error)}`);
      }
      return result.configured === true
        ? await providerAuthUpdated(result)
        : result;
    },
    long,
  );

  router.api(
    "POST /api/pi/muse-auth/logout",
    async () => {
      await deps.muse.logout();
      return await providerAuthUpdated(await deps.muse.authStatus());
    },
    long,
  );

  router.api("GET /api/pi/gemini-auth", async () => ({
    configured:
      (await deps.credentials.storedModelProviders()).get(GEMINI_CREDENTIAL) ===
      "api_key",
  }));
  router.api(
    "POST /api/pi/gemini-auth/api-key",
    async (ex) => {
      const { key: raw } = await apiBody(ex);
      const key = typeof raw === "string" ? pyStrip(raw) : "";
      if (
        key.length < GEMINI_MIN_KEY_LENGTH ||
        /[^\x21-\x7e]/u.test(key) ||
        /^[{!]/u.test(key)
      )
        throw new HttpError(
          422,
          "Enter a Gemini API key from Google AI Studio.",
        );
      if (Object.hasOwn(config.models.customModelProviders(), "google"))
        throw new HttpError(
          409,
          'Rename the custom provider named "google" before adding a Gemini key.',
        );
      await deps.credentials.replaceCredentials(GEMINI_CREDENTIAL, {
        type: "api_key",
        key,
      });
      return await providerAuthUpdated({ configured: true });
    },
    long,
  );
  router.api(
    "POST /api/pi/gemini-auth/logout",
    async () => {
      await deps.credentials.removeCredentials([GEMINI_CREDENTIAL]);
      return await providerAuthUpdated({ configured: false });
    },
    long,
  );

  router.api(
    "GET /api/pi/openrouter-auth",
    async () => await deps.openrouter.authStatus(),
  );

  router.api(
    "POST /api/pi/openrouter-auth/api-key",
    async (ex) => {
      const body = await apiBody(ex);
      try {
        await deps.openrouter.setApiKey(field(body, "key", "") as string);
      } catch (error) {
        if (isValueError(error))
          throw new HttpError(422, (error as Error).message);
        throw error;
      }
      return await providerAuthUpdated(await deps.openrouter.authStatus());
    },
    long,
  );

  router.api(
    "POST /api/pi/openrouter-auth/logout",
    async () => {
      await deps.openrouter.logout();
      return await providerAuthUpdated(await deps.openrouter.authStatus());
    },
    long,
  );

  router.api("GET /api/pi/custom-provider-auth", async () => {
    const configured = config.models.configuredCustomProviders();
    return Object.fromEntries(
      Object.keys(config.models.customModelProviders()).map((name) => [
        name,
        { configured: configured.has(name) },
      ]),
    );
  });

  router.api(
    "POST /api/pi/custom-provider-auth/{name}/api-key",
    async (ex) => {
      const name = ex.params.name!;
      const body = await apiBody(ex);
      if (!Object.hasOwn(config.models.customModelProviders(), name))
        throw new HttpError(404, "no such custom provider");
      const raw = field(body, "key");
      const key = truthy(raw) ? raw : "";
      if (typeof key !== "string")
        throw new TypeError("'strip' is not a method of a non-str value");
      const trimmed = pyStrip(key);
      if (!trimmed) throw new HttpError(422, "empty API key");
      await deps.credentials.replaceCredentials(name, {
        type: "api_key",
        key: trimmed,
      });
      return await providerAuthUpdated({ [name]: { configured: true } });
    },
    long,
  );

  router.api(
    "POST /api/pi/custom-provider-auth/{name}/logout",
    async (ex) => {
      const name = ex.params.name!;
      if (!Object.hasOwn(config.models.customModelProviders(), name))
        throw new HttpError(404, "no such custom provider");
      await deps.credentials.removeCredentials([name]);
      // Invariant: An ambient env key survives the removal and still
      // authenticates: recompute after the snapshot refresh.
      await providerAuthUpdated(null);
      return {
        [name]: {
          configured: config.models.configuredCustomProviders().has(name),
        },
      };
    },
    long,
  );
}
