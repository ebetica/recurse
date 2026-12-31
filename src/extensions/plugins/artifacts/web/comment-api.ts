// Requests to the Artifact comment routes on the server that owns the
// Artifact. Each answers the comment(s) or the refusal's HTTP status, with 0
// when the server could not be reached.
import { PAGE_READ, reader, backendFor } from "./services.js";
import { parseConversationId } from "recurse/api";
import type {
  ArtifactComment,
  ArtifactCommentAnchor,
  ArtifactCommentStatus,
} from "../protocol";

const query = (agent: string) => ({
  agent: parseConversationId(agent).cid,
  reader,
});
const commentOf = (value: unknown) =>
  typeof (value as ArtifactComment | null)?.id === "string"
    ? (value as ArtifactComment)
    : null;
/** How long a comment request may take before it counts as unanswered. */
const ANSWER_MS = 30_000;
const init = () => ({ signal: AbortSignal.timeout(ANSWER_MS) });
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

/** The comments; 410 once the Artifact is deleted, unlike the 404 of a server without comments. */
export const listComments = (agent: string, artifact: string) =>
  reply(
    () =>
      backendFor(agent)
        .call(
          "GET /api/artifacts/{artifact_id}/comments",
          {
            params: { artifact_id: artifact },
            query: query(agent),
            init: { ...init(), cache: "no-store" },
          },
          PAGE_READ,
        )
        .then(async (response) =>
          response.status === 404 &&
          (
            (await response.json().catch(() => null)) as {
              detail?: unknown;
            } | null
          )?.detail === "artifact not found"
            ? new Response(null, { status: 410 })
            : response,
        ),
    (body) => {
      const { comments, drafts } = (body ?? {}) as {
        comments?: unknown;
        drafts?: unknown;
      };
      return Array.isArray(comments)
        ? {
            comments: comments.filter(
              (item): item is ArtifactComment => !!commentOf(item),
            ),
            drafts: drafts === true,
          }
        : null;
    },
  );

/** Creates the comment `id`, or answers the caller's existing comment with that id. */
export const createComment = (
  agent: string,
  artifact: string,
  body: (ArtifactCommentAnchor | { reply_to: string; version?: string }) & {
    text: string;
    id: string;
    status?: "draft";
  },
) =>
  reply(
    () =>
      backendFor(agent).call("POST /api/artifacts/{artifact_id}/comments", {
        params: { artifact_id: artifact },
        query: query(agent),
        body,
        init: init(),
      }),
    commentOf,
  );

/** Sends the caller's drafts, all or none; repeating the same batch is safe. */
export const sendComments = (
  agent: string,
  artifact: string,
  batch: string,
  comments: { id: string; rev: number }[],
) =>
  reply(
    () =>
      backendFor(agent).call(
        "POST /api/artifacts/{artifact_id}/comments/send",
        {
          params: { artifact_id: artifact },
          query: query(agent),
          body: { batch, comments },
          init: init(),
        },
      ),
    (body) => {
      const sent = (body as { comments?: unknown } | null)?.comments;
      return Array.isArray(sent) && sent.every((item) => !!commentOf(item))
        ? (sent as ArtifactComment[])
        : null;
    },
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
          init: init(),
        },
      ),
    commentOf,
  );

/** Deletes the caller's unsent comment; answers 204 once it is gone. */
export const deleteComment = (
  agent: string,
  artifact: string,
  id: string,
  rev: number,
) =>
  reply<never>(
    () =>
      backendFor(agent).call(
        "DELETE /api/artifacts/{artifact_id}/comments/{comment_id}",
        {
          params: { artifact_id: artifact, comment_id: id },
          query: { ...query(agent), rev: String(rev) },
          init: init(),
        },
      ),
    () => null,
  );
