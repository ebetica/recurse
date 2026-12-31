// Base share-link policy: subtree reads and messaging-link writes. Plugins can
// change it, but only after authentication. Request auth applies the selected
// scope and checks the named agent before any handler runs.

import type { ShareLink } from "../auth";
import { isGuestPermission, type GuestPermission } from "../plugin";
import type { Points } from "../shared/extension_points";

/** The share-link pages themselves; public, and they read a guest cookie. */
export const sharedLinkPath = (path: string): boolean =>
  /^\/shared\/[^/]+(?:\/session)?$/.test(path);

type GuestScope = "none" | "cid" | "agent" | "owner";

const CID = "/api/conversations/([^/]+)";
type Write = "json" | "any";
type Route = [readonly string[], RegExp, GuestScope, Write?];
const ROUTES: readonly Route[] = [
  [["GET"], /^\/$/, "none"],
  [["GET"], /^\/static\/.+$/, "none"],
  [["GET"], /^\/api\/access$/, "none"],
  [["GET"], /^\/api\/v1\/agents\/([^/]+)\/files$/, "cid"],
  [["GET", "HEAD"], /^\/api\/v1\/agents\/([^/]+)\/files\/.+$/s, "cid"],
  [["PUT"], /^\/api\/v1\/agents\/([^/]+)\/files\/.+$/s, "cid", "any"],
  [["GET"], /^\/api\/(?:version|status|tree|tree\/events)$/, "none"],
  [["GET"], /^\/c\/([^/]+)$/, "cid"],
  [
    ["GET"],
    /^\/api\/v1\/agents\/([^/]+)\/(?:events|prompt|usage|tool-calls\/[^/]+)$/,
    "cid",
  ],
  [
    ["GET"],
    new RegExp(
      `^${CID}(?:/(?:view|thinking|events|token-usage|context-usage|files|files/[^/]+/[^/]+/preview|tool-details/[^/]+(?:/raw)?|diff|diff/files|diff/candidates|prs|tree|tree/file|tree/search|prompt|turn-prompt|skills))?$`,
    ),
    "cid",
  ],
  [
    ["GET", "HEAD"],
    new RegExp(
      `^${CID}/(?:attachments/[^/]+(?:/preview|/thumbnail)?|tree/raw|path-image)$`,
    ),
    "cid",
  ],
  [["GET", "POST"], /^\/name$/, "none", "any"],
  [["POST"], new RegExp(`^${CID}/deliver$`), "cid", "json"],
  [["PATCH"], new RegExp(`^${CID}/diff/base$`), "cid", "json"],
  [["PUT"], new RegExp(`^${CID}/tree/file$`), "cid", "any"],
  [["GET"], new RegExp(`^${CID}/attachment-crops$`), "cid", "any"],
  [["DELETE"], new RegExp(`^${CID}/attachment-crops/[^/]+$`), "cid", "any"],
  [["POST"], /^\/api\/attachments$/, "owner", "any"],
  [["PUT", "DELETE"], /^\/api\/attachments\/[^/]+$/, "owner", "any"],
];

export const guestPolicy: Points["request.guest"] = (
  link,
  { method, path },
) => {
  if (link.kind !== "tree") return false;
  for (const [methods, pattern, scope, write] of ROUTES) {
    const match = methods.includes(method) ? pattern.exec(path) : null;
    if (match)
      return { scope, cid: scope === "cid" ? match[1] : undefined, write };
  }
  return false;
};

// The policy can change guest access, not access to the owner's account or plugin management.
const protectedRoute =
  /^\/(?:plugins|access|api\/(?:plugins-tool|plugins|backend-keys|backends|v1\/(?:access|plugins|providers|settings|remotes|update)))(?:\/|$)/;
// These actions can create an unrestricted agent, execute commands or publish arbitrary paths.
const protectedPost =
  /^\/api\/(?:conversations(?:\/spawn)?|v1\/agents(?:\/[^/]+\/(?:shells|files\/show))?)\/?$/;
export async function guestRoute(
  decide: Points["request.guest"],
  link: ShareLink,
  method: string,
  path: string,
  query: URLSearchParams,
  params: (method: string, path: string) => Record<string, string>,
): Promise<Exclude<GuestPermission, boolean> | null> {
  if (
    protectedRoute.test(path) ||
    (method === "POST" && protectedPost.test(path))
  )
    return null;
  const { agents, artifact } = link.scope;
  try {
    const rule = await decide(
      {
        kind: link.kind,
        canMessage: link.can_message,
        scope: {
          agents,
          artifact: artifact
            ? { id: artifact.id, version: artifact.version }
            : undefined,
        },
      },
      {
        method,
        path,
        query: new URLSearchParams(query),
        params: params(method, path),
      },
    );
    if (rule === true) return { scope: "none" };
    return isGuestPermission(rule) && rule ? rule : null;
  } catch {
    return null;
  }
}
