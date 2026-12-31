// Public entry for browser changes to an Artifact: document edits and comments.
export { edit } from "./edit";
export { artifactPreview } from "./preview";
export { themedHtml } from "./theme";
export { checkPage } from "./check";
export { checkSlides } from "./slide_check";
export { deliverDocEdits } from "./store";
export { ArtifactRevisions } from "./revisions";
export {
  CommentForbidden,
  MAX_QUOTE,
  addComment,
  commentAnchor,
  deleteComment,
  listComments,
  sendComments,
  updateComment,
  type Commenter,
} from "./comments";
