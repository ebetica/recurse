// Link destinations belong to the document, not the editing session.
import { Plugin } from "prosemirror-state";
import { Decoration, DecorationSet } from "prosemirror-view";
import { lexDocumentMarkdown } from "../../src/shared/markdown/index.js";
import { followSection } from "../message-link.js";
import { readAgentLink, readArtifactLink } from "../deep-link.js";
import type { DocumentMarkdownOptions } from "../document-markdown.js";
import { scrollDocumentFragment } from "../document-scroll.js";

import { safeLink } from "../markdown-model/index.js";

// Bare URLs stay plain text in the saved Markdown, including after editing.
export function bareLinks(editing: () => boolean) {
  let previous: import("prosemirror-model").Node | undefined;
  let links = DecorationSet.empty;
  return new Plugin({
    props: {
      decorations({ doc }) {
        if (editing()) return null;
        if (doc === previous) return links;
        const marks: Decoration[] = [];
        doc.descendants((node, pos, parent) => {
          if (
            !node.text ||
            !/@|https?:\/\/|www\./i.test(node.text) ||
            parent?.type.spec.code ||
            node.marks.some((m) => m.type.spec.code || m.type.name === "link")
          )
            return;
          const first = lexDocumentMarkdown(node.text)?.[0];
          if (first?.type !== "paragraph" || !first.tokens) return;
          for (const token of first.tokens) {
            const end = pos + token.raw.length;
            if (
              token.type === "link" &&
              !/^[<[]/.test(token.raw) &&
              safeLink(token.href)
            )
              marks.push(
                Decoration.inline(pos, end, {
                  nodeName: "a",
                  href: token.href,
                  rel: "noopener noreferrer",
                  target: "_blank",
                  referrerpolicy: "no-referrer",
                }),
              );
            pos = end;
          }
        });
        previous = doc;
        links = DecorationSet.create(doc, marks);
        return links;
      },
    },
  });
}

export function documentLink(
  root: HTMLElement,
  options: DocumentMarkdownOptions,
  href: string,
  editing: () => boolean,
) {
  if (!href || /[\x00-\x20\\]/.test(href)) return;
  if (/^(?:https?:\/\/|mailto:)/i.test(href)) {
    const link = document.createElement("a");
    link.href = href;
    link.rel = "noopener noreferrer";
    link.referrerPolicy = "no-referrer";
    link.target = "_blank";
    link.onclick = (event) => {
      if (editing()) event.preventDefault();
    };
    return link;
  }
  if (/^(?:[a-z][\w+.-]*:|\/)/i.test(href)) return;
  const [name, ...parts] = href.split("#");
  const fragment = parts.length ? `#${parts.join("#")}` : "";
  const resolved = name
    ? options.resolveRelative?.(name, false, fragment)
    : fragment;
  const link = document.createElement("a");
  if (!resolved) {
    link.className = "artifact-blocked-link";
    return link;
  }
  link.onmousedown = (e) => {
    if (options.artifactId && editing() && !e.button) e.preventDefault();
  };
  if (resolved.startsWith("#")) {
    link.href = resolved;
    if (name) link.className = "artifact-page-link";
    if (!readArtifactLink(resolved) && !readAgentLink(resolved).present)
      link.onclick = (e) => {
        if (options.artifactId || !editing())
          followSection(link, e, () => scrollDocumentFragment(root, resolved));
        else e.preventDefault();
      };
  } else {
    link.href = resolved + fragment;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.onclick = (e) => {
      if (
        !e.defaultPrevented &&
        e.button === 0 &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.shiftKey &&
        !e.altKey &&
        options.openRelative?.(name!, fragment)
      )
        e.preventDefault();
    };
  }
  return link;
}
