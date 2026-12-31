// Comments kept with an Artifact on the server that owns it, as /api/artifacts/{id}/comments serves them.

import type { Static } from "typebox";
import type { makeComment } from "../methods.js";
export type ArtifactComment = Static<ReturnType<typeof makeComment>["comment"]>;
export type ArtifactCommentStatus = ArtifactComment["status"];
export type ArtifactCommentAnchor = Static<
  ReturnType<typeof makeComment>["anchor"]
>;

/** How the chat message with a reader's submitted comments begins. */
export const ARTIFACT_COMMENTS_HEAD = 'Comments on artifact "';

export const MAX_COMMENT_TEXT = 10_000;
