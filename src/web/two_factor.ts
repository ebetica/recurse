// Operator-only setup is session-bound and expires in ten minutes.
// Only setup returns a secret; confirmation returns recovery codes once.
// Factor changes share the password/key lock and reissue the caller cookie.
import { sessionFingerprint } from "../auth/session";
import { requireBackendOperator } from "./backends";
import { secureCookie, sessionCookieHeader, type LoginDeps } from "./login";
import type { ApiReply } from "../shared/api/index";
import { apiBody } from "./request";
import {
  throttleKey,
  requireCurrentSession,
  sessionCookie,
  LOGIN_PASSWORD_MAX_CHARS,
} from "./request_auth";
import { HttpError, jsonResponse, sendReply, type Router } from "./router";

export function registerTwoFactorRoutes(router: Router, deps: LoginDeps): void {
  const { operator, throttle } = deps;
  router.api("GET /api/settings/two-factor", async (ex) => {
    requireBackendOperator(ex);
    return sendReply(
      ex,
      { enabled: await operator.twoFactorEnabled() },
      (data) => jsonResponse(data, 200, { "cache-control": "no-store" }),
    );
  });
  router.api("POST /api/settings/two-factor", async (ex) => {
    requireBackendOperator(ex);
    const body = await apiBody(ex);
    if (
      typeof body.action !== "string" ||
      !["setup", "enable", "disable"].includes(body.action)
    )
      throw new HttpError(422, "invalid action");
    const ip = throttleKey(ex);
    const change = async () => {
      await requireCurrentSession(ex, operator);
      const wait = throttle.retryAfter(ip);
      if (wait > 0)
        throw new HttpError(429, "Too many attempts. Try again later.", {
          "retry-after": String(Math.trunc(wait) + 1),
        });
      const password = typeof body.password === "string" ? body.password : "";
      const code = typeof body.code === "string" ? body.code : "";
      if (password.length > LOGIN_PASSWORD_MAX_CHARS || code.length > 64)
        throw new HttpError(422, "Password or code is too long");
      const binding = sessionFingerprint(sessionCookie(ex) ?? "operator")!;
      let result: ApiReply<"POST /api/settings/two-factor"> | null = null;
      if (body.action === "setup")
        result = await operator.beginTwoFactor(password, binding);
      else if (body.action === "enable") {
        const codes = await operator.enableTwoFactor(password, code, binding);
        if (codes) result = { enabled: true, recovery_codes: codes };
      } else if (await operator.disableTwoFactor(password, code))
        result = { enabled: false };
      if (!result) {
        throttle.recordFail(ip);
        throw new HttpError(
          400,
          "Password or code is incorrect, or setup has expired",
        );
      }
      throttle.recordSuccess(ip);
      const response = sendReply(ex, result, (data) =>
        jsonResponse(data, 200, { "cache-control": "no-store" }),
      );
      if (body.action !== "setup")
        response.headers.set(
          "set-cookie",
          sessionCookieHeader(await operator.makeToken(), secureCookie(ex)),
        );
      return response;
    };
    return operator.withPasswordLock(change);
  });
}
