// Agent lifecycle and inspector routes use the same operations as the page.
import { Value } from "typebox/value";
import type { AgentTree } from "../../agents/agent_tree";
import type { ApiKey, ApiReply } from "../../shared/api";
import { apiSchema, type AgentStatus } from "../../shared/api_v1_schema";
import type { registerConversationRoutes } from "../conversations";
import { jsonDictBody } from "../request";
import { HttpError, type Router, type Exchange, type Handler } from "../router";
import type { registerSideRoutes } from "../side_conversations";
import { endpoint } from "./endpoint";
import { jsonResponse, type ApiExchange, type ApiResult } from "../router";

export function v1<K extends ApiKey>(
  handler: (ex: ApiExchange<K>) => Promise<ApiReply<K> | Response>,
  status = 200,
): (ex: ApiExchange<K>) => Promise<ApiResult<K>> {
  const wrapped = endpoint(async (ex) => {
    const reply = await handler(ex);
    return reply instanceof Response ? reply : jsonResponse(reply, status);
  });
  return (ex) => wrapped(ex) as Promise<ApiResult<K>>;
}

export interface AgentDeps {
  conversationRoutes: ReturnType<typeof registerConversationRoutes>;
  sideRoutes: ReturnType<typeof registerSideRoutes>;
  agentTree: Pick<
    AgentTree,
    "withAgentPatch" | "reparentError" | "changePermissions"
  >;
  load(id: string): Record<string, unknown> | null;
  requireReady(): void;
  stop(id: string, run?: string): Promise<boolean>;
  searchMessages: Handler;
  restore(
    id: string,
    parent: string | null,
    ex: Exchange,
  ): Promise<Record<string, unknown> | null>;
}

export function registerAgentRoutes(
  router: Router,
  services: AgentDeps,
  lookup: (ex: Exchange, id: string) => AgentStatus | undefined,
) {
  const {
    agentTree,
    load,
    conversationRoutes: { patch, reads, remove, clear, act, readAgent, owner },
  } = services;
  router.api(
    "PATCH /api/v1/agents/{id}",
    v1(async (ex) => {
      const body = await jsonDictBody(ex);
      return patch(ex, act(ex), body, agentTree);
    }),
  );
  router.api(
    "DELETE /api/v1/agents/{id}",
    v1(async (ex) => {
      const id = act(ex);
      await remove(ex, id);
      return { id, deleting: true as const };
    }, 202),
  );
  router.api(
    "POST /api/v1/agents/{id}/restore",
    v1(async (ex) => {
      services.requireReady();
      const body = (await jsonDictBody(ex, false)) ?? {};
      if (
        !Value.Check(
          apiSchema.routes["POST /api/v1/agents/{id}/restore"].request,
          body,
        )
      )
        throw new HttpError(422, "invalid parent");
      if (body.parent && !load(body.parent))
        throw new HttpError(404, "parent agent not found");
      const restored = await services.restore(
        ex.params.id!,
        body.parent ?? null,
        ex,
      );
      const agent = restored && lookup(ex, String(restored.id));
      if (!agent) throw new HttpError(404, "agent not found");
      return { agent };
    }),
  );
  router.api(
    "POST /api/v1/agents/{id}/stop",
    v1(async (ex) => {
      const id = act(ex);
      const body = (await jsonDictBody(ex, false)) ?? {};
      if (
        !Value.Check(
          apiSchema.routes["POST /api/v1/agents/{id}/stop"].request,
          body,
        )
      )
        throw new HttpError(422, "invalid stop request");
      return { id, stopped: await services.stop(id, body.run_id) };
    }),
  );
  router.api(
    "POST /api/v1/agents/{id}/clear",
    v1(async (ex) => {
      const result = await clear(ex, act(ex));
      return { ...result, action: "clear" as const };
    }),
  );
  router.api(
    "POST /api/v1/agents/{id}/side-conversations",
    v1(async (ex) => {
      const id = act(ex);
      return services.sideRoutes.side(
        ex,
        id,
        (await jsonDictBody(ex, false)) ?? {},
      );
    }, 201),
  );
  router.api(
    "POST /api/v1/agents/{id}/promote",
    v1(async (ex) => services.sideRoutes.promote(ex, act(ex)), 202),
  );
  router.api(
    "GET /api/v1/agents/{id}/prompt",
    v1(async (ex) => {
      const id = readAgent(ex);
      const offset = ex.url.searchParams.get("offset");
      if (
        offset !== null &&
        (!/^\d+$/.test(offset) || !Number.isSafeInteger(Number(offset)))
      )
        throw new HttpError(422, "invalid offset");
      const prompt =
        offset === null
          ? await reads.readBasePrompt(id, owner(ex))
          : await reads.readTurnPrompt(id, Number(offset));
      if (!prompt) throw new HttpError(404, "prompt not found");
      return prompt as { system: string };
    }),
  );
  router.api(
    "GET /api/v1/agents/{id}/usage",
    v1(async (ex) => {
      const id = readAgent(ex);
      const context = await reads.readContextUsage(id);
      const tokens = reads.readTokenUsage(id);
      if (!context || !tokens) throw new HttpError(404, "usage not found");
      return {
        context:
          context as ApiReply<"GET /api/v1/agents/{id}/usage">["context"],
        tokens,
      };
    }),
  );
  router.api("GET /api/v1/search", v1(services.searchMessages), {
    longRunning: true,
  });
}
