// Which agent's folder an Artifact request reads, and the HTTP reply for each Artifact error.
import * as artifacts from "./index";
import {
  timingDetail,
  timingFailure,
  HttpError,
  type BrowserRequest,
  type Address as Register,
} from "recurse/requests";

import type { ApiRoutes, addresses } from "./addresses";
export type Address = Register<ApiRoutes, keyof typeof addresses>;

export interface RouteStorage {
  storage(): Promise<artifacts.ArtifactContext>;
  mutateExternalStorage<T>(work: () => Promise<T>): Promise<T>;
  removeArtifact(
    owner: string,
    id: string,
    expected: string,
  ): ReturnType<typeof artifacts.removeArtifact>;
}

const ARTIFACT_AGENT_RE = /^[A-Za-z0-9_-]{1,128}$/;

/** Translate storage failures without leaking repositories or paths. */
export function artifactFailure(error: unknown): never {
  if (error instanceof artifacts.ArtifactError) {
    timingFailure(error);
    timingDetail("artifact_error", error.name);
    timingDetail(
      "artifact_reason",
      error.message.includes("timed out")
        ? "git_timeout"
        : error.message.includes("hook already exists")
          ? "existing_hook"
          : error.message.includes("Git operation failed")
            ? "git_failed"
            : "storage_or_validation",
    );
  }
  const { status, message } = artifacts.artifactProblem(error);
  throw new HttpError(status, message);
}

export function artifactOwner(agent: unknown): string {
  if (typeof agent !== "string" || !ARTIFACT_AGENT_RE.test(agent))
    throw new HttpError(404, "artifact owner not found");
  return agent;
}

/** The folder an Artifact request reads: for the owner, whichever agent made it; for anyone else, only the agent the request names. */
export async function artifactHolder(
  deps: RouteStorage,
  ex: BrowserRequest,
  agent: unknown,
  id = ex.params.artifact_id!,
): Promise<string> {
  const named = artifactOwner(agent);
  if (!ex.owner) return named;
  return artifacts
    .holderOf(await deps.storage(), named, id)
    .catch(artifactFailure);
}
