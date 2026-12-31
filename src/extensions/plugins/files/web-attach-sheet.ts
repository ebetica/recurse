// Phone sheet for choosing photos, the camera or files.
import type { PluginWeb } from "recurse/plugin";
import { lineIcon } from "recurse/ui";

export type AttachSource = "photos" | "camera" | "files";

const TILES: [AttachSource, string, string][] = [
  [
    "photos",
    "Photos",
    lineIcon(
      "M6 3h12a3 3 0 0 1 3 3v12a3 3 0 0 1-3 3H6a3 3 0 0 1-3-3V6a3 3 0 0 1 3-3ZM7 9a2 2 0 1 0 4 0a2 2 0 1 0-4 0ZM4 18l5-5 3 3 4-5 5 5",
    ),
  ],
  [
    "camera",
    "Camera",
    lineIcon(
      "M7 6h10a4 4 0 0 1 4 4v6a4 4 0 0 1-4 4H7a4 4 0 0 1-4-4v-6a4 4 0 0 1 4-4ZM8.5 13a3.5 3.5 0 1 0 7 0a3.5 3.5 0 1 0-7 0ZM9 3h6",
    ),
  ],
  [
    "files",
    "Files",
    lineIcon(
      "M21 12.5l-8.5 8.5a5 5 0 01-7-7L14 5.5a3.5 3.5 0 015 5l-8.5 8.5a2 2 0 01-3-3L15 8",
    ),
  ],
];

export const opensAttachSheet = (): boolean =>
  matchMedia("(max-width: 700px) and (pointer: coarse)").matches;

/** Calls `pick` inside the tap on a tile: browsers open a picker only there. */
export function openAttachSheet(
  page: PluginWeb,
  opener: HTMLElement,
  pick: (source: AttachSource) => void,
): void {
  const dialog = document.createElement("dialog");
  dialog.className = "settings-sheet attach-sheet";
  dialog.dataset.theme = "dialog";
  dialog.tabIndex = -1;
  dialog.setAttribute("aria-label", "Add photos and files");
  dialog.innerHTML = `<button type="button" class="attach-sheet-handle" aria-label="Close"></button>
    <div class="attach-tiles">${TILES.map(
      ([source, label, icon]) =>
        `<button type="button" data-source="${source}">${icon}${label}</button>`,
    ).join("")}</div>`;
  const dismiss = page.history().dismissOnBack(() => dialog.close());
  page.signal.addEventListener("abort", dismiss, { once: true });
  dialog.addEventListener("click", ({ target, clientY }) => {
    const source = (target as Element).closest<HTMLElement>("[data-source]");
    if (source) pick(source.dataset.source as AttachSource);
    else if (
      clientY >= dialog.getBoundingClientRect().top &&
      !(target as Element).closest(".attach-sheet-handle")
    )
      return;
    dismiss();
  });
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    dismiss();
  });
  dialog.addEventListener("close", () => {
    page.signal.removeEventListener("abort", dismiss);
    dialog.remove();
  });
  // Closing returns focus to where it was: the draft being typed, or the opener.
  if (document.activeElement?.id !== "input")
    opener.focus({ preventScroll: true });
  document.body.append(dialog);
  dialog.showModal();
  dialog.focus();
}
