// Artifact-only view for shared links (view=artifact, see deep-link.ts): the
// Artifact pane is held fullscreen and artifacts/style.css hides the sidebar and chat
// behind it. "Open app" drops the key and restores the normal layout with
// the Artifact still in its pane.
import { fullAppUrl, readArtifactOnlyView } from "../deep-link.js";
import { setPaneFullscreen } from "../panes.js";
import { ARTIFACTS_PANE_ID } from "./artifact-state.js";

export function artifactOnlyView(): boolean {
  return readArtifactOnlyView(location.hash);
}

/** Match the layout to the current URL; call after the pane opens. */
export function syncArtifactOnlyView(): void {
  const on = artifactOnlyView();
  const was = document.body.classList.contains("artifact-only");
  document.body.classList.toggle("artifact-only", on);
  if (on || was) setPaneFullscreen(ARTIFACTS_PANE_ID, on);
}

export function openFullApp(): void {
  history.replaceState(history.state, "", fullAppUrl(location.href));
  document.body.classList.remove("artifact-only");
  setPaneFullscreen(ARTIFACTS_PANE_ID, false);
}

document.body.classList.toggle("artifact-only", artifactOnlyView());
for (const type of ["popstate", "hashchange"])
  addEventListener(type, syncArtifactOnlyView);
