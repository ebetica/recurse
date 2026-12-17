// Share links over HTTP (auth/share_links.ts): operator-only Settings routes,
// the public /shared/<id> page and its secret exchange (sets the guest
// cookie), and GET /api/access (operator or guest). The secret appears only in
// the create reply, a URL fragment and the exchange's POST body.
import { randomBytes } from "node:crypto";
import type { ApiReply, ShareLinkRow } from "../shared/api/index";
import {
  GUEST_COOKIE,
  linkLive,
  guestUnsafeReason,
  SHARE_LINK_DAYS,
  validShareLinkLabel,
  type ShareLink,
  type ShareLinks,
} from "../auth";
import * as artifacts from "../artifacts";
import { requireOperator } from "./backend_keys";
import { guestOf, jsonDictBody } from "./request";
import {
  clearGuestCookie,
  GUEST_LINK_INVALID,
  htmlResponse,
  isOperator,
  secureCookie,
  throttleKey,
  type LoginThrottle,
} from "./request_auth";
import { HttpError, jsonResponse, type Exchange, type Router } from "./router";

type Load = (id: string) => Record<string, unknown> | null;

interface ShareLinkDeps {
  links: ShareLinks;
  artifacts: artifacts.ArtifactContext;
  load: Load;
  /** Whether safety review is off for this agent. */
  safetyOff: (id: string) => boolean;
  /** Failed exchanges per client; separate from the password sign-in's. */
  throttle: LoginThrottle;
}

const PAGE = (nonce: string) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer"><title>Shared link</title></head>
<body><p id="status">Opening the shared link…</p>
<script nonce="${nonce}">
const secret = location.hash.slice(1);
history.replaceState(null, "", location.pathname + location.search);
const status = document.getElementById("status");
fetch(location.pathname + "/session", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ secret, target: location.search.slice(1) }),
})
  .then(async (reply) => {
    const body = await reply.json().catch(() => ({}));
    if (reply.ok && typeof body.open === "string") location.replace(body.open);
    else status.textContent = body.detail || ${JSON.stringify(GUEST_LINK_INVALID)};
  })
  .catch(() => (status.textContent = "Could not reach the server."));
