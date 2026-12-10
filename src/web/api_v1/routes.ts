// Local v1 reads project cached base tree rows, live usage and shell snapshots.
// Context reads never open stores or scan history; cold/unknown usage is null.
// Compaction shares the operator lifecycle. Keys see only their subtree;
// creates share /spawn admission, bounded by the key root's set and quotas.
import { dirname } from "node:path";
import { brandingFile, readBrand } from "../../branding";
import { SERVICE_MESSAGE_MAX_CHARS } from "../../auth/service";
import { pyStrip } from "../../auth/provider_store";
import { randomBytes } from "node:crypto";
import { inertReason, inScope } from "../../auth";
import { apiKeyOf, authMethod, callerAgent, jsonDictBody } from "../request";
import type { AdmitSpawn } from "../conversations";
import type { createMessageSender } from "../deliver_message";
import type { TreeRow } from "../../agents/tree_view";
import type { TranscriptQuery } from "../../agents/durable/transcript";
import {
  projectV1Messages,
  type Row,
} from "../../agents/durable/message_projection";
import { releaseLabel, type Release } from "../../release";
import {
  HttpError,
  jsonResponse,
  type ApiResult,
  type Exchange,
  type Handler,
  type Router,
} from "../router";
import {
  API_MAJOR,
  API_REVISION,
  apiSchema,
  type AgentStatus,
} from "../../shared/api_v1_schema";
import { agent, agentStatus } from "../../shared/agent_metadata/index";

interface Shell {
  id: string;
  mode: "background" | "monitor";
  command: string;
  elapsed_seconds: number;
}
interface Deps {
  compact(cid: string, ex: Exchange): Promise<unknown>;
  changeSidebarTags: (
    ex: Exchange,
    key?: { by: string; allowed(id: string): boolean },
  ) => Promise<{ missing: string[] }>;
  /** The stored conversation record, for API key scope checks. */
  load(id: string): Record<string, unknown> | null;
  tree(): TreeRow[];
  shells(id: string): { items: Shell[] };
  queued(id: string): number;
  context(row: TreeRow): AgentStatus["context"];
  runningHooks(id: string): AgentStatus["running_hooks"];
  requireReady(): void;
  treeReady(): boolean;
  themesFile: string;
  displayName: string;
  release: Release;
  sendMessage: ReturnType<typeof createMessageSender>;
  transcript(
    cid: string,
    query: TranscriptQuery,
  ): Promise<Record<string, unknown> | null>;
  admitSpawn: AdmitSpawn;
  /** Parked creates not yet finished, with their parents. */
  queuedSpawns(): { cid: string; parent: string | null }[];
  spawnOutcome(cid: string): Promise<Record<string, unknown> | null>;
  /** Whether the request's API key still verifies (revocation mid-wait). */
  keyLive(ex: Exchange): Promise<boolean>;
  /** Seconds until this key may create again; 0 records the create. */
  createRetryAfter(id: string): number;
  /** The agents the caller may read; null reads every agent. */
  readable(ex: Exchange): ((cid: string) => boolean) | null;
}

const CREATE_FIELDS = new Set([
  "parent",
  "title",
  "prompt",
  "effort",
  "permissions",
  "permissions_json",
  "environment",
  "id",
]);
const CREATE_WAIT_MS = 20_000;

function endpoint(handler: Handler): Handler {
  return async (ex) => {
    try {
      const response = await handler(ex);
      response.headers.set("cache-control", "no-store");
      return response;
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      return jsonResponse(
        {
          detail: String(error.detail),
          code:
            (
              {
                401: "unauthorized",
                403: "forbidden",
                404: "not_found",
                409: "conflict",
                413: "too_large",
                429: "rate_limited",
                503: "not_ready",
              } as Record<number, string>
            )[error.status] ?? "invalid_request",
        },
        error.status,
        { ...error.headers, "cache-control": "no-store" },
      );
    }
  };
}

