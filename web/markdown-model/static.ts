// Render resolved Markdown blocks without an EditorView. Only replies have a
// per-block fallback; other callers fall back on the original source.
import type { Links, Token } from "marked";
import {
  lexMessageMarkdown,
  lexNotebookMarkdown,
  parseNotebookMarkdown,
} from "../../src/shared/markdown/index.js";
import { toggleBlocks, toggleParts } from "./toggles.js";
import { renderNodes } from "./dom.js";
import { block } from "./blocks.js";
import { taskBox } from "./markup.js";

interface Options {
  lex: typeof lexMessageMarkdown;
  resolved?: Token;
  fallback?: (token: Token, links?: Links) => DocumentFragment;
}

export function staticMarkdown(text: string, doc: Document, options: Options) {
  const { lex, resolved, fallback } = options;
  const notebook = lex === lexNotebookMarkdown;
  const display = { doc, reply: lex === lexMessageMarkdown };
  const parsed = resolved ? undefined : lex(text);
  const tokens = resolved ? [resolved] : parsed;
  const fragment = doc.createDocumentFragment();
  if (!tokens) {
    const notice = doc.createElement("small");
    notice.className = "markdown-notice";
    notice.textContent = "Too complex to format";
    const code = doc.createElement("code");
    code.className = "markdown-plain";
    code.textContent = text;
    fragment.append(notice, code);
    return fragment;
  }
  function append(parent: HTMLElement | DocumentFragment, token: Token) {
    if (token.type === "space" || (token.type === "html" && !token.raw.trim()))
      return true;
    if (token.type === "toggle") {
      // A separately lexed notebook body cannot resolve cell-wide references.
      if (notebook && parsed && Object.keys(parsed.links).length) return false;
      const parts = toggleParts(token.raw, display.reply);
      if (parts && (display.reply || !parts.label.includes("<"))) {
        const children = lex(parts.text, parsed?.links);
        if (children?.length) {
          const toggle = doc.createElement(notebook ? "div" : "details");
          toggle.className = "doc-toggle";
          if (!notebook && parts.open) toggle.setAttribute("open", "");
          const label = doc.createElement(notebook ? "div" : "summary");
          label.className = "doc-toggle-summary";
          label.innerHTML = parts.label;
          const body = doc.createElement("div");
          body.className = "doc-toggle-body";
          for (const child of children) if (!append(body, child)) return false;
          toggle.append(label, body);
          parent.append(toggle);
          return true;
        }
      }
    } else if (display.reply || !/<\/?u>/.test(token.raw)) {
      try {
        renderNodes(parent, [block(token, display)]);
        return true;
      } catch (error) {
        if (!(error instanceof RangeError)) throw error;
      }
    }
    if (!fallback) return false;
    parent.append(fallback(token, parsed?.links));
    return true;
  }
  for (const token of notebook || fallback ? toggleBlocks(tokens) : tokens)
    if (!append(fragment, token)) return;
  return finishStatic(fragment, notebook);
}

export function notebookMarkdown(text: string, cell: HTMLElement) {
  const fragment = staticMarkdown(text, cell.ownerDocument, {
    lex: lexNotebookMarkdown,
  });
  if (!fragment) return parseNotebookMarkdown(text);
  cell.replaceChildren(fragment);
  return cell.innerHTML;
}

export function markBlockedLink(link: HTMLAnchorElement) {
  link.classList.add("artifact-blocked-link");
  const label = link.ownerDocument.createElement("span");
  label.className = "artifact-link-host";
  label.textContent = " (link blocked)";
  link.after(label);
}

export function markExternalLink(link: HTMLAnchorElement) {
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  link.referrerPolicy = "no-referrer";
}

export function finishStatic(fragment: DocumentFragment, notebook = false) {
  const doc = fragment.ownerDocument;
  // The sandboxed preview strips link destinations and shows only the labels.
  if (!notebook)
    for (const link of fragment.querySelectorAll("a")) {
      const href = link.getAttribute("href");
      if (href == null && !link.classList.contains("artifact-blocked-link"))
        markBlockedLink(link);
      else if (href && /^(?:https?:|mailto:|tel:)/i.test(href))
        markExternalLink(link);
    }
  for (const p of fragment.querySelectorAll("li[data-checked] > p:first-child"))
    p.prepend(
      taskBox(
        doc,
        p.parentElement!.dataset.checked === "true",
        p.textContent ?? "",
      ),
    );
  for (const p of fragment.querySelectorAll('[data-tight="true"] > li > p'))
    p.replaceWith(...p.childNodes);
  for (const code of fragment.querySelectorAll("pre > code"))
    if (!code.textContent?.endsWith("\n")) code.append("\n");
  return fragment;
}
