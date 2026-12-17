// Requests to the Artifact comment routes on the server that owns the
// Artifact. Each answers the comment(s) or the refusal's HTTP status, with 0
// when the server could not be reached.
import { backendFor } from "../backends/index.js";
import { parseConversationId } from "../backends/conversation-id/index.js";
import type {
  ArtifactComment,
  ArtifactCommentAnchor,
  ArtifactCommentStatus,
} from "../../src/shared/artifacts/index.js";
import type { Comment } from "./artifact-state.js";

const query = (agent: string) => ({ agent: parseConversationId(agent).cid });
const commentOf = (value: unknown) =>
  typeof (value as ArtifactComment | null)?.id === "string"
    ? (value as ArtifactComment)
    : null;
async function reply<T>(
  request: () => Promise<Response>,
  read: (body: unknown) => T | null,
): Promise<T | number> {
  try {
    const response = await request();
    if (!response.ok) return response.status;
    return (
      read(response.status === 204 ? null : await response.json()) ??
      response.status
    );
  } catch {
    return 0;
  }
}

export const listComments = (agent: string, artifact: string) =>
  reply(
    () =>
      backendFor(agent).call("GET /api/artifacts/{artifact_id}/comments", {
        params: { artifact_id: artifact },
        query: query(agent),
        init: { cache: "no-store" },
      }),
    (body) => {
      const comments = (body as { comments?: unknown } | null)?.comments;
      return Array.isArray(comments)
        ? comments.filter((item): item is ArtifactComment => !!commentOf(item))
        : null;
    },
  );

/** The note's place, as the server records it. */
export const anchorOf = (note: Comment): ArtifactCommentAnchor => ({
  version: note.version,
  page: note.page,
  quote: note.quote,
  box: note.box,
  text_range: note.textRange && {
    start: note.textRange.start,
    end: note.textRange.end,
  },
});

/** Creates the comment `id`, or answers the caller's existing comment with that id. */
export const createComment = (
  agent: string,
  artifact: string,
  body: ArtifactCommentAnchor & { text: string; id: string },
) =>
  reply(
    () =>
      backendFor(agent).call("POST /api/artifacts/{artifact_id}/comments", {
        params: { artifact_id: artifact },
        query: query(agent),
        body,
      }),
    commentOf,
  );

export const updateComment = (
  agent: string,
  artifact: string,
  id: string,
  change: { rev: number; text?: string; status?: ArtifactCommentStatus },
) =>
  reply(
    () =>
      backendFor(agent).call(
        "PUT /api/artifacts/{artifact_id}/comments/{comment_id}",
        {
          params: { artifact_id: artifact, comment_id: id },
          query: query(agent),
          body: change,
        },
      ),
    commentOf,
  );

/** Resolves to the response status (0 when unreachable). */
export const deleteComment = async (
  agent: string,
  artifact: string,
  id: string,
  rev: number,
): Promise<number> => {
  try {
    return (
      await backendFor(agent).call(
        "DELETE /api/artifacts/{artifact_id}/comments/{comment_id}",
        {
          params: { artifact_id: artifact, comment_id: id },
          query: { ...query(agent), rev: String(rev) },
        },
      )
    ).status;
  } catch {
    return 0;
  }
};

/** Whether a failed request may succeed later without a change. */
export const transient = (status: number) => status === 0 || status >= 500;

/** A new comment id; requests that name it can be repeated safely. */
export const newServerId = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(8)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
