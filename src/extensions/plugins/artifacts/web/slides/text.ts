// A slide accepts formatting, not links, controls or resources from Markdown.
import DOMPurify from "dompurify";
import {
  documentParser,
  lexDocumentMarkdown,
  MATH_PLACEHOLDER_ATTR,
  MAX_TEX_LENGTH,
  parseDocumentMarkdown,
} from "recurse/markdown";
import { withinSlideTableBudget } from "../../protocol";

function parse(text: string) {
  if (!text.includes("[^")) return parseDocumentMarkdown(text);
  const notes = new Map<string, number>();
  const parser = documentParser({
    extensions: [
      {
        name: "note",
        level: "block",
        tokenizer(source) {
          const hit =
            /^ {0,3}\[\^([^\]\s]+)\]:[ \t]+([^\n]+)((?:\n(?: {4}|\t)[^\n]+)*)\n*/.exec(
              source,
            );
          if (!hit || notes.has(hit[1])) return;
          const number = notes.size + 1;
          notes.set(hit[1], number);
          const value = hit[2] + hit[3].replace(/\n(?: {4}|\t)/g, "\n");
          return {
            type: "paragraph",
            raw: hit[0],
            tokens: this.lexer.inline(`<sup>${number}</sup> ${value}`),
          };
        },
      },
      {
        name: "reference",
        level: "inline",
        tokenizer(source) {
          const hit = /^\[\^([^\]\s]+)\]/.exec(source);
          const number = hit && notes.get(hit[1]);
          if (!number) return;
          return { type: "html", raw: hit[0], text: `<sup>${number}</sup>` };
        },
      },
    ],
  });
  const tokens = lexDocumentMarkdown(text, parser);
  return tokens ? parser.parser(tokens) : parseDocumentMarkdown(text);
}

let library: Promise<typeof import("katex")> | undefined;
export async function typeset(root: ParentNode) {
  const placeholders = root.querySelectorAll(`span[${MATH_PLACEHOLDER_ATTR}]`);
  if (!placeholders.length) return;
  const { default: katex } = await (library ??= import("katex"));
  for (const span of placeholders) {
    const encoded = span.getAttribute(MATH_PLACEHOLDER_ATTR);
    if (!encoded) continue;
    span.removeAttribute(MATH_PLACEHOLDER_ATTR);
    try {
      const { tex, raw, displayMode } = JSON.parse(encoded);
      if (
        typeof raw !== "string" ||
        typeof tex !== "string" ||
        typeof displayMode !== "boolean"
      )
        continue;
      span.textContent = raw;
      if (tex.length > MAX_TEX_LENGTH) continue;
      const html = katex.renderToString(tex, {
        displayMode,
        output: "html",
        throwOnError: true,
        trust: false,
        globalGroup: false,
        maxExpand: 1000,
        maxSize: 500,
        strict: "ignore",
      });
      if (html.length <= 100_000) {
        const template = document.createElement("template");
        template.innerHTML = html;
        span.replaceWith(template.content);
      }
    } catch {
      span.replaceWith(span.textContent ?? "");
    }
  }
}

export function staticText(
  text: string,
  token?: Parameters<typeof parseDocumentMarkdown>[1],
) {
  if (!withinSlideTableBudget(text)) return document.createTextNode(text);
  const fragment = DOMPurify.sanitize(
    token ? parseDocumentMarkdown(text, token) : parse(text),
    {
      ALLOWED_TAGS:
        "p br hr strong b i em u del s sub sup h1 h2 h3 h4 h5 h6 blockquote pre code ol ul li table thead tbody tr td th span a".split(
          " ",
        ),
      ALLOWED_ATTR: [MATH_PLACEHOLDER_ATTR, "href"],
      ALLOW_DATA_ATTR: false,
      ALLOW_ARIA_ATTR: false,
      ALLOWED_URI_REGEXP: /^(?!(?:javascript|vbscript|data):)/i,
      RETURN_DOM_FRAGMENT: true,
    },
  );
  for (const removed of DOMPurify.removed) {
    if (
      "attribute" in removed &&
      removed.attribute?.name === "href" &&
      removed.attribute.value.trim() &&
      removed.from instanceof HTMLAnchorElement
    )
      removed.from.after(" (link blocked)");
  }
  for (const node of fragment.querySelectorAll("*")) {
    node.removeAttribute("href");
    if (node.matches(`span[${MATH_PLACEHOLDER_ATTR}]`)) {
      if (node.parentNode === fragment) {
        const p = document.createElement("p");
        node.replaceWith(p);
        p.append(node);
      }
      continue;
    }
    node.removeAttribute(MATH_PLACEHOLDER_ATTR);
    if (node.matches("span,a")) node.replaceWith(...node.childNodes);
  }
  for (const block of [
    fragment,
    ...fragment.querySelectorAll("ul,ol,table,thead,tbody,tr,blockquote"),
  ])
    for (const node of Array.from(block.childNodes))
      if (node.nodeType === Node.TEXT_NODE && !node.textContent?.trim())
        node.remove();
  void typeset(fragment).catch(() => {
    library = undefined;
  });
  return fragment;
}
