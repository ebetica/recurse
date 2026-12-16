// Convert Marked tokens to the same structured content for Doc editing and plain DOM.
import type { Token, Tokens } from "marked";
import { marks, type nodes, type Attrs, safeLink } from "./markup.js";
export interface Mark {
  type: keyof typeof marks;
  attrs: Attrs;
}
export interface DocNode {
  type: keyof typeof nodes | "text";
  attrs: Attrs;
  marks?: Mark[];
  text?: string;
  content?: DocNode[];
}

const order = Object.keys(marks);
function add(active: Mark[], type: Mark["type"], attrs: Attrs = {}) {
  return [...active.filter((m) => m.type !== type), { type, attrs }].sort(
    (a, b) => order.indexOf(a.type) - order.indexOf(b.type),
  );
}
function text(value: string, marks?: Mark[]): DocNode {
  if (!value) throw new RangeError("Empty text");
  return { type: "text", attrs: {}, text: value, marks };
}
function node(
  type: keyof typeof nodes,
  attrs: Attrs | null = null,
  content?: DocNode[],
  marks?: Mark[],
): DocNode {
  return { type, attrs: attrs ?? {}, content, marks };
}

export function rowParts(line: string) {
  const parts = [];
  let start = 0;
  for (const match of line.matchAll(/\\.|\|/g)) {
    if (match[0] !== "|") continue;
    parts.push(line.slice(start, match.index));
    start = match.index + 1;
  }
  parts.push(line.slice(start));
  return parts;
}

interface Display {
  doc: Document;
  reply?: boolean;
}

function decode(doc: Document, value: string) {
  if (!value.includes("&")) return value;
  let decoder: HTMLElement | undefined;
  return value.replace(/&(?:#\d+|#x[\da-f]+|\w+);/gi, (entity) => {
    decoder ??= doc.createElement("span");
    decoder.innerHTML = entity;
    return decoder.textContent!;
  });
}

function inline(
  tokens: Token[],
  display: Display | undefined,
  marks: Mark[] = [],
): DocNode[] {
  return tokens.flatMap((token): DocNode[] => {
    switch (token.type) {
      case "image": {
        if (!display) break;
        const src = decode(display.doc, token.href);
        const blocked = /^(?:javascript|vbscript):/i.test(
          src.replace(/[\s\x00-\x1f\u180e\u200b-\u2027]/g, ""),
        );
        return [
          node(
            "image",
            {
              src: blocked ? null : src,
              alt: decode(display.doc, token.text),
              title: token.title ? decode(display.doc, token.title) : null,
            },
            undefined,
            marks,
          ),
        ];
      }
      case "html":
        if (display?.reply) return [text(token.raw, marks)];
        if (token.raw === "<u>") marks = add(marks, "underline");
        else if (token.raw === "</u>")
          marks = marks.filter((mark) => mark.type !== "underline");
        else break;
        return [];
      case "math-block":
      case "math-inline":
        if (!display) break;
        if (token.literal) return [text(token.raw, marks)];
        return [
          node(
            "math",
            {
              payload: JSON.stringify({
                tex: token.text,
                displayMode: token.displayMode,
                raw: token.raw,
              }),
            },
            undefined,
            marks,
          ),
        ];
      case "text":
        if (/&(?:#\d+|#x[\da-f]+|\w+);/i.test(token.raw)) {
          if (!display) break;
          return [text(decode(display.doc, token.raw), marks)];
        }
        return [text(token.raw, marks)];
      case "escape":
        return [text(token.raw.slice(1), marks)];
      case "codespan":
        return [
          text(
            token.raw
              .replace(/^`+|`+$/g, "")
              .replaceAll("\n", " ")
              .replace(/^ (.*\S.*) $/, "$1"),
            add(marks, "code"),
          ),
        ];
      case "br":
        return [node("hard_break", null, undefined, marks)];
      case "del":
      case "strong":
      case "em":
        return inline(token.tokens!, display, add(marks, token.type));
      case "link": {
        if ("note" in token) {
          if (!display) break;
          return [text(token.text, add(marks, "note", { number: token.note }))];
        }
        if (!display && !/^[<[]/.test(token.raw))
          return [text(token.raw, marks)];
        const href = display ? decode(display.doc, token.href) : token.href;
        if (
          (!safeLink(href, !!display) &&
            !(display && /^(?:javascript|data|vbscript):/i.test(href))) ||
          (!display &&
            /^(?:https?:\/\/|\/\/|(?:[a-z0-9-]+\.)+[a-z]{2,}(?=[:/?#]|$))/i.test(
              token.text,
            ))
        )
          break;
        const title =
          display && token.title
            ? decode(display.doc, token.title)
            : (token.title ?? null);
        return inline(
          token.tokens!,
          display,
          add(marks, "link", { href, title }),
        );
      }
    }
    throw new RangeError(token.type);
  });
}

export function block(token: Token, display?: Display): DocNode {
  switch (token.type) {
    case "html":
      if (display?.reply && token.text === token.raw) return text(token.raw);
      break;
    case "hr":
      if (display) return node("horizontal_rule");
      break;
    case "math-block":
      return node("paragraph", null, inline([token], display));
    case "text":
    case "paragraph":
      if ("note" in token) {
        if (!display) break;
        return node(
          "footnote",
          { number: token.note },
          inline(token.tokens!, display),
        );
      }
      return node(
        "paragraph",
        null,
        inline(
          "tokens" in token && token.tokens ? token.tokens : [token],
          display,
        ),
      );
    case "heading":
      return node(
        "heading",
        { level: token.depth },
        inline(token.tokens!, display),
      );
    case "code":
      if (/^(mermaid|html-embed|math)\b/i.test(token.lang ?? "")) break;
      return node(
        "code_block",
        { params: token.lang ?? "" },
        token.text ? [text(token.text)] : undefined,
      );
    case "blockquote":
    case "list_item": {
      const children = token.tokens!.filter((child) => child.type !== "space");
      if (!children.length) break;
      return node(
        token.type,
        token.type === "list_item" && token.task
          ? { checked: token.checked }
          : null,
        children.map((child) => block(child, display)),
      );
    }
    case "table": {
      const table = token as Tokens.Table;
      // Marked pads short rows and drops extra cells. Only the editor needs
      // the original column boundaries for lossless serialization.
      const lines = display ? [] : table.raw.replace(/\n+$/, "").split("\n");
      for (const line of lines) {
        const parts = rowParts(line);
        if (!parts[0]!.trim()) parts.shift();
        if (!parts.at(-1)?.trim()) parts.pop();
        if (parts.length !== table.header.length)
          throw new RangeError(token.type);
      }
      const row = (cells: Tokens.TableCell[], header = false) =>
        node(
          "table_row",
          null,
          cells.map((cell, index) =>
            node(
              "table_cell",
              { header, align: table.align[index] },
              inline(cell.tokens, display),
            ),
          ),
        );
      return node("table", { lines }, [
        node("table_head", null, [row(table.header, true)]),
        node(
          "table_body",
          null,
          table.rows.map((cells) => row(cells)),
        ),
      ]);
    }
    case "list": {
      const list = token as Tokens.List;
      return node(
        list.ordered ? "ordered_list" : "bullet_list",
        { ...(list.ordered && { order: list.start }), tight: !list.loose },
        list.items.map((item) => block(item, display)),
      );
    }
  }
  throw new RangeError(token.type);
}
