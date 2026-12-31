// Wire formats and browser policy shared with readers of the Artifact API.
export {
  APP_MESSAGE_BUSY,
  APP_MESSAGE_UNAVAILABLE,
  APP_STATE_FRAGMENT,
  APP_STATE_INVALID,
  APP_STATE_MAX_BYTES,
  APP_STATE_RECONNECT,
  APP_STATE_TOO_LARGE,
} from "./app_state_protocol.js";
export {
  ARTIFACT_ACTIVE_CSP,
  ARTIFACT_APP_ALLOW,
  ARTIFACT_APP_PAGE_CSP,
  ARTIFACT_APP_SANDBOX,
} from "./frame_policy.js";
export { ARTIFACT_KEY_RELAY } from "./key_relay.js";
export {
  ARTIFACT_EDIT_MAX_BYTES,
  ARTIFACT_IMAGE_UPLOAD_BYTES,
  ARTIFACT_WIRE_MAX_BYTES,
} from "./edit_limits.js";
export {
  MAX_ERROR_REPORTS,
  MAX_PAGE_ERRORS,
  pageErrorFrames,
  pageErrorLine,
  pageErrorReport,
  type PageError,
} from "./page_errors.js";
export { artifactWorkingPath } from "./working_path.js";
export { ARTIFACT_COMMENTS_HEAD, MAX_COMMENT_TEXT } from "./comments.js";
export type {
  ArtifactComment,
  ArtifactCommentAnchor,
  ArtifactCommentStatus,
} from "./comments.js";
export { isFullVersion } from "./artifact_records.js";
export type {
  ArtifactRecord,
  ArtifactVersion,
  ArtifactDeletion,
  ArtifactEditReply,
} from "./artifact_records.js";
export {
  SLIDES_ENTRY,
  DECK_BYTES,
  WIDTH,
  HEIGHT,
  slideFallback,
  type SlideColors,
  isSlidePalette,
  slideTheme,
  withinSlideTableBudget,
  parseDeck,
  newSlideId,
  uniqueElementIds,
  type Slide,
  type SlideProblem,
  type SlideCheckPage,
  serializeDeck,
} from "./slides.js";
