// Routes a share-link guest may call: subtree reads, plus messages, uploads and
// edits on messaging links. Default deny: request auth refuses routes not named
// here and checks the named agent (`{cid}`, or the `agent`/`owner` query) is in
// the link's subtree before any handler runs.

/** The share-link pages themselves; public, and they read a guest cookie. */
export const sharedLinkPath = (path: string): boolean =>
  /^\/shared\/[^/]+(?:\/session)?$/.test(path);

type GuestScope = "none" | "cid" | "agent" | "owner";

const CID = "/api/conversations/([^/]+)";
type Write = "json" | "any";
const ROUTES: readonly [readonly string[], RegExp, GuestScope, Write?][] = [
  [["GET"], /^\/$/, "none"],
  [["GET"], /^\/static\/.+$/, "none"],
  [["GET"], /^\/api\/(?:version|status|access|tree|tree\/events)$/, "none"],
  [["GET"], /^\/c\/([^/]+)$/, "cid"],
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
  [
    ["GET"],
    /^\/api\/artifacts(?:\/revision|\/[^/]+\/(?:file|page|versions))?$/,
    "agent",
  ],
  [["POST"], new RegExp(`^${CID}/deliver$`), "cid", "json"],
  [["PATCH"], new RegExp(`^${CID}/diff/base$`), "cid", "json"],
  [["PUT"], new RegExp(`^${CID}/tree/file$`), "cid", "any"],
  [["GET"], new RegExp(`^${CID}/attachment-crops$`), "cid", "any"],
  [["DELETE"], new RegExp(`^${CID}/attachment-crops/[^/]+$`), "cid", "any"],
  [["POST"], /^\/api\/attachments$/, "owner", "any"],
  [["DELETE"], /^\/api\/attachments\/[^/]+$/, "owner", "any"],
];

/**
 * How a guest may make this request: the agent the subtree check reads, and
 * the messaging-link write kind (`json` refuses cross-site form bodies).
 */
export function guestRoute(
  method: string,
  path: string,
): { scope: GuestScope; cid: string | null; write: Write | null } | null {
  for (const [methods, pattern, scope, write = null] of ROUTES) {
    const match = methods.includes(method) ? pattern.exec(path) : null;
    if (match) return { scope, cid: scope === "cid" ? match[1]! : null, write };
  }
  return null;
}
