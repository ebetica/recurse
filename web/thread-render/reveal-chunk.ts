// Keep the already visible part of a growing Markdown block selectable.
import { ref } from "lit/directives/ref.js";
import { patch } from "../patch-children.js";
import { clearReplyHtml, enrich } from "./reply-html.js";

let shown = new WeakMap<Element, { text: string; base: string | null }>();

/** Link wrappers affect both saved replies and the parts already shown during streaming. */
export function clearReplyCache() {
  clearReplyHtml();
  shown = new WeakMap();
}

export function revealChunk(markdown: string, base: string | null) {
  // An empty trailing item would switch the entire list to fallback markup.
  const text =
    markdown.startsWith("- ") && markdown.endsWith("\n- ")
      ? markdown.slice(0, -2)
      : markdown;
  return ref((root) => {
    if (!root) return;
    const before = shown.get(root);
    if (before?.base === base && text === before.text) return;
    const template = document.createElement("template");
    template.innerHTML = enrich(text, base, true);
    if (before?.base === base && text.startsWith(before.text))
      patch(root, template.content);
    else root.replaceChildren(template.content);
    shown.set(root, { text, base });
  });
}
