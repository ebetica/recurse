// Anyone who may read an Artifact reads its comments; the operator and messaging-link guests write.
// Agents read here and change comments through the artifact tool.
import {
  CommentForbidden,
  addComment,
  deleteComment,
  listComments,
  updateComment,
  type Commenter,
} from "../artifacts/index";
import { guestName } from "../auth";
import type { FilesRoutesDeps } from "./files";
import { apiBody, guestOf } from "./request";
import { agentMarked, isOperator } from "./request_auth";
import {
  HttpError,
  jsonResponse,
  sendReply,
  type Exchange,
  type Router,
} from "./router";

const NO_STORE = { "cache-control": "private, no-store" };

function commenter(ex: Exchange): Commenter | null {
  const guest = guestOf(ex);
  if (guest)
    return guest.link.can_message && !guest.link.scope.artifact
      ? {
          id: `guest.${guest.guest_id}`,
          kind: "guest",
          name: guestName(guest.guest_id),
          moderator: false,
        }
      : null;
  if (agentMarked(ex) || !isOperator(ex, { allowBackendKey: true }))
    return null;
  return {
    id: "operator",
    kind: "operator",
    name: "Operator",
    moderator: true,
  };
}

export function registerArtifactCommentRoutes(
  router: Router,
  deps: FilesRoutesDeps,
  owner: (value: unknown) => string,
  failure: (error: unknown) => never,
) {
  const writer = (ex: Exchange) => {
    const actor = commenter(ex);
    if (!actor) throw new HttpError(403, "you can't write comments here");
    deps.requireActionReady();
    return {
      actor,
      cid: owner(ex.query.agent),
      id: ex.params.artifact_id!,
    };
  };
  const refused = (error: unknown): never => {
    if (error instanceof CommentForbidden)
      throw new HttpError(403, error.message);
    return failure(error);
  };
  const agentQuery = {
    query: { agent: { type: "str", required: true } },
  } as const;

  router.api(
    "GET /api/artifacts/{artifact_id}/comments",
    async (ex) => {
      const guest = guestOf(ex);
      const comments = await listComments(
        deps.artifacts,
        owner(ex.query.agent),
        ex.params.artifact_id!,
        {
          id: guest ? `guest.${guest.guest_id}` : (commenter(ex)?.id ?? null),
          version: guest?.link.scope.artifact?.version,
        },
      ).catch(failure);
      return sendReply(ex, { comments }, (data) =>
        jsonResponse(data, 200, NO_STORE),
      );
    },
    agentQuery,
  );

  router.api(
    "POST /api/artifacts/{artifact_id}/comments",
    async (ex) => {
      const { actor, cid, id } = writer(ex);
      const body = await apiBody(ex);
      const comment = await deps
        .mutateExternalStorage(() =>
          addComment(deps.artifacts, cid, id, actor, body),
        )
        .catch(refused);
      return sendReply(ex, comment, (data) =>
        jsonResponse(data, 200, NO_STORE),
      );
    },
    agentQuery,
  );

  router.api(
    "PUT /api/artifacts/{artifact_id}/comments/{comment_id}",
    async (ex) => {
      const { actor, cid, id } = writer(ex);
      const { rev, text, status } = await apiBody(ex);
      const comment = await deps
        .mutateExternalStorage(() =>
          updateComment(deps.artifacts, cid, id, ex.params.comment_id!, actor, {
            rev,
            text,
            status,
          }),
        )
        .catch(refused);
      return sendReply(ex, comment, (data) =>
        jsonResponse(data, 200, NO_STORE),
      );
    },
    agentQuery,
  );

  router.api(
    "DELETE /api/artifacts/{artifact_id}/comments/{comment_id}",
    async (ex) => {
      const { actor, cid, id } = writer(ex);
      await deps
        .mutateExternalStorage(() =>
          deleteComment(
            deps.artifacts,
            cid,
            id,
            ex.params.comment_id!,
            actor,
            ex.query.rev,
          ),
        )
        .catch(refused);
      return sendReply(ex, null, () => new Response(null, { status: 204 }));
    },
    {
      query: {
        agent: { type: "str", required: true },
        rev: { type: "int", required: true },
      },
    },
  );
}
