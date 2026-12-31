// Translate storage failures without disclosing repository paths.
import * as artifacts from "./artifacts/store";
export function artifactProblem(error: unknown) {
  if (
    error instanceof artifacts.ArtifactGitMissing ||
    error instanceof artifacts.ArtifactUnavailable
  )
    return { status: 503, message: error.message };
  if (error instanceof artifacts.ArtifactNotFound)
    return { status: 404, message: "artifact not found" };
  if (error instanceof artifacts.ArtifactConflict)
    return { status: 409, message: error.message };
  if (error instanceof artifacts.ArtifactLimit)
    return { status: 413, message: error.message };
  if (error instanceof artifacts.ArtifactInvalid)
    return { status: 400, message: error.message };
  if (error instanceof artifacts.ArtifactCorrupt)
    return { status: 409, message: "artifact is corrupt or unavailable" };
  throw error;
}
