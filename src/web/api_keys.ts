// Operator-only Settings routes for agent-tree API keys (auth/api_keys.ts).
// Minting pins a key to a top-level agent whose set limits messages to its
// family or tree and allows no remote subagents (the agents route lists those),
// so a key's agents cannot reach further. The secret is returned once.
import type { ApiKeyRow } from "../shared/api/index";
import {
  inertReason,
  validApiKeyName,
  validMaxAgents,
  type ApiKeys,
} from "../auth";
import { requireOperator } from "./backend_keys";
import { jsonDictBody } from "./request";
import { HttpError, type Router } from "./router";

type Load = (id: string) => Record<string, unknown> | null;
type Conv = Record<string, unknown>;

export function registerApiKeyRoutes(
  router: Router,
  deps: { apiKeys: ApiKeys; load: Load; all: () => Conv[] },
): void {
  const agentOf = (id: string, created: number) => {
    const conv = deps.load(id);
    return {
      id,
      title: typeof conv?.title === "string" ? conv.title : null,
      exists: conv !== null && conv.created === created,
    };
  };
  router.api("GET /api/settings/api-keys", async (ex) => {
    requireOperator(ex);
    return (await deps.apiKeys.list()).map(
      (key): ApiKeyRow => ({
        id: key.id,
        name: key.name,
        agent: agentOf(key.scope.agents, key.scope.root_created),
        inert: inertReason(key.scope, deps.load),
        max_agents: key.max_agents,
        created: key.created,
        last_used: key.last_used,
        last_client: key.last_client,
      }),
    );
  });
  router.api("GET /api/settings/api-keys/agents", async (ex) => {
    requireOperator(ex);
    return deps
      .all()
      .filter(
        (conv) =>
          typeof conv.id === "string" &&
          !conv.parent &&
          typeof conv.created === "number" &&
          inertReason(
            { agents: conv.id, root_created: conv.created },
            deps.load,
          ) === null,
      )
      .map((conv) => ({
        id: conv.id as string,
        title: typeof conv.title === "string" ? conv.title : null,
      }));
  });
  router.api("POST /api/settings/api-keys", async (ex) => {
    requireOperator(ex);
    const body = await jsonDictBody(ex);
    if (!validApiKeyName(body.name))
      throw new HttpError(
        422,
        "names are 1-32 letters, digits, '.', '_' or '-'",
      );
    const maxAgents = body.max_agents ?? 50;
    if (!validMaxAgents(maxAgents))
      throw new HttpError(422, "max_agents must be an integer 1-1000");
    const id = typeof body.agent === "string" ? body.agent : "";
    const conv = id ? deps.load(id) : null;
    if (conv === null || typeof conv.created !== "number")
      throw new HttpError(404, "agent not found");
    const scope = { agents: id, root_created: conv.created };
    const inert = inertReason(scope, deps.load);
    if (inert !== null) throw new HttpError(422, inert);
    try {
      const minted = await deps.apiKeys.mint(body.name, scope, maxAgents);
      return {
        ...minted,
        agent: agentOf(id, conv.created),
        max_agents: maxAgents,
      };
    } catch (error) {
      if (error instanceof RangeError) throw new HttpError(409, error.message);
      throw error;
    }
  });
  router.api("DELETE /api/settings/api-keys/{id}", async (ex) => {
    requireOperator(ex);
    if (!(await deps.apiKeys.revoke(ex.params.id!)))
      throw new HttpError(404, "API key not found");
    return { ok: true };
  });
}
