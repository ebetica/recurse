export { createCommentState, type CommentPane } from "./artifact-state.js";
export { commentOutbox } from "./comment-outbox.js";
export { commentRendering } from "./comment-bar.js";
export {
  claimComments,
  closeSelectionCommentFromKeyboard,
  commentKey,
  comments,
  dropComments,
  handleCommentShortcut,
  keepUnsentSelection,
  notifyCommentChange,
  pendingFor,
  stagedNotes,
  reanchor,
  syncSelectionDraft,
} from "./selection-comments.js";
export { openArtifactLink } from "./pane.js";
