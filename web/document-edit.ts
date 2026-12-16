// Both Markdown readers keep mode actions outside the selectable text.
import { html, nothing } from "lit";
import { ref } from "lit/directives/ref.js";
import { unsafeHTML } from "lit/directives/unsafe-html.js";
import { CHECK_ICON, PEN_ICON } from "./icons.js";
import { hasFullscreenPane, setPaneFullscreen } from "./panes.js";

const landscape = matchMedia(
  "(pointer: coarse) and (width > 700px) and (max-height: 500px) and (orientation: landscape)",
);
function modeChanged() {
  if (landscape.matches) queueMicrotask(fitEditor);
}

function fitKeyboard() {
  if (!landscape.matches) return;
  const pane = document.querySelector<HTMLElement>(
    ".pane-col.fullscreen:has(.doc-edit-button[data-editing])",
  );
  const viewport = window.visualViewport;
  if (!pane || !viewport || Math.abs(viewport.scale - 1) > 0.01) return;
  const bottom = viewport.height + viewport.offsetTop;
  pane.style.setProperty("--edit-height", `${bottom}px`);
  const selection = getSelection();
  if (
    !selection?.rangeCount ||
    !selection.isCollapsed ||
    !pane.contains(selection.focusNode)
  )
    return;
  const rect = selection.getRangeAt(0).getBoundingClientRect();
  if (rect.bottom > bottom)
    pane.querySelector(".pane-body")?.scrollBy(0, rect.bottom - bottom + 8);
}
window.visualViewport?.addEventListener("resize", fitKeyboard);

// The Done button stays mounted across both editor modes.
function fitEditor() {
  const col = landscape.matches
    ? Array.from(
        document.querySelectorAll<HTMLElement>(
          ".pane-col:has(.doc-edit-button[data-editing])",
        ),
      ).find((el) => el.checkVisibility())
    : undefined;
  const expanded = document.querySelector<HTMLElement>(
    ".pane-col[data-landscape-edit]",
  );
  if (expanded && expanded !== col) {
    delete expanded.dataset.landscapeEdit;
    expanded.style.removeProperty("--edit-height");
    setPaneFullscreen(expanded.dataset.pane!, false);
  }
  if (col?.dataset.pane && !hasFullscreenPane()) {
    col.dataset.landscapeEdit = "";
    setPaneFullscreen(col.dataset.pane, true);
    fitKeyboard();
  }
}
landscape.addEventListener("change", fitEditor);

export function documentEdit(
  editing: boolean,
  toggle: () => void,
  busy = false,
  mode?: {
    source: boolean;
    toggle: () => void;
    status?: string;
  },
) {
  const controls = editing && mode;
  return html`<div
    class=${controls ? "doc-mode doc-edit-controls" : "doc-edit-action"}
  >
    ${controls && mode.status !== undefined
      ? html`<span
          role="status"
          class=${mode.status && mode.status !== "Saved" ? "" : "sr-only"}
          title="Save now (Cmd/Ctrl+S)"
          >${mode.status}</span
        >`
      : nothing}
    ${controls
      ? html`<button
          class="btn quiet"
          type="button"
          ?disabled=${busy}
          @click=${mode.toggle}
        >
          ${mode.source ? "Formatted" : "Source"}
        </button>`
      : nothing}
    <button
      class="btn doc-edit-button"
      ?data-editing=${editing}
      ${editing ? ref(modeChanged) : nothing}
      type="button"
      ?disabled=${busy}
      @click=${toggle}
    >
      ${unsafeHTML(editing ? CHECK_ICON : PEN_ICON)}${editing ? "Done" : "Edit"}
    </button>
  </div>`;
}