</script></body></html>
`;

/** Whether the browser is the operator or a guest, as GET /api/access says. */
export function accessOf(ex: Exchange): ApiReply<"GET /api/access"> | null {
  if (isOperator(ex)) return { role: "operator" };
  const guest = guestOf(ex);
  if (guest === null) return null;
  const { link } = guest;
  return {
    role: "guest",
    name: guest.name,
    link: {
      label: link.scope.artifact?.title ?? link.label,
      kind: "tree",
      root: link.scope.agents,
      artifact: link.scope.artifact?.id,
      version: link.scope.artifact?.version,
      can_message: link.can_message,
      expires: link.expires,
    },
  };
}

export function registerShareLinkRoutes(
  router: Router,
  deps: ShareLinkDeps,
): void {
  const row = (link: ShareLink): ShareLinkRow => {
    const root = deps.load(link.scope.agents);
    return {
      id: link.id,
      label: link.label,
      kind: "tree",
      artifact: link.scope.artifact?.id,
      version: link.scope.artifact?.version,
      agent: {
        id: link.scope.agents,
        title: typeof root?.title === "string" ? root.title : null,
        exists: root !== null && root.created === link.scope.root_created,
      },
      can_message: link.can_message,
      expires: link.expires,
      live: linkLive(link, deps.load, Date.now() / 1000),
      created: link.created,
      last_used: link.last_used,
    };
  };
  // A link's query may name an Artifact (artifact, page, section); the address
  // opened is always a same-origin fragment under the link's own root agent.
  const open = (link: ShareLink, target: unknown) => {
    const params = new URLSearchParams({ agent: link.scope.agents });
    const asked = new URLSearchParams(
      typeof target === "string" && target.length <= 2048 ? target : "",
    );
    const artifact = asked.get("artifact") ?? link.scope.artifact?.id;
    if (artifact && /^[A-Za-z0-9][A-Za-z0-9_-]{0,159}$/.test(artifact)) {
      params.set("artifact", artifact);
      for (const key of ["page", "section"]) {
        const value = asked.get(key);
        if (value !== null && value.length <= 512) params.set(key, value);
      }
      params.set("view", "artifact");
      if (link.scope.artifact)
        params.set("version", link.scope.artifact.version);
    }
    return `/#${params}`;
  };

  router.api("GET /api/settings/share-links", async (ex) => {
    requireOperator(ex);
    return (await deps.links.list()).map(row);
  });
  router.api("POST /api/settings/share-links", async (ex) => {
    requireOperator(ex);
    const body = await jsonDictBody(ex);
    if (!validShareLinkLabel(body.label))
      throw new HttpError(
        422,
        "labels are 1-64 characters without control characters or surrounding spaces",
      );
    const days = body.expires_days === undefined ? 7 : body.expires_days;
    if (!(SHARE_LINK_DAYS as readonly unknown[]).includes(days))
      throw new HttpError(422, "expires_days must be 1, 7, 30 or null");
    const canMessage = body.can_message ?? false;
    if (typeof canMessage !== "boolean")
      throw new HttpError(422, "can_message must be true or false");
    const id = typeof body.agent === "string" ? body.agent : "";
    const conv = id ? deps.load(id) : null;
    if (conv === null || typeof conv.created !== "number")
      throw new HttpError(404, "agent not found");
    const { artifact, version } = body;
    const scope: ShareLink["scope"] = {
      agents: id,
      root_created: conv.created,
    };
    if (artifact !== undefined || version !== undefined) {
      if (
        canMessage ||
        typeof version !== "string" ||
        !/^[a-f0-9]{40}$/.test(version) ||
        typeof artifact !== "string" ||
        !/^[A-Za-z0-9][A-Za-z0-9_-]{0,159}$/.test(artifact)
      )
        throw new HttpError(422, "Expected one read-only Artifact");
      try {
        const { title } = await artifacts.get(deps.artifacts, id, artifact, {
          version,
        });
        scope.artifact = { id: artifact, version, title };
      } catch (error) {
        if (
          error instanceof artifacts.ArtifactNotFound ||
          error instanceof artifacts.ArtifactInvalid
        )
          throw new HttpError(404, "Artifact not found");
        throw error;
      }
    }
    if (conv.status === "deleting" || conv.reap_deferred)
      throw new HttpError(422, "this agent is being deleted");
    if (canMessage) {
      const unsafe = guestUnsafeReason(conv.permissions);
      if (unsafe !== null) throw new HttpError(422, unsafe);
      if (deps.safetyOff(id))
        throw new HttpError(
          422,
          "safety review is off for this agent; turn it on to let visitors message",
        );
    }
    const now = Date.now() / 1000;
    try {
      const { link, secret } = await deps.links.mint(
        body.label,
        scope,
        canMessage,
        days === null ? null : now + (days as number) * 86400,
      );
      return { ...row(link), path: `/shared/${link.id}#${secret}` };
    } catch (error) {
      if (error instanceof RangeError) throw new HttpError(409, error.message);
      throw error;
    }
  });
  router.api("DELETE /api/settings/share-links/{id}", async (ex) => {
    requireOperator(ex);
    if (!(await deps.links.revoke(ex.params.id!)))
      throw new HttpError(404, "share link not found");
    return { ok: true };
  });

  router.api("GET /api/access", async (ex) => {
    const access = accessOf(ex);
    if (access === null) throw new HttpError(403, "not signed in");
    return access;
  });

  // Invariant: the page is the same bytes (but the nonce) for every id, so it
  // says nothing about whether a link exists.
  router.get("/shared/{link}", async () => {
    const nonce = randomBytes(16).toString("base64");
    return htmlResponse(PAGE(nonce), 200, {
      "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
      "referrer-policy": "no-referrer",
      "cache-control": "no-store",
      "x-frame-options": "DENY",
    });
  });

  router.post("/shared/{link}/session", async (ex) => {
    // Invariant: request auth already refused a cross-site Origin; a guest
    // cookie is only ever set in reply to a same-site JSON POST.
    if (!ex.request.headers.get("origin"))
      throw new HttpError(403, "cross-site request blocked");
    const type = (ex.request.headers.get("content-type") ?? "")
      .split(";")[0]!
      .trim()
      .toLowerCase();
    if (type !== "application/json")
      throw new HttpError(415, "send the secret as application/json");
    const client = throttleKey(ex);
    const wait = deps.throttle.retryAfter(client);
    if (wait > 0)
      return jsonResponse({ detail: "too many attempts" }, 429, {
        "retry-after": String(Math.trunc(wait) + 1),
      });
    const body = await jsonDictBody(ex);
    const secret = typeof body.secret === "string" ? body.secret : "";
    const now = Date.now() / 1000;
    const link = await deps.links.exchange(ex.params.link!, secret);
    if (link === null || !linkLive(link, deps.load, now)) {
      deps.throttle.recordFail(client);
      return jsonResponse(
        { detail: GUEST_LINK_INVALID, code: "guest_link_invalid" },
        404,
        { "cache-control": "no-store" },
      );
    }
    deps.throttle.recordSuccess(client);
    const secure = secureCookie(ex);
    if (isOperator(ex)) {
      const reply = jsonResponse(
        { role: "operator", open: open(link, body.target) },
        200,
        {
          "cache-control": "no-store",
        },
      );
      reply.headers.append("set-cookie", clearGuestCookie(secure));
      return reply;
    }
    const current = guestOf(ex);
    const guestId =
      current?.link.id === link.id
        ? current.guest_id
        : randomBytes(8).toString("hex");
    const { value, maxAge } = await deps.links.cookie(link, guestId, now);
    return jsonResponse({ role: "guest", open: open(link, body.target) }, 200, {
      "cache-control": "no-store",
      "set-cookie": `${GUEST_COOKIE}=${value}; HttpOnly; Max-Age=${maxAge}; Path=/; SameSite=lax${secure ? "; Secure" : ""}`,
    });
  });
}
