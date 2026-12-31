// Full-screen reply code and tables share the image viewer's phone Back handling.
import { CLOSE_ICON } from "../icons.js";
import { viewerHistoryDismiss } from "../browser-history.js";

export function openBlockViewer(opener: HTMLElement): void {
  const head = opener.closest(".code-head");
  const block = head?.nextElementSibling;
  if (!block) return;
  const table = block.matches(".table-scroll");
  const kind = table ? "table" : "code";
  const dialog = document.createElement("dialog");
  dialog.className = "image-popout block-viewer";
  dialog.setAttribute("aria-label", table ? "Table viewer" : "Code viewer");
  dialog.innerHTML = `<div class="image-popout-body">
    <header class="viewer-topbar image-popout-bar">
      <span class="files-name"></span>
      <button type="button" class="icon-btn lg" aria-label="Close ${kind}" title="Close ${kind}" autofocus>${CLOSE_ICON}</button>
    </header>
    <div class="content block-viewer-body" tabindex="0"></div>
  </div>`;
  dialog.querySelector(".files-name")!.textContent =
    head.querySelector("span")!.textContent;
  const body = dialog.querySelector(".block-viewer-body")!;
  if (table) body.classList.add("table-scroll");
  body.append((table ? block.querySelector("table")! : block).cloneNode(true));
  const dismiss = viewerHistoryDismiss(() => dialog.close());
  dialog.querySelector("button")!.addEventListener("click", dismiss);
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    dismiss();
  });
  dialog.addEventListener("close", () => {
    dialog.remove();
    opener.focus({ preventScroll: true });
  });
  document.body.append(dialog);
  dialog.showModal();
}
