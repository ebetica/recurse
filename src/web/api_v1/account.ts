// Access, model choices, updates and connections use the page's handlers.
import { HttpError, type Exchange, type Router } from "../router";
import { accountHandlers } from "./account_handlers";
import { registerProviders } from "./providers";

export interface AccountDeps {
  customProviders?(): Record<string, import("../../models").ProviderSpec>;
  revokeConnection(ex: Exchange): Promise<boolean>;
  requireMessagesAll(ex: Exchange, action: string): void;
}

export function registerAccount(router: Router, deps: AccountDeps) {
  const { register, twin, read } = accountHandlers(router);
  register("GET /api/v1/access", async (ex) => {
    const signIn = await read(ex, "GET /api/settings/sign-in");
    const factor = await read(ex, "GET /api/settings/two-factor");
    return { ...signIn, two_factor: factor.enabled };
  });
  register("PUT /api/v1/access/password", (ex) =>
    twin(ex, "POST /api/password"),
  );
  register("PUT /api/v1/access/two-factor", (ex) =>
    twin(ex, "POST /api/settings/two-factor"),
  );
  register("GET /api/v1/access/api-keys", async (ex) => ({
    api_keys: await read(ex, "GET /api/settings/api-keys"),
  }));
  register("POST /api/v1/access/api-keys", (ex) =>
    twin(ex, "POST /api/settings/api-keys"),
  );
  register("DELETE /api/v1/access/api-keys/{id}", (ex) =>
    twin(ex, "DELETE /api/settings/api-keys/{id}"),
  );
  register("GET /api/v1/access/share-links", async (ex) => ({
    share_links: await read(ex, "GET /api/settings/share-links"),
  }));
  register("POST /api/v1/access/share-links", (ex) =>
    twin(ex, "POST /api/settings/share-links"),
  );
  register("DELETE /api/v1/access/share-links/{id}", (ex) =>
    twin(ex, "DELETE /api/settings/share-links/{id}"),
  );
  register("GET /api/v1/access/connections", async (ex) => ({
    connections: await read(ex, "GET /api/backend-keys"),
  }));
  register("DELETE /api/v1/access/connections/{id}", async (ex) => {
    if (!(await deps.revokeConnection(ex)))
      throw new HttpError(404, "Connection not found");
    return { ok: true };
  });
  register("GET /api/v1/models", async (ex) => {
    const modelRequest = { ...ex, request: new Request(ex.request.url) };
    const catalog = await read(modelRequest, "GET /api/models");
    const list = await read(modelRequest, "GET /api/settings/model-list");
    return { ...list, default: catalog.default };
  });
  register("GET /api/v1/update", (ex) => twin(ex, "GET /api/settings/update"));
  register("POST /api/v1/update", (ex) => {
    deps.requireMessagesAll(ex, "Updating Recurse");
    return twin(ex, "POST /api/settings/update");
  });
  register("GET /api/v1/remotes", async (ex) => ({
    remotes: await read(ex, "GET /api/backends"),
  }));
  register("POST /api/v1/remotes", (ex) => twin(ex, "POST /api/backends"));
  register("POST /api/v1/remotes/{label}/sign-in", (ex) =>
    twin(ex, "POST /api/backends/{label}/sign-in"),
  );
  register("DELETE /api/v1/remotes/{label}", (ex) => {
    deps.requireMessagesAll(ex, "Disconnecting a remote");
    return twin(ex, "DELETE /api/backends/{label}");
  });
  register("POST /api/v1/remotes/{label}/sync", (ex, body) => {
    deps.requireMessagesAll(ex, "Syncing settings");
    return twin(
      ex,
      "preview" in body || "signature" in body
        ? "POST /api/backends/{label}/settings-sync"
        : "GET /api/backends/{label}/settings-sync",
    );
  });
  registerProviders(register, read, deps.customProviders);
}
