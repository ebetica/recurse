// Settings → Permissions (owner only; writes run under the storage lease):
// list the named sets, add or replace a custom one, remove it, choose the
// default. Agents edit the same file through recurse_settings. Also taking a
// permission from one agent.
import type { AgentTree } from "../agents/agent_tree";
import type { ConversationStore } from "../agents/storage/conversation_store";
import type { Config } from "../config";
import {
  checkLimits,
  rowPermissions,
  takeBack,
  validSet,
} from "../permissions";
import { requireOwner } from "./backend_keys";
import { agentMarked, isOwner } from "./request_auth";
import type { ApiKey, ApiReply } from "../shared/api/index";
import { apiBody } from "./request";
import {
  HttpError,
  jsonResponse,
  sendReply,
  type ApiExchange,
  type Router,
} from "./router";

type PermissionsKey = Extract<
  ApiKey,
  `${string} /api/settings/permissions${string}`
>;

export function registerPermissionsRoutes(
  router: Router,
  deps: {
    config: Config;
    conversations: Pick<ConversationStore, "metadataSnapshot">;
    tree: Pick<AgentTree, "changePermissions">;
    mutate<T>(work: () => Promise<T>): Promise<T>;
  },
): void {
  const { permissions } = deps.config;
  const list = async (): Promise<ApiReply<"GET /api/settings/permissions">> =>
    permissions.list();
  const state = async <K extends PermissionsKey>(ex: ApiExchange<K>) =>
    sendReply(ex, (await list()) as ApiReply<K>, (data) =>
      jsonResponse(data, 200, { "cache-control": "no-store" }),
    );
  const name = (value: unknown) => {
    if (typeof value !== "string" || !value)
      throw new HttpError(422, "Name a permission set.");
    return value;
  };
  const change = async <K extends PermissionsKey>(
    ex: ApiExchange<K>,
    work: () => Promise<void>,
  ) => {
    try {
      await deps.mutate(work);
    } catch (error) {
      if (error instanceof Error && error.name === "ValueError")
        throw new HttpError(422, error.message);
      throw error;
    }
    return state(ex);
  };
  router.api("GET /api/settings/permissions", async (ex) => {
    requireOwner(ex);
    return state(ex);
  });
  router.api("POST /api/settings/permissions/set", async (ex) => {
    requireOwner(ex);
    const body = await apiBody(ex);
    const set = name(body.name);
    return change(ex, async () => {
      await checkLimits(deps.config, validSet(body.set, `set ${set}`));
      await permissions.save(set, body.set);
    });
  });
  router.api("POST /api/settings/permissions/delete", async (ex) => {
    requireOwner(ex);
    const body = await apiBody(ex);
    return change(ex, () => permissions.remove(name(body.name)));
  });
  router.api("POST /api/settings/permissions/default", async (ex) => {
    requireOwner(ex);
    const body = await apiBody(ex);
    return change(ex, () => permissions.setDefault(name(body.name)));
  });
  router.api("POST /api/conversations/{cid}/remove-permission", async (ex) => {
    if (!isOwner(ex, { allowBackendKey: true }) || agentMarked(ex))
      throw new HttpError(
        403,
        "only the owner can change an agent's permissions",
      );
    const { field, entry } = await apiBody(ex);
    if (
      (field !== "tools" &&
        field !== "environments" &&
        field !== "folders" &&
        field !== "messages" &&
        field !== "websites") ||
      (entry !== undefined && typeof entry !== "string")
    )
      throw new HttpError(422, "name a field of the set and its entry");
    const cid = ex.params.cid!;
    const stored = () =>
      deps.conversations.metadataSnapshot(cid, ["permissions"]);
    if (!stored()) throw new HttpError(404);
    await deps.tree.changePermissions(cid, (set) =>
      takeBack(set, field, entry),
    );
    return { permissions: rowPermissions(stored()?.permissions) };
  });
}
