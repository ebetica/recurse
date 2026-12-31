// recurse/document-view: built-in and installed plugins share the page's implementation.
export { documentTabs } from "./document-tabs.js";
export {
  reviewedVersion,
  watchReview,
  changesHeader,
  renderReviewButton,
} from "./document-review.js";
export { scrollDocumentFragment } from "./document-scroll.js";
export { documentEdit } from "./document-edit.js";
export {
  imagePlaceholder,
  revealArtifactImage as revealImage,
  nextArtifactFrameDescriptionId as nextFrameDescriptionId,
} from "./document-media/index.js";
export type { DocumentChanges } from "./document-review.js";
export type { DocumentMarkdownOptions } from "./document-markdown.js";
export type { mountDoc, mountEditor } from "./markdown-editor/index.js";
export const loadMarkdown = () => import("./markdown-editor/index.js");
