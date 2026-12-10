// Sidebar tag changes. The operator's sidebar route changes any tag on up to
// MAX_TAG_IDS conversations and is operator-only (request_auth.ts); agents use
// the per-conversation route through tools/subagent.ts, which refuses the
// operator's tags (archived, snoozed, pinned), within the caller's read reach.
import {
  parseTagChange,
  applyTagChange,
  TagRefused,
  type Tags,
  type TagChange,
} from "../shared/agent_metadata/index";
import { requireLocalAgent } from "./backends";
import { jsonDictBody } from "./request";
import { agentMarked } from "./request_auth";
import { HttpError, jsonResponse, type Exchange, type Router } from "./router";

/** Validate custom tags supplied by the operator on initial creation. */
export function creationTags(ex: Exchange, value: unknown): Tags | undefined {
  if (value === undefined) return undefined;
  if (agentMarked(ex))
    throw new HttpError(403, "only the operator can choose initial tags");
  if (!Array.isArray(value) || value.some((tag) => typeof tag !== "string"))
    throw new HttpError(422, "tags must list custom tag names");
  if (!value.length) return {};
  const now = Date.now() / 1000;
  try {
    return applyTagChange(
      {},
      parseTagChange(
        Object.fromEntries(value.map((tag) => [tag, null])),
        [],
        false,
        now,
      ),
      "operator",
      now,
    );
  } catch (error) {
    if (error instanceof TagRefused) throw new HttpError(422, error.message);
    throw error;
  }
}

const MAX_TAG_IDS = 500;

interface TagRoutesDeps {
  requireActionReady(): void;
  /** Apply the change to each id; returns the ids not found. */
  changeTags(
    cids: readonly string[],
    change: TagChange,
    by: string,
    now: number,
  ): Promise<string[]>;
  /** Title of a live local agent, for the agent route's caller check. */
  title(cid: string): string | undefined;
  /** The agents the caller may read; null reads every agent. */
  readable(ex: Exchange): ((cid: string) => boolean) | null;
  now(): number;
}

export function registerTagRoutes(router: Router, deps: TagRoutesDeps) {
  const change = async (
    cids: string[],
    set: unknown,
    clear: unknown,
    agent?: string,
  ) => {
    deps.requireActionReady();
    const now = deps.now();
    try {
      const parsed = parseTagChange(set, clear, agent === undefined, now);
      return await deps.changeTags(cids, parsed, agent ?? "operator", now);
    } catch (error) {
      if (error instanceof TagRefused) throw new HttpError(422, error.message);
      throw error;
    }
  };

  /** An API key changes only ids in its scope, as itself, never operator tags. */
  const sidebarTags = async (
    ex: Exchange,
    key?: { by: string; allowed(id: string): boolean },
  ) => {
    const { ids, set, clear } = await jsonDictBody(ex);
    if (
      !Array.isArray(ids) ||
      !ids.length ||
      ids.length > MAX_TAG_IDS ||
      ids.some((id) => typeof id !== "string")
    )
      throw new HttpError(422, `ids must list 1-${MAX_TAG_IDS} conversations`);
    if (!key) return { missing: await change(ids as string[], set, clear) };
    const inside = (ids as string[]).filter((id) => key.allowed(id));
    const missing = inside.length
      ? await change(inside, set, clear, key.by)
      : [];
    return {
      missing: (ids as string[]).filter(
        (id) => !key.allowed(id) || missing.includes(id),
      ),
    };
  };
  router.api("POST /api/sidebar/tags", (ex) => sidebarTags(ex));

  router.post("/api/conversations/{cid}/tags", async (ex) => {
    const agent = requireLocalAgent(ex, deps);
    const cid = ex.params.cid!;
    const { add = [], remove = [] } = await jsonDictBody(ex);
    if (!Array.isArray(add) || !Array.isArray(remove))
      throw new HttpError(422, "add and remove must be lists of tag names");
    const set = Object.fromEntries(add.map((name) => [name, null]));
    const readable = deps.readable(ex);
    const missing =
      readable && !readable(cid)
        ? [cid]
        : await change([cid], set, remove, agent);
    if (missing.length) throw new HttpError(404, "conversation not found");
    return jsonResponse({ id: cid });
  });
  return sidebarTags;
}
