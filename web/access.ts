// Who uses this page: the owner or a share-link guest. The server inlines
// GET /api/access in the shell (src/web/static.ts), so the app knows before
// its first request. Modules call can() where they render or bind, and never
// create a control a guest can't use.
import type { ApiReply } from "../src/shared/api/index.js";

type Access = ApiReply<"GET /api/access">;
type Guest = Extract<Access, { role: "guest" }>;

function read(): Access | null {
  const text =
    typeof document === "undefined"
      ? null
      : document.getElementById("access")?.textContent;
  if (!text) return null;
  try {
    return JSON.parse(text) as Access | null;
  } catch {
    return null;
  }
}

const access = read();

/** The share-link guest using this page, or null for the owner. */
export const guest: Guest | null = access?.role === "guest" ? access : null;

/** Whose comments this page writes; the same id the server stores as their author. */
export const reader = guest ? `guest.${guest.id}` : "operator";

/** The name the signed-in person typed in this browser, now; another tab may change it. */
export function personName(): string | null {
  if (guest || typeof document === "undefined") return null;
  const value = /(?:^|; )recurse_name=([^;]+)/.exec(document.cookie ?? "")?.[1];
  try {
    return value ? decodeURIComponent(value) : null;
  } catch {
    return null;
  }
}

export const sharedArtifact = guest?.link.artifact;

/**
 * `operate`: owner-only work (Settings, agents, models, remotes, timing).
 * `message`: sending, uploads and edits, also on a guest's messaging link.
 */
export function can(feature: "operate" | "message"): boolean {
  if (!guest) return true;
  return feature === "message" && guest.link.can_message;
}

/** Replace the app with the page a guest sees once the link stops working. */
export function showLinkEnded(): void {
  const text = document.createElement("p");
  text.className = "guest-link-ended";
  text.textContent = "This link has expired or was revoked.";
  document.body.replaceChildren(text);
}
