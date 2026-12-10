// Routes read the authentication method already selected by the middleware.
import type { ApiKey, GuestSession } from "../../auth";
import type { Exchange } from "../router";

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

/** The agent-tree API key that authenticated this request, if any. */
export function apiKeyOf(ex: Exchange): ApiKey | null {
  return authMethod(ex) === "api-key" ? (ex.state.api_key as ApiKey) : null;
}

interface Guest extends GuestSession {
  name: string;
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
 * Who sends a scoped caller's message (an API key or a share-link guest):
 * always service input, never the operator's. Null for other callers.
 */
export function scopedSender(
  ex: Exchange,
): { sender: string; senderTitle: string | null } | null {
  const key = apiKeyOf(ex);
  if (key) return { sender: `key.${key.name}`, senderTitle: null };
  const guest = guestOf(ex);
  if (guest)
    return {
      sender: `guest.${guest.guest_id}`,
      senderTitle: `${guest.name} (shared link "${guest.link.label}")`,
    };
  return null;
}
