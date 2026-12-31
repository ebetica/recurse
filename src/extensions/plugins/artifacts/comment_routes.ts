// Anyone who may read an Artifact reads its comments; the owner and messaging-link guests write.
// Agents read here and change comments through the artifact tool.
import {
  CommentForbidden,
  addComment,
  deleteComment,
  listComments,
  sendComments,
  updateComment,
  type Commenter,
} from "./artifacts/index";
import {
  artifactFailure,
  artifactHolder,
  type Address,
  type RouteStorage,
} from "./requests";
import {
  HttpError,
  jsonResponse,
  type BrowserRequest as Exchange,
} from "recurse/requests";

const NO_STORE = { "cache-control": "private, no-store" };

function commenter(ex: Exchange): Commenter | null {
  const guest = ex.guest;
  if (guest)
    return guest.canMessage
      ? {
          id: `guest.${guest.id}`,
          kind: "guest",
          name: guest.name,
          moderator: false,
        }
      : null;
  if (!ex.owner) return null;
  const person = ex.person;
  return {
    id: "operator",
    kind: "operator",
    ...(person === null ? { name: "Owner" } : { name: person, typed: true }),
    moderator: true,
  };
}

export function registerArtifactCommentRoutes(
  route: Address,
  deps: RouteStorage,
) {
  const writer = async (ex: Exchange) => {
    const actor = commenter(ex);
    if (!actor) throw new HttpError(403, "you can't write comments here");
    ex.ready();
    const id = ex.params.artifact_id!;
    return {
      actor,
      cid: await artifactHolder(deps, ex, ex.query.agent),
      id,
    };
  };
  const refused = (error: unknown): never => {
    if (error instanceof CommentForbidden)
      throw new HttpError(403, error.message);
    return artifactFailure(error);
  };

  route("GET /api/artifacts/{artifact_id}/comments", async (ex) => {
    const guest = ex.guest;
    const comments = await listComments(
      await deps.storage(),
      await artifactHolder(deps, ex, ex.query.agent),
      ex.params.artifact_id!,
      {
        id: guest ? `guest.${guest.id}` : (commenter(ex)?.id ?? null),
        version: guest?.artifact?.version,
      },
    ).catch(artifactFailure);
    return jsonResponse({ comments, drafts: true }, 200, NO_STORE);
  });

  route("POST /api/artifacts/{artifact_id}/comments", async (ex) => {
    const { actor, cid, id } = await writer(ex);
    const body = await ex.body();
    const comment = await deps
      .mutateExternalStorage(async () =>
        addComment(await deps.storage(), cid, id, actor, body),
      )
      .catch(refused);
    return jsonResponse(comment, 200, NO_STORE);
  });

  route("POST /api/artifacts/{artifact_id}/comments/send", async (ex) => {
    const { actor, cid, id } = await writer(ex);
    const body = await ex.body();
    const comments = await deps
      .mutateExternalStorage(async () =>
        sendComments(await deps.storage(), cid, id, actor, body),
      )
      .catch(refused);
    return jsonResponse({ comments }, 200, NO_STORE);
  });

  route(
    "PUT /api/artifacts/{artifact_id}/comments/{comment_id}",
    async (ex) => {
      const { actor, cid, id } = await writer(ex);
      const { rev, text, status } = await ex.body();
      const comment = await deps
        .mutateExternalStorage(async () =>
          updateComment(
            await deps.storage(),
            cid,
            id,
            ex.params.comment_id!,
            actor,
            {
              rev,
              text,
              status,
            },
          ),
        )
        .catch(refused);
      return jsonResponse(comment, 200, NO_STORE);
    },
  );

  route(
    "DELETE /api/artifacts/{artifact_id}/comments/{comment_id}",
    async (ex) => {
      const { actor, cid, id } = await writer(ex);
      await deps
        .mutateExternalStorage(async () =>
          deleteComment(
            await deps.storage(),
            cid,
            id,
            ex.params.comment_id!,
            actor,
            ex.query.rev,
          ),
        )
        .catch(refused);
      return new Response(null, { status: 204 });
    },
  );
}
