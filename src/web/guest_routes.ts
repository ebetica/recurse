// Routes a share-link guest may call: one Artifact or subtree reads, plus messages, uploads,
// comments and edits on messaging links. Default deny: request auth refuses routes not named
// here and checks the named agent (`{cid}`, or the `agent`/`owner` query) is in
// the link's subtree before any handler runs.

/** The share-link pages themselves; public, and they read a guest cookie. */
export const sharedLinkPath = (path: string): boolean =>
  /^\/shared\/[^/]+(?:\/session)?$/.test(path);

type GuestScope = "none" | "cid" | "agent" | "owner";

const CID = "/api/conversations/([^/]+)";
type Write = "json" | "any";
type Route = [readonly string[], RegExp, GuestScope, Write?];
const ARTIFACT_ROUTES: readonly Route[] = [
  [["GET"], /^\/$/, "none"],
  [["GET"], /^\/static\/.+$/, "none"],
  [["GET"], /^\/api\/access$/, "none"],
  [
    ["GET"],
    /^\/api\/artifacts(?:\/([^/]+)\/(?:file|page|comments))?$/,
    "agent",
  ],
];
const ROUTES: readonly Route[] = [
  ...ARTIFACT_ROUTES,
  [["GET"], /^\/api\/artifacts\/(?:revision|[^/]+\/versions)$/, "agent"],
  [["GET"], /^\/api\/(?:version|status|tree|tree\/events)$/, "none"],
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
  [["POST"], new RegExp(`^${CID}/deliver$`), "cid", "json"],
  [["PATCH"], new RegExp(`^${CID}/diff/base$`), "cid", "json"],
  [["PUT"], new RegExp(`^${CID}/tree/file$`), "cid", "any"],
  [["GET"], new RegExp(`^${CID}/attachment-crops$`), "cid", "any"],
  [["DELETE"], new RegExp(`^${CID}/attachment-crops/[^/]+$`), "cid", "any"],
  [["POST"], /^\/api\/artifacts\/[^/]+\/comments$/, "agent", "json"],
  [["PUT"], /^\/api\/artifacts\/[^/]+\/comments\/[^/]+$/, "agent", "json"],
  [["DELETE"], /^\/api\/artifacts\/[^/]+\/comments\/[^/]+$/, "agent", "any"],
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
  artifact?: string,
): { scope: GuestScope; cid: string | null; write: Write | null } | null {
  const routes = artifact === undefined ? ROUTES : ARTIFACT_ROUTES;
  for (const [methods, pattern, scope, write = null] of routes) {
    const match = methods.includes(method) ? pattern.exec(path) : null;
    if (artifact !== undefined && match?.[1] && match[1] !== artifact)
      return null;
    if (match) return { scope, cid: scope === "cid" ? match[1]! : null, write };
  }
  return null;
}
