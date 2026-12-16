// Pinned revisions cannot be edited.
import { html, nothing } from "lit";
import { ARTIFACT_EDIT_MAX_BYTES } from "../../src/shared/artifacts/index.js";
import { can } from "../access.js";
import { askToConfirm } from "../confirm-dialog.js";
import { copyText } from "../tool_details.js";
import { recoverDraft } from "./save-session.js";
import type { ArtifactEl } from "./artifact-state.js";
import type { ArtifactInfo } from "./model.js";
import { artifactOnlyView } from "./only-view.js";
import { keepUnsentSelection } from "./selection-comments.js";

function editable(pane: ArtifactEl, info: ArtifactInfo | null) {
  return (
    can("operate") &&
    !artifactOnlyView() &&
    info?.entry === "index.md" &&
    info.format === "markdown" &&
    info.version &&
    pane._rs.followCurrent &&
    (!pane._rs.selectedPage || pane._rs.selectedPage.endsWith(".md"))
  );
}
export function editableSlides(pane: ArtifactEl, info: ArtifactInfo) {
  return (
    info.format === "slides" &&
    info.entry === "slides.json" &&
    !!info.version &&
    pane._rs.followCurrent &&
    can("operate") &&
    !artifactOnlyView() &&
    !tooLarge(pane, info)
  );
}
function tooLarge(pane: ArtifactEl, info: ArtifactInfo) {
  const { contentInfo, selectedVersion, selectedPage } = pane._rs;
  return (
    contentInfo?.tooLargeToEdit &&
    contentInfo.id === info.id &&
    contentInfo.version === selectedVersion &&
    (contentInfo.page ?? null) === selectedPage
  );
}
export function canEditDoc(pane: ArtifactEl, info: ArtifactInfo) {
  return (
    !!editable(pane, info) && !tooLarge(pane, info) && !pane._rs.compareFrom
  );
}
export function editingDoc(pane: ArtifactEl, info: ArtifactInfo) {
  const rs = pane._rs;
  return (
    canEditDoc(pane, info) &&
    !!(
      rs.editRequested ||
      rs.editor?.toggle ||
      recoverDraft(rs.agentId!, info.id, rs.selectedPage || info.entry!)
    )
  );
}
function draftRecovery(pane: ArtifactEl, info: ArtifactInfo) {
  const { agentId, selectedPage } = pane._rs;
  const path = selectedPage || info.entry!;
  const draft = agentId && recoverDraft(agentId, info.id, path);
  if (!draft) return nothing;
  const discard = async (event: Event) => {
    const button = event.currentTarget as HTMLButtonElement;
    if (
      !(await askToConfirm({
        title: "Discard this unsent draft?",
        keep: "Keep draft",
        confirm: "Discard",
      }))
    )
      return;
    if (draft.discard()) pane.renderShell();
    else
      button.closest("aside")!.querySelector("[role=status]")!.textContent =
        "Couldn’t discard the draft. Reload to check for changes.";
  };
  return html`<aside class="doc-recovery" aria-label="Recover draft">
    <label
      >Unsent draft<textarea readonly rows="5" .value=${draft.text}></textarea>
    </label>
    <div>
      <button
        class="btn sm"
        @click=${async (event: Event) => {
          const status = (event.currentTarget as HTMLElement)
            .closest("aside")!
            .querySelector("[role=status]")!;
          status.textContent = (await copyText(draft.text))
            ? "Draft copied"
            : "Couldn’t copy the draft. Select the text to copy it.";
        }}
      >
        Copy draft
      </button>
      <a
        class="btn sm"
        download=${path.split("/").pop()}
        href=${"data:text/plain;charset=utf-8," +
        encodeURIComponent(draft.text.toWellFormed())}
        >Download draft</a
      >
      <button class="btn sm quiet" @click=${discard}>Discard draft</button>
    </div>
    <span role="status"></span>
  </aside>`;
}
export function docNotice(pane: ArtifactEl, info: ArtifactInfo | null) {
  if (!info) return nothing;
  const slides =
    info.format === "slides" &&
    pane._rs.followCurrent &&
    can("operate") &&
    !artifactOnlyView();
  if (!slides && !editable(pane, info)) return nothing;
  const rs = pane._rs;
  if (!rs.editor && rs.failedKey) return draftRecovery(pane, info);
  if (tooLarge(pane, info))
    return html`<div class="doc-mode" role="status">
        Read-only: this ${slides ? "deck" : "page"} is too large to edit (limit:
        ${ARTIFACT_EDIT_MAX_BYTES / 1024 ** 2} MB).
      </div>
      ${draftRecovery(pane, info)}`;
  return nothing;
}

export function docMode(pane: ArtifactEl) {
  const rs = pane._rs;
  if (!rs.editor?.toggle) return;
  return {
    source: !!rs.editor.source,
    status:
      rs.switchingDoc &&
      rs.loadingKey &&
      (!rs.docStatus || rs.docStatus === "Saved")
        ? "Refreshing…"
        : (rs.docStatus ?? ""),
    toggle() {
      keepUnsentSelection(pane);
      rs.editor?.toggle?.();
    },
  };
}
