// Agents request/list connections, never supply credentials or contact URLs.
// Only owner sessions sign in. Listing probes stale
// connections in the background; remotes reach /api/remote-events only with
// a callback token.
import { isV1Command } from "./route_audience";
import { authMethod, callerAgent, isOwner } from "./request_auth";
import type { ConnectedBackends } from "../backends/connected";
import { apiBody, jsonDictBody } from "./request";
import { HttpError, jsonResponse, type Router, type Exchange } from "./router";

/** A live local agent, proved by its per-agent token. */
export function requireLocalAgent(
  ex: Exchange,
  agents: { title(cid: string): string | undefined },
): string {
  const cid = callerAgent(ex);
  if (authMethod(ex) !== "loopback" || !cid || agents.title(cid) === undefined)
    throw new HttpError(403, "local agent required");
  return cid;
}

export function requireBackendOwner(ex: Exchange): void {
  if (
    ex.request.headers.has("x-loopback-token") ||
    ex.request.headers.has("authorization") ||
    !isOwner(ex)
  )
    throw new HttpError(403, "instance owner session required");
}

export function requireRemoteCaller(ex: Exchange) {
  if (!isV1Command(ex)) requireBackendOwner(ex);
}

export function registerBackendRoutes(
  router: Router,
  store: ConnectedBackends,
  agents: {
    title: (cid: string) => string | undefined;
    deliverPlatformNote: (
      cid: string,
      text: string,
      options?: { startTurn?: boolean },
    ) => Promise<unknown>;
  } = { title: () => undefined, deliverPlatformNote: async () => {} },
): void {
  const requester = (ex: Exchange) => {
    const cid = callerAgent(ex);
    return authMethod(ex) === "loopback" &&
      cid &&
      agents.title(cid) !== undefined
      ? cid
      : null;
  };
  const requireOwner = requireBackendOwner;
  router.api("GET /api/backends", async (ex) => {
    if (!requester(ex)) requireRemoteCaller(ex);
    return store.listForAgents(agents.title);
  });
  router.api("POST /api/backends", async (ex) => {
    const cid = requester(ex);
    if (!cid) requireOwner(ex);
    let body: Record<string, unknown>;
    try {
      body = await jsonDictBody(ex);
    } catch {
      throw new HttpError(400, "invalid JSON body");
    }
    const requestedBy =
      cid ??
      (ex.path === "/api/v1/remotes" && typeof body.requested_by === "string"
        ? body.requested_by
        : null);
    if (requestedBy) {
      if ("password" in body || "code" in body)
        throw new HttpError(403, "agents cannot supply passwords");
      await store.request(body.label, body.url, requestedBy);
    } else await store.connect(body.label, body.url, body.password, body.code);
    return { ok: true };
  });
  router.api("POST /api/backends/{label}/sign-in", async (ex) => {
    requireOwner(ex);
    const body = await apiBody(ex);
    const label = ex.params.label!;
    const cid = store
      .list()
      .find(
        (row) => row.label === label && row.state === "pending",
      )?.requested_by;
    // Invariant: Only a successful sign-in wakes the requester (it may be
    // waiting to use the backend); each failed retry waits for its next turn.
    let text = `Backend ${label} is now connected`;
    let startTurn = true;
    try {
      await store.signIn(label, body.url, body.password, body.code);
    } catch (error) {
      startTurn = false;
      text = `Signing in to backend ${label} failed: ${error instanceof HttpError ? error.message : "Sign-in failed"}`;
      throw error;
    } finally {
      if (cid && agents.title(cid) !== undefined)
        await agents
          .deliverPlatformNote(cid, text, { startTurn })
          .catch(() => {});
    }
    return { ok: true };
  });
  router.post("/api/remote-events", async (ex) => {
    const label = ex.state.remote_event_label;
    if (authMethod(ex) !== "remote-callback" || typeof label !== "string")
      throw new HttpError(403, "remote callback token required");
    const { type } = await jsonDictBody(ex);
    if (type !== "relay" && type !== "test")
      throw new HttpError(422, "unknown remote event");
    store.remoteEvent(label, type);
    return jsonResponse({ ok: true });
  });
  router.api("DELETE /api/backends/{label}", async (ex) => {
    requireRemoteCaller(ex);
    return { ok: true, warning: await store.disconnect(ex.params.label!) };
  });
}
