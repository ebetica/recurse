// The Artifact's server holds its comments. The maker gets the message unless deleted.
import {
  MAX_COMMENT_TEXT,
  ARTIFACT_COMMENTS_HEAD,
  artifactWorkingPath,
} from "../protocol";
import { parseConversationId } from "recurse/api";
import { comments, threads } from "recurse/comments";
import { PAGE_READ, backendFor } from "./services.js";
import { artifactMount, type ArtifactEl } from "./artifact-state.js";
import { artifactHolder, commentRecipient, makerDeleted } from "./maker.js";
import { artifactRevisionListeners } from "./list-cache.js";
import { artifactListUrl, normalizeArtifactList } from "./model.js";
import {
  listComments,
  sendComments,
  createComment,
  deleteComment,
  updateComment,
} from "./comment-api.js";

export function registerThreads(signal: AbortSignal) {
  const source = threads({
    name: "artifacts",
    noun: "Artifact",
    maxLength: MAX_COMMENT_TEXT,
    signal,
    heading(agent, doc) {
      const path = artifactWorkingPath(
        doc.owner_agent_id ?? parseConversationId(agent).cid,
        doc.id,
      );
      return `${ARTIFACT_COMMENTS_HEAD}${doc.title}" (id: ${doc.id}, version: ${doc.version}, path: ${path}${doc.page ? `/${doc.page}` : ""}):`;
    },
    holder: artifactHolder,
    recipient: commentRecipient,
    create: createComment,
    delete: deleteComment,
    change: updateComment,
    list: listComments,
    send: sendComments,
    async recipientDeleted(agent, artifact) {
      const response = await backendFor(agent).fetch(
        artifactListUrl(agent, artifact),
        {},
        PAGE_READ,
      );
      if (!response.ok) return false;
      const listed = normalizeArtifactList(await response.json());
      return !!listed.find((item) => item.id === artifact)?.owner_deleted;
    },
    redirected: makerDeleted,
  });

  artifactRevisionListeners.add(source.changed);
  signal.addEventListener(
    "abort",
    () => artifactRevisionListeners.delete(source.changed),
    { once: true },
  );
}

export function artifactComments(pane: ArtifactEl) {
  return comments(pane, {
    store: "artifacts",
    signal: pane.draw.signal,
    view: () => ({
      agent: pane._rs.agentId,
      id: pane._rs.selId,
      page: pane._rs.selectedPage,
      document: pane._rs.contentInfo,
      disabled: pane._rs.deleting,
    }),
    afterChange() {
      followCurrent(pane);
    },
  });
}

/** A shown Artifact that follows its newest version moves there. */
function followCurrent(pane: ArtifactEl): void {
  const artifact = artifactMount.current;
  if (
    artifact === pane &&
    !artifact.notes.pending().count &&
    artifact._rs.contentInfo &&
    artifact._rs.followCurrent &&
    artifact._rs.selectedVersion !== artifact._rs.headVersion
  ) {
    artifact.renderShell();
    void artifact.showArtifact();
  }
}
