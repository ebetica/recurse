// Minting shares login's throttle/delay; only owner sessions manage keys.
// Malformed mint bodies never echo input, which may contain a password.
import type { BackendKeys } from "../auth/backend_keys";
import type { HomeCallbacks } from "../backends/home_callbacks";
import type { LoginDeps } from "./login";
import { jsonDictBody } from "./request";
import { validBackendKeyName } from "../auth/backend_keys";
import { keyedLabel } from "../shared/backend_label";
import {
  authMethod,
  throttleKey,
  isOwner,
  LOGIN_PASSWORD_MAX_CHARS,
} from "./request_auth";
import { HttpError, jsonResponse, type Router, type Exchange } from "./router";

/** Refuse anything but an owner session (cookie, sign-in proxy or local). */
export function requireOwner(ex: Exchange): void {
  if (!isOwner(ex)) throw new HttpError(403, "instance owner session required");
}

export function registerBackendKeyRoutes(
  router: Router,
  deps: LoginDeps & { backendKeys: BackendKeys; homeCallbacks?: HomeCallbacks },
) {
  const { owner, throttle, backendKeys, homeCallbacks } = deps;
  router.post("/api/backend-keys", async (ex) => {
    let body: Record<string, unknown>;
    try {
      body = await jsonDictBody(ex);
    } catch (error) {
      throw new HttpError(
        error instanceof HttpError ? error.status : 400,
        "invalid JSON body",
      );
    }
    if (!(await owner.enabled()))
      throw new HttpError(
        422,
        "this backend has no password; connect without a key",
      );
    const ip = throttleKey(ex);
    const checkThrottle = () => {
      const wait = throttle.retryAfter(ip);
      if (wait > 0)
        throw new HttpError(429, "too many attempts", {
          "retry-after": String(Math.trunc(wait) + 1),
        });
    };
    checkThrottle();
    await (deps.sleep ?? ((seconds) => Bun.sleep(seconds * 1000)))(0.5);
    return owner.withPasswordLock(async () => {
      checkThrottle();
      const twoFactor = await owner.twoFactorEnabled();
      if (
        typeof body.password !== "string" ||
        [...body.password].length > LOGIN_PASSWORD_MAX_CHARS ||
        (twoFactor &&
          body.code !== undefined &&
          (typeof body.code !== "string" || body.code.length > 64)) ||
        !(await owner.verifySignIn(
          body.password as string,
          twoFactor && typeof body.code === "string" ? body.code : "",
        ))
      ) {
        throttle.recordFail(ip);
        return jsonResponse(
          {
            detail: twoFactor ? "wrong password or code" : "wrong password",
            ...(twoFactor && !body.code ? { code_required: true } : {}),
          },
          401,
        );
      }
      throttle.recordSuccess(ip);
      if (!validBackendKeyName(body.name))
        throw new HttpError(422, "invalid backend key name");
      return jsonResponse(await backendKeys.mint(body.name));
    });
  });
  router.api("GET /api/backend-keys", async (ex) => {
    requireOwner(ex);
    const urls = new Map(
      ((await homeCallbacks?.homes()) ?? []).map((h) => [h.id, h.url]),
    );
    return (await backendKeys.list()).map((key) => ({
      ...key,
      url: urls.get(key.id) ?? null,
      label: keyedLabel(key.name, key.id),
    }));
  });
  router.delete("/api/backend-keys/self", async (ex) => {
    if (
      authMethod(ex) !== "backend-key" ||
      typeof ex.state.backend_key_id !== "string"
    )
      throw new HttpError(403, "backend key required");
    await backendKeys.revoke(ex.state.backend_key_id);
    return jsonResponse({ ok: true });
  });
  router.put("/api/backend-keys/self/callback", async (ex) => {
    if (
      authMethod(ex) !== "backend-key" ||
      typeof ex.state.backend_key_id !== "string" ||
      !homeCallbacks
    )
      throw new HttpError(403, "backend key required");
    await homeCallbacks.register(
      ex.state.backend_key_id,
      await jsonDictBody(ex),
    );
    return jsonResponse({ ok: true });
  });
  const revokeConnection = (ex: Exchange) => {
    requireOwner(ex);
    return backendKeys.revoke(ex.params.id!);
  };
  router.api("DELETE /api/backend-keys/{id}", async (ex) => {
    await revokeConnection(ex);
    return { ok: true };
  });
  return revokeConnection;
}