export function registerApiV1(router: Router, deps: Deps): void {
  let admissions: Promise<void> = Promise.resolve();
  /** Null for callers without a key; else the key and its scope test. */
  const keyScope = (ex: Exchange) => {
    const key = apiKeyOf(ex);
    if (key === null) return null;
    const inert = inertReason(key.scope, deps.load);
    if (inert !== null) throw new HttpError(403, inert);
    return {
      key,
      allowed: (id: string) => inScope(key.scope, id, deps.load),
    };
  };
  const requireInScope = (ex: Exchange, id: string) => {
    if (keyScope(ex)?.allowed(id) === false)
      throw new HttpError(404, "agent not found");
  };
  const rows = (ex: Exchange) => {
    deps.requireReady();
    const readable = deps.readable(ex);
    const tree = deps.tree();
    return (
      readable ? tree.filter((row) => readable(String(row.id))) : tree
    ).map((row) => ({
      ...agent(
        row,
        deps.shells(String(row.id)).items,
        deps.queued(String(row.id)),
      ),
      context: deps.context(row),
      ...runningHooks(String(row.id)),
    }));
  };
  const runningHooks = (id: string) => {
    const hooks = deps.runningHooks(id);
    return hooks?.length ? { running_hooks: hooks } : {};
  };
  const subtree = (agents: AgentStatus[], root: string): AgentStatus[] => {
    if (!agents.some((a) => a.id === root))
      throw new HttpError(404, "agent not found");
    const children = new Map<string, AgentStatus[]>();
    for (const a of agents)
      if (a.parent && !a.side_of) {
        const list = children.get(a.parent) ?? [];
        list.push(a);
        children.set(a.parent, list);
      }
    const seen = new Set([root]);
    const queue = [root];
    for (let i = 0; i < queue.length; i++)
      for (const child of children.get(queue[i]!) ?? [])
        if (!seen.has(child.id)) {
          seen.add(child.id);
          queue.push(child.id);
        }
    return agents.filter((a) => seen.has(a.id));
  };
  router.get(
    "/api/v1/version",
    endpoint(async (ex) => {
      const key = apiKeyOf(ex);
      return jsonResponse({
        api: API_MAJOR,
        revision: API_REVISION,
        release: releaseLabel(deps.release),
        display_name:
          (await readBrand(brandingFile(dirname(deps.themesFile)))).name ??
          deps.displayName,
        ...(key ? { scope: { root: key.scope.agents } } : {}),
      });
    }),
  );
  router.get(
    "/api/v1/schema",
    endpoint(async () => jsonResponse(apiSchema)),
  );
  const changeTags = endpoint(async (ex) => {
    const scope = keyScope(ex);
    return jsonResponse(
      await deps.changeSidebarTags(
        ex,
        scope
          ? { by: `key.${scope.key.name}`, allowed: scope.allowed }
          : undefined,
      ),
    );
  });
  router.api(
    "POST /api/v1/agents/tags",
    (ex) => changeTags(ex) as Promise<ApiResult<"POST /api/v1/agents/tags">>,
  );
  router.post(
    "/api/v1/agents/{id}/compact",
    endpoint(async (ex) => {
      deps.requireReady();
      requireInScope(ex, ex.params.id!);
      return jsonResponse(await deps.compact(ex.params.id!, ex));
    }),
  );
  router.get(
    "/api/v1/agents",
    endpoint(async (ex) => {
      const agents = rows(ex);
      const scope = keyScope(ex);
      const root =
        ex.url.searchParams.get("root") ?? scope?.key.scope.agents ?? null;
      if (root !== null) requireInScope(ex, root);
      const listed = root === null ? agents : subtree(agents, root);
      return jsonResponse({
        agents: scope ? listed.filter((a) => scope.allowed(a.id)) : listed,
      });
    }),
  );
  router.get(
    "/api/v1/agents/{id}",
    endpoint(async (ex) => {
      requireInScope(ex, ex.params.id!);
      const found = rows(ex).find((a) => a.id === ex.params.id);
      if (!found) throw new HttpError(404, "agent not found");
      const shells = deps
        .shells(found.id)
        .items.map(({ id, mode, command, elapsed_seconds }) => ({
          id,
          mode,
          command,
          elapsed_seconds,
        }));
      return jsonResponse({ ...found, shells });
    }),
  );
  router.get(
    "/api/v1/agents/{id}/messages",
    endpoint(async (ex) => {
      deps.requireReady();
      const integer = (name: string, fallback?: number): number | undefined => {
        const value = ex.url.searchParams.get(name);
        if (value === null) return fallback;
        if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)))
          throw new HttpError(422, `invalid ${name}`);
        return Number(value);
      };
      const limit = integer("limit", 20)!;
      const before = integer("before");
      const after = integer("after");
      const full = ex.url.searchParams.get("full") ?? "false";
      if (
        limit < 1 ||
        limit > 50 ||
        (before !== undefined && after !== undefined) ||
        !["true", "false", "1", "0"].includes(full)
      )
        throw new HttpError(422, "invalid transcript query");
      requireInScope(ex, ex.params.id!);
      const readable = deps.readable(ex);
      if (readable && !readable(ex.params.id!))
        throw new HttpError(404, "agent not found");
      const window = await deps.transcript(ex.params.id!, {
        limit,
        before,
        after,
      });
      if (!window) throw new HttpError(404, "agent not found");
      const messages = projectV1Messages(
        window.rows as Row[],
        full === "true" || full === "1",
      );
      return jsonResponse({ messages, prev: window.prev, next: window.next });
    }),
  );
  router.post(
    "/api/v1/agents/{id}/messages",
    endpoint(async (ex) => {
      deps.requireReady();
      requireInScope(ex, ex.params.id!);
      const body = await jsonDictBody(ex);
      if (typeof body.text !== "string" || !pyStrip(body.text))
        throw new HttpError(422, "text must be nonempty");
      if (Array.from(body.text).length > SERVICE_MESSAGE_MAX_CHARS)
        throw new HttpError(413, "message is too large");
      if (body.interrupt !== undefined && typeof body.interrupt !== "boolean")
        throw new HttpError(422, "interrupt must be a boolean");
      if (
        body.client_message_id !== undefined &&
        typeof body.client_message_id !== "string"
      )
        throw new HttpError(422, "invalid client_message_id");
      const result = await deps.sendMessage(
        ex.params.id!,
        {
          content: body.text,
          interrupt: body.interrupt,
          client_message_id: body.client_message_id,
        },
        ex,
      );
      return jsonResponse({
        message_id: result.message_id,
        status: agentStatus(result.status),
        steer: result.steer === true,
        ...(typeof result.interrupted === "boolean"
          ? { interrupted: result.interrupted }
          : {}),
      });
    }),
  );
  router.get(
    "/api/v1/agents/{id}/idle",
    endpoint(async (ex) => {
      // Invariant: An incomplete tree can omit busy descendants, so idle
      // must wait for the tree rebuild.
      if (!deps.treeReady())
        throw new HttpError(503, "tree is not ready", { "retry-after": "2" });
      requireInScope(ex, ex.params.id!);
      const scope = keyScope(ex);
      const agents = subtree(rows(ex), ex.params.id!).filter(
        (a) => !scope || scope.allowed(a.id),
      );
      const busy: {
        id: string;
        reason: "running" | "stopping" | "queued" | "shell";
      }[] = [];
      for (const a of agents) {
        if (a.status === "running" || a.status === "stopping")
          busy.push({ id: a.id, reason: a.status });
        if (a.queued) busy.push({ id: a.id, reason: "queued" });
        if (a.background_shells) busy.push({ id: a.id, reason: "shell" });
      }
      return jsonResponse({ idle: busy.length === 0, busy });
    }),
  );
  router.post(
    "/api/v1/agents",
    endpoint(async (ex) => {
      deps.requireReady();
      // Invariant: agents create through /spawn, remote backends not at all.
      if (callerAgent(ex) !== null || authMethod(ex) === "backend-key")
        throw new HttpError(403, "agents create agents with /spawn");
      const scope = keyScope(ex);
      const body = await jsonDictBody(ex);
      const extra = Object.keys(body).filter((k) => !CREATE_FIELDS.has(k));
      if (extra.length)
        throw new HttpError(422, `unsupported fields: ${extra.join(", ")}`);
      if (typeof body.title !== "string" || !pyStrip(body.title))
        throw new HttpError(422, "title must be nonempty");
      if (body.id !== undefined && !/^[a-f0-9]{12}$/.test(String(body.id)))
        throw new HttpError(422, "id must be 12 lowercase hex characters");
      const id =
        (body.id as string | undefined) ?? randomBytes(6).toString("hex");
      body.id = id;
      if (scope) {
        if (typeof body.parent !== "string")
          throw new HttpError(422, "parent is required");
        requireInScope(ex, body.parent);
      }
      const requireKeyLive = async () => {
        if (scope && !(await deps.keyLive(ex)))
          throw new HttpError(401, "unauthorized");
      };
      // Invariant: check-then-park runs one request at a time, so neither
      // a reused id nor max_agents can be raced by parallel creates.
      let narrowed: string[] | null = null;
      const admit = async () => {
        const prior = await deps.spawnOutcome(id);
        const queued = deps.queuedSpawns();
        const exists = deps.load(id) !== null;
        // Invariant: an id already used outside the key's agents is a bare 409.
        const owner = exists
          ? id
          : typeof prior?.parent === "string"
            ? prior.parent
            : (queued.find((q) => q.cid === id)?.parent ?? null);
        if (scope && owner !== null && !scope.allowed(owner))
          throw new HttpError(409, "conflict");
        if (prior?.status === "accepted" && !exists)
          throw new HttpError(404, "agent not found");
        if (prior !== null || exists || queued.some((q) => q.cid === id))
          return;
        if (scope) {
          const live = deps.tree().filter((r) => scope.allowed(String(r.id)));
          const rowIds = new Set(live.map((r) => String(r.id)));
          const waiting = queued.filter(
            (q) =>
              !rowIds.has(q.cid) &&
              q.parent !== null &&
              scope.allowed(q.parent),
          );
          if (live.length + waiting.length >= scope.key.max_agents)
            throw new HttpError(
              429,
              `this key's agents are at max_agents (${scope.key.max_agents})`,
              { "retry-after": "60" },
            );
          const wait = deps.createRetryAfter(scope.key.id);
          if (wait > 0)
            throw new HttpError(429, "too many creates", {
              "retry-after": String(wait),
            });
        }
        narrowed = (
          await deps.admitSpawn(
            ex,
            body,
            scope
              ? {
                  id: scope.key.id,
                  name: scope.key.name,
                  scope: scope.key.scope,
                }
              : null,
          )
        ).narrowed;
      };
      const turn = admissions.then(admit);
      admissions = turn.catch(() => {});
      await turn;
      const deadline = Date.now() + CREATE_WAIT_MS;
      for (;;) {
        const outcome = await deps.spawnOutcome(id);
        if (outcome?.status === "rejected") {
          await requireKeyLive();
          throw new HttpError(
            422,
            String(outcome.message ?? "create rejected"),
          );
        }
        const row =
          deps.load(id) === null
            ? undefined
            : rows(ex).find((a) => a.id === id);
        if (row) {
          await requireKeyLive();
          return jsonResponse({ agent: row, narrowed }, 201);
        }
        if (Date.now() >= deadline) {
          await requireKeyLive();
          return jsonResponse({ id, queued: true, narrowed }, 202);
        }
        await Bun.sleep(500);
      }
    }),
  );
}
