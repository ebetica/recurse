// Selection, drafts and delivery shared by document, file and image viewers.
export {
  type CommentBox,
  type CommentPane,
  createCommentState,
} from "./comment-state.js";
export { hasCommentSends, commentOutbox } from "./comment-outbox.js";
export {
  comments,
  pendingFor,
  commentKey,
  hasStagedCommentsIn,
  focusSelectionComment,
  closeSelectionCommentFromKeyboard,
  offerBoxComment,
  handleCommentShortcut,
  claimComments,
  guardUnsentComment,
  syncSelectionDraft,
  reanchor,
} from "./selection-comments.js";
export { commentRendering } from "./comment-bar.js";
export { docImageComments, showDocImageComments } from "./image-comments.js";
export {
  comments as documentComments,
  threads as documentThreads,
} from "./document.js";
export { registerInlineBoxFrame } from "./box/index.js";
