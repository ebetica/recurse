// Settings → Permissions (operator only; writes run under the storage lease):
// list the named sets, add or replace a custom one, remove it, choose the
// default. Agents edit the same file through recurse_settings.
import type { PermissionSets } from "../permissions";
import { requireOperator } from "./backend_keys";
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
    permissions: PermissionSets;
    mutate<T>(work: () => Promise<T>): Promise<T>;
  },
): void {
  const list = (): Promise<ApiReply<"GET /api/settings/permissions">> =>
    deps.permissions.list();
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
    requireOperator(ex);
    return state(ex);
  });
  router.api("POST /api/settings/permissions/set", async (ex) => {
    requireOperator(ex);
    const body = await apiBody(ex);
    return change(ex, () => deps.permissions.save(name(body.name), body.set));
  });
  router.api("POST /api/settings/permissions/delete", async (ex) => {
    requireOperator(ex);
    const body = await apiBody(ex);
    return change(ex, () => deps.permissions.remove(name(body.name)));
  });
  router.api("POST /api/settings/permissions/default", async (ex) => {
    requireOperator(ex);
    const body = await apiBody(ex);
    return change(ex, () => deps.permissions.setDefault(name(body.name)));
  });
}
