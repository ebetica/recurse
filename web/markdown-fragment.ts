// Resolve references before rendering. Unsupported reply blocks use the same
// message tokens, with HTML escaped and sanitized in an inert document.
import DOMPurify from "dompurify";
import type { Links, Token } from "marked";
import {
  lexMessageMarkdown,
  parseDocumentMarkdown,
  parseMessageMarkdown,
} from "../src/shared/markdown/index.js";
import {
  markBlockedLink,
  markExternalLink,
  staticMarkdown,
} from "./markdown-model/index.js";
import { wrapMarkdownTables } from "./util.js";

export function renderMarkdown(
  text: string,
  lex: typeof lexMessageMarkdown,
  resolved?: Token,
) {
  const doc = document.createElement("template").content.ownerDocument;
  const model = staticMarkdown(text, doc, {
    lex,
    resolved,
    fallback: lex === lexMessageMarkdown ? messageBlock : undefined,
  });
  const fragment = model ?? sanitize(parseDocumentMarkdown(text, resolved));
  wrapMarkdownTables(fragment);
  return { fragment, model: !!model };
}

function messageBlock(token: Token, links?: Links) {
  // A split HTML token still has the original block's text. Only re-lex slices.
  const split =
    token.type === "toggle" ||
    (token.type === "html" && token.raw !== token.text);
  return sanitize(
    parseMessageMarkdown(token.raw, split ? undefined : token, links),
  );
}

function sanitize(html: string) {
  const fragment = DOMPurify.sanitize(html, {
    ALLOWED_URI_REGEXP: /^(?!(?:javascript|vbscript|data):)/i,
    RETURN_DOM_FRAGMENT: true,
  });
  for (const removed of DOMPurify.removed) {
    if (
      "attribute" in removed &&
      removed.attribute?.name === "href" &&
      removed.attribute.value.trim() &&
      removed.from instanceof HTMLAnchorElement &&
      fragment.contains(removed.from)
    )
      markBlockedLink(removed.from);
  }
  for (const link of fragment.querySelectorAll<HTMLAnchorElement>("a[href]")) {
    if (!/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(link.getAttribute("href") || ""))
      continue;
    markExternalLink(link);
  }
  return fragment;
}
