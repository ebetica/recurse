// Settings → Hooks (operator only; writes run under the storage lease): global
// hook files and the "Run hooks" switch. Also the hooks tool's read-only list
// of the files that run for one live agent within the caller's read reach;
// agents manage their own files.
import type { Config } from "../config";
import { HookSettingsError, type Hooks } from "../extensions/extra/hooks";
import { requireOperator } from "./backend_keys";
import type { ApiKey, ApiReply } from "../shared/api/index";
import { apiBody } from "./request";
import {
  HttpError,
  jsonResponse,
  sendReply,
  type ApiExchange,
  type Exchange,
  type Router,
} from "./router";

type HooksKey = Extract<ApiKey, `${string} /api/settings/hooks${string}`>;

const PRIVATE = {
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
};

export function registerHooksRoutes(
  router: Router,
  deps: {
    hooks: Hooks;
    config: Config;
    liveIds(): readonly string[];
    /** The agents the caller may read; null reads every agent. */
    readable(ex: Exchange): ((cid: string) => boolean) | null;
    mutate<T>(work: () => Promise<T>): Promise<T>;
  },
): void {
  const read = async (): Promise<ApiReply<"GET /api/settings/hooks">> => ({
    enabled: deps.config.runHooks(),
    files: await deps.hooks.list(),
  });
  const state = async <K extends HooksKey>(ex: ApiExchange<K>) =>
    sendReply(ex, (await read()) as ApiReply<K>, (data) =>
      jsonResponse(data, 200, PRIVATE),
    );
  const change = async <K extends HooksKey>(
    ex: ApiExchange<K>,
    work: () => Promise<unknown>,
  ) => {
    try {
      await deps.mutate(work);
    } catch (error) {
      if (error instanceof HookSettingsError)
        throw new HttpError(400, error.message);
      throw error;
    }
    return state(ex);
  };
  router.api("GET /api/settings/hooks", async (ex) => {
    requireOperator(ex);
    return state(ex);
  });
  router.api("POST /api/settings/hooks/file", async (ex) => {
    requireOperator(ex);
    const { name, source } = await apiBody(ex);
    return change(ex, () => deps.hooks.save(name, source));
  });
  router.api("POST /api/settings/hooks/delete", async (ex) => {
    requireOperator(ex);
    const { name } = await apiBody(ex);
    return change(ex, () => deps.hooks.remove(name));
  });
  router.get("/api/hooks-tool/list", async (ex) => {
    const agent = ex.url.searchParams.get("agent") ?? "";
    const readable = deps.readable(ex);
    if (!deps.liveIds().includes(agent) || (readable && !readable(agent)))
      throw new HttpError(404, "No such agent.");
    return jsonResponse(
      {
        enabled: deps.config.runHooks(),
        files: await deps.hooks.listFor(agent),
      },
      200,
      PRIVATE,
    );
  });
  router.api("POST /api/settings/hooks/enabled", async (ex) => {
    requireOperator(ex);
    const { enabled } = await apiBody(ex);
    if (typeof enabled !== "boolean")
      throw new HttpError(400, "Choose whether hooks run.");
    return change(ex, () => deps.config.setRunHooks(enabled));
  });
}
