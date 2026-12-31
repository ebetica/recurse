// Artifact-only view for shared links (view=artifact, see deep-link.ts): the
// Artifact pane is held fullscreen and artifacts/style.css hides the sidebar and chat
// behind it.
import { page as viewer, report, sharedArtifact } from "./services.js";
import { fullAppUrl, readArtifactOnlyView } from "./urls.js";

export function artifactOnlyView(): boolean {
  return !!sharedArtifact || readArtifactOnlyView(location.hash);
}

/** Match the layout to the current URL; call after the pane opens. */
export function syncArtifactOnlyView(): void {
  const on = artifactOnlyView();
  const was = document.body.classList.contains("artifact-only");
  document.body.classList.toggle("artifact-only", on);
  if (on || was) report.fullscreen(on);
}

export function openFullApp(): void {
  viewer.history().address(fullAppUrl(location.href));
  document.body.classList.remove("artifact-only");
  report.fullscreen(false);
}

export function watchView(signal: AbortSignal) {
  document.body.classList.toggle("artifact-only", artifactOnlyView());
  for (const type of ["popstate", "hashchange"])
    addEventListener(type, syncArtifactOnlyView, { signal });
  signal.addEventListener(
    "abort",
    () => document.body.classList.remove("artifact-only"),
    { once: true },
  );
}
