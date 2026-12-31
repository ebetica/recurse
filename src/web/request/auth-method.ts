// Routes read the authentication method already selected by the middleware.
import type { ApiKey, GuestSession } from "../../auth";
import { HttpError, type Exchange } from "../router";

type AuthMethod =
  | "api-key"
  | "guest"
  | "backend-key"
  | "remote-callback"
  | "service"
  | "cookie"
  | "loopback"
  | "local";

/** The request's authentication method; routes read it only through here. */
export function authMethod(ex: Exchange): AuthMethod | undefined {
  return ex.state.auth_method as AuthMethod | undefined;
}

/**
 * The local agent making this request, proved by its per-agent token
 * (auth/agent_token.ts); never read from the `x-recurse-agent` header.
 */
export function callerAgent(ex: Exchange): string | null {
  return typeof ex.state.agent === "string" ? ex.state.agent : null;
}

export function pluginState() {
  return { auth_method: "local" };
}

export function callerPlugin(ex: Exchange): string | null {
  if (!["local", "cookie", "proxy"].includes(String(ex.state.auth_method)))
    return null;
  const name = ex.request.headers.get("x-recurse-plugin");
  return name && /^[a-z][a-z0-9-]*$/.test(name) ? `plugin.${name}` : null;
}

/** The agent-tree API key that authenticated this request, if any. */
export function apiKeyOf(ex: Exchange): ApiKey | null {
  return authMethod(ex) === "api-key" ? (ex.state.api_key as ApiKey) : null;
}

interface Guest extends GuestSession {
  name: string;
  /** The sign-in proxy's login, when one names this guest. */
  login: string | null;
  /** Whether the link still works and still reaches `cid` (null: the link only). */
  recheck(cid: string | null): Promise<boolean>;
}

/** A guest's live stream ends within a minute, or when its link expires. */
export function guestStreamMs(guest: Guest, now = Date.now() / 1000): number {
  const left = guest.link.expires === null ? 60 : guest.link.expires - now;
  return Math.max(1, Math.floor(Math.min(60, left) * 1000));
}

/** The share-link guest making this request, if any. */
export function guestOf(ex: Exchange): Guest | null {
  return authMethod(ex) === "guest" ? (ex.state.guest as Guest) : null;
}

/**
 * Refuse a request from a page whose browser has since signed in as someone else. `reader` is who
 * the page belongs to: "operator" or "guest.<id>".
 */
export function expectReader(ex: Exchange, reader: unknown): void {
  const guest = guestOf(ex);
  const now = guest ? `guest.${guest.guest_id}` : "operator";
  if ((reader ?? now) !== now)
    throw new HttpError(412, "this browser is now signed in as someone else");
}

/**
 * Who sends a scoped caller's message (an API key or a share-link guest):
 * always service input, never the owner's. Null for other callers.
 */
export function scopedSender(
  ex: Exchange,
): { sender: string; senderTitle: string | null } | null {
  const plugin = callerPlugin(ex);
  if (plugin) return { sender: plugin, senderTitle: null };
  const key = apiKeyOf(ex);
  if (key) return { sender: `key.${key.name}`, senderTitle: null };
  const guest = guestOf(ex);
  if (guest)
    return {
      sender: `guest.${guest.guest_id}`,
      senderTitle: `${guest.name} (${guest.login !== null && guest.login !== guest.name ? `${guest.login}, ` : ""}shared link "${guest.link.label}")`,
    };
  return null;
}
