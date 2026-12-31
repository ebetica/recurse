// The Artifact records, comments, App protocol and slides readers can rely on.
export {
  ARTIFACT_ACTIVE_CSP,
  ARTIFACT_APP_PAGE_CSP,
  ARTIFACT_APP_SANDBOX,
  ARTIFACT_WIRE_MAX_BYTES,
  MAX_ERROR_REPORTS,
  MAX_PAGE_ERRORS,
  pageErrorFrames,
  pageErrorLine,
  pageErrorReport,
  type PageError,
  artifactWorkingPath,
  ARTIFACT_COMMENTS_HEAD,
  type ArtifactComment,
  type ArtifactRecord,
  type ArtifactVersion,
  type ArtifactDeletion,
  SLIDES_ENTRY,
  DECK_BYTES,
  parseDeck,
  serializeDeck,
} from "./protocol";
export { default as artifacts } from "./methods";
