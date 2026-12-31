// Copy rendered Markdown without the browser's computed theme styles.
import DOMPurify from "dompurify";
import { isTextEditorTarget } from "../src/shared/keyboard_target.js";

const surfaces =
  ".msg.assistant .content, .artifact-markdown, .block-viewer-body";

function selectedHtml(range: Range, root: Element): string {
  const fragment = range.cloneContents();
  // cloneContents omits shared ancestors, even a link or list around the selection.
  let parent = range.commonAncestorContainer;
  if (!(parent instanceof Element)) parent = parent.parentElement!;
  while (parent !== root) {
    const wrapper = parent.cloneNode(false);
    wrapper.appendChild(fragment);
    fragment.append(wrapper);
    parent = parent.parentElement!;
  }
  for (const link of fragment.querySelectorAll<HTMLElement>(
    ".doc-link[data-copy-href], button.external-image[data-external-image]",
  )) {
    const anchor = document.createElement("a");
    anchor.href = link.dataset.copyHref ?? link.dataset.externalImage!;
    if (link.dataset.copyHref) anchor.append(...link.childNodes);
    else anchor.textContent = link.dataset.imageAlt || link.textContent;
    link.replaceWith(anchor);
  }
  for (const box of fragment.querySelectorAll<HTMLInputElement>(
    'li input[type="checkbox"]',
  ))
    box.replaceWith(box.checked ? "[x] " : "[ ] ");
  for (const el of fragment.querySelectorAll(
    "button, .code-head, .doc-folded, [hidden], .ProseMirror-trailingBreak",
  ))
    el.remove();
  return DOMPurify.sanitize(fragment, {
    ALLOWED_TAGS:
      "h1 h2 h3 h4 h5 h6 p br hr blockquote ul ol li strong b em i del s u sup sub a pre code table thead tbody tfoot tr th td img".split(
        " ",
      ),
    ALLOWED_ATTR: ["href", "src", "alt", "start", "colspan", "rowspan"],
    ALLOW_DATA_ATTR: false,
    ALLOW_ARIA_ATTR: false,
  });
}

document.addEventListener("copy", (event) => {
  const selection = window.getSelection();
  if (
    !event.clipboardData ||
    selection?.rangeCount !== 1 ||
    selection.isCollapsed
  )
    return;
  const active = document.activeElement;
  if (
    isTextEditorTarget(active) &&
    !active?.matches(".ProseMirror.artifact-markdown, .doc-verbatim")
  )
    return;
  const range = selection.getRangeAt(0);
  const node = range.commonAncestorContainer;
  const root = (node instanceof Element ? node : node.parentElement)?.closest(
    surfaces,
  );
  if (!root) return;
  const html = selectedHtml(range, root);
  if (!html) return;
  event.clipboardData.setData("text/html", html);
  event.clipboardData.setData("text/plain", selection.toString());
  event.preventDefault();
});
