// Addresses for links into Artifacts and for returning to the full page.
import { readDocumentLink } from "recurse/api";
/** Opens an Artifact in its owning conversation, optionally at a published version. */
export function artifactLinkUrl(
  href: string,
  agent: string,
  artifact: string,
  page: string | null = null,
  section: string | null = null,
  version: string | null = null,
): string {
  const url = new URL(href);
  const params = new URLSearchParams({ agent });
  setArtifactTarget(params, artifact, page, section, version);
  url.hash = params.toString();
  return url.href;
}

// view=artifact: show only the Artifact (artifacts/only-view.ts); navigation keeps it.
const VIEW_KEY = "view";
const ARTIFACT_ONLY_VIEW = "artifact";

/** Builds the link the Artifact pane copies: the Artifact-only view. */
export function artifactOnlyLinkUrl(
  href: string,
  agent: string,
  artifact: string,
  page: string | null = null,
  section: string | null = null,
): string {
  const url = new URL(artifactLinkUrl(href, agent, artifact, page, section));
  const params = new URLSearchParams(url.hash.slice(1));
  params.set(VIEW_KEY, ARTIFACT_ONLY_VIEW);
  url.hash = params.toString();
  return url.href;
}

export function readArtifactOnlyView(hash: string): boolean {
  const raw = hash.startsWith("#") ? hash.slice(1) : hash;
  return (
    !!readDocumentLink(raw) &&
    new URLSearchParams(raw).get(VIEW_KEY) === ARTIFACT_ONLY_VIEW
  );
}

/** The same address without view=artifact: the full app. */
export function fullAppUrl(href: string): string {
  const url = new URL(href);
  const params = new URLSearchParams(url.hash.slice(1));
  params.delete(VIEW_KEY);
  url.hash = params.toString();
  return url.href;
}

/** Replace the Artifact address without disturbing other fragment parameters. */
export function setArtifactTarget(
  params: URLSearchParams,
  artifact: string,
  page: string | null,
  section: string | null,
  version: string | null,
): void {
  params.set("artifact", artifact);
  if (page) params.set("page", page);
  else params.delete("page");
  if (section !== null) params.set("section", section);
  else params.delete("section");
  if (version !== null) params.set("version", version);
  else params.delete("version");
}
