// Markdown is the source of truth. Only reserialize changed top-level blocks;
// keep original punctuation, whitespace and line endings everywhere else.
import { Lexer, type Token } from "marked";
import type { Node } from "prosemirror-model";
import type { Transaction } from "prosemirror-state";
import { lexDoc } from "../document-lexer.js";
import { block, rowParts, toggleBlocks } from "../markdown-model/index.js";
import { schema } from "./schema.js";
import { parseToggle, toggleText } from "./toggles.js";
import { defaultMarkdownSerializer, MarkdownSerializer } from "./serializer.js";
export { schema };
export { safeLink } from "../markdown-model/index.js";

// Cell nodes are immutable. Reuse their original Markdown until edited.
const originalCells = new WeakSet<Node>();
const serializer = new MarkdownSerializer(
  {
    ...defaultMarkdownSerializer.nodes,
    bullet_list(state, node) {
      state.renderList(node, "  ", () => "- ");
    },
    list_item(state, node) {
      if (node.attrs.checked != null)
        state.write(node.attrs.checked ? "[x] " : "[ ] ");
      state.renderContent(node);
    },
    toggle(state, node) {
      state.text(
        toggleText(node, serializeMarkdown).replace(/\r\n?/g, "\n"),
        false,
      );
      state.closeBlock(node);
    },
    table_cell(state, node) {
      state.renderInline(node);
    },
    table(state, node) {
      const lines: string[] = node.attrs.lines.slice();
      const writeRow = (row: Node, index: number) => {
        const parts = rowParts(lines[index]!);
        const offset = parts[0]!.trim() ? 0 : 1;
        row.forEach((cell, _, column) => {
          if (originalCells.has(cell)) return;
          const value = serializer
            .serialize(schema.node("table_row", null, cell))
            .replaceAll("|", "\\|");
          const at = offset + column,
            raw = parts[at]!;
          parts[at] = raw.replace(raw.trim(), () => value);
        });
        if (offset + row.childCount === parts.length && !parts.at(-1)!.trim())
          parts.push("");
        // A pasted heading, list marker or HTML block must not start a new block.
        if (!offset && !originalCells.has(row.child(0))) parts.unshift("");
        lines[index] = parts.join("|");
      };
      writeRow(node.child(0).child(0), 0);
      node.child(1).forEach((row, _, index) => writeRow(row, index + 2));
      state.text(lines.join("\n"), false);
      state.closeBlock(node);
    },
    as_written(state, node) {
      state.text(node.attrs.text.replace(/\r\n?/g, "\n"), false);
      state.closeBlock(node);
    },
  },
  {
    ...defaultMarkdownSerializer.marks,
    del: { open: "~~", close: "~~", expelEnclosingWhitespace: true },
    underline: { open: "<u>", close: "</u>" },
  },
);
interface Source {
  raw: string;
  before: string;
  index: number;
  original: Node;
}
const sources = new WeakMap<Node, Source>();

export function blockAtOffset(doc: Node, offset: number) {
  let pos = 0,
    cursor = 0;
  doc.forEach((node, start) => {
    const source = sources.get(node);
    cursor += source?.before.length ?? 2;
    if (cursor <= offset) pos = start;
    cursor += source?.raw.length ?? node.textContent.length;
  });
  return pos;
}

function parseBlock(
  raw: string,
  referenced?: Map<string, Token>,
  token?: Token,
): Node {
  if (token?.type === "toggle") {
    const toggle = parseToggle(raw, (text) =>
      parseDocument(text, true, referenced),
    );
    if (toggle) return toggle;
  }
  if (
    token &&
    !/\$[^$]+\$|\[\^|\\[([]/.test(raw) &&
    new Set(raw.match(/\r\n?|\n/g)).size <= 1
  ) {
    try {
      const node = schema.nodeFromJSON(block(token));
      node.check();
      node.descendants((child) => {
        if (child.type === schema.nodes.table_cell) originalCells.add(child);
      });
      if (node.type === schema.nodes.table) return node;
      if (
        serializer.serialize(schema.node("doc", null, node)) ===
        raw.replace(/\r\n?/g, "\n")
      )
        return node;
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
    }
  }
  return schema.node("as_written", { text: raw });
}

export function parseMarkdown(
  text: string,
  disclosures = true,
  referenced?: Map<string, Token>,
): Node {
  referenced?.clear();
  return parseDocument(text, disclosures, referenced);
}

function parseDocument(
  text: string,
  disclosures: boolean,
  referenced?: Map<string, Token>,
): Node {
  const blocks: Node[] = [];
  let end = 0;
  function add(start: number, stop: number, token?: Token) {
    while (stop > start && /[\r\n]/.test(text[stop - 1]!)) stop--;
    if (stop <= start) return;
    if (!token && !text.slice(start, stop).trim()) return;
    const raw = text.slice(start, stop);
    const node = parseBlock(raw, referenced, token);
    if (
      token &&
      references?.has(token) &&
      node.type === schema.nodes.as_written
    )
      referenced?.set(raw, token);
    sources.set(node, {
      raw,
      before: text.slice(end, start),
      index: blocks.length,
      original: node,
    });
    blocks.push(node);
    end = start + raw.length;
  }
  const front =
    /^---\r?\n[\s\S]*?\r?\n(?:---|\.\.\.)(?:\r?\n|$)/.exec(text)?.[0] ?? "";
  const input = text.slice(front.length);
  const tokens = lexDoc(input);
  const references =
    referenced &&
    tokens &&
    (Object.keys(tokens.links).length || input.includes("[^"))
      ? new Set(tokens)
      : undefined;
  if (front) add(0, front.length);
  const source = input
    .replace(/\r\n?/g, "\n")
    .replace(
      /^( *)(\t+)/gm,
      (_, spaces, tabs) => spaces + "    ".repeat(tabs.length),
    );
  let cursor = 0,
    offset = front.length;
  function advance(to: number) {
    while (cursor < to) {
      if (text.startsWith("\r\n", offset)) offset++;
      cursor += text[offset] === "\t" && source[cursor] === " " ? 4 : 1;
      offset++;
    }
    return offset;
  }
  for (const token of disclosures
    ? toggleBlocks(tokens ?? [])
    : (tokens ?? [])) {
    let def;
    while (
      !source.startsWith(token.raw, cursor) &&
      (def = Lexer.rules.block.gfm.def.exec(source.slice(cursor)))
    ) {
      add(offset, advance(cursor + def[0].length));
    }
    if (!source.startsWith(token.raw, cursor)) break;
    const from = offset;
    advance(cursor + token.raw.length);
    if (token.type !== "space") add(from, offset, token);
  }
  add(offset, text.length);
  if (!blocks.length) blocks.push(schema.node("paragraph"));
  return schema.node(
    "doc",
    {
      trailing: text.slice(end),
      newline: text.match(/\r\n|\r|\n/)?.[0] ?? "\n",
    },
    blocks,
  );
}

// A textarea exposes LF even for CRLF and mixed-ending files. Splice the
// changed range into the original instead of replacing untouched endings.
export function sourceEdit(original: string, value: string): string {
  if (!original.includes("\r")) return value;
  const normalized = original.replace(/\r\n?/g, "\n");
  let start = 0,
    end = 0;
  while (start < normalized.length && normalized[start] === value[start])
    start++;
  while (
    end < Math.min(normalized.length, value.length) - start &&
    normalized.at(-end - 1) === value.at(-end - 1)
  )
    end++;
  const offset = (index: number) => {
    let pos = 0;
    for (let i = 0; i < index; i++) {
      if (original[pos] === "\r" && original[pos + 1] === "\n") pos++;
      pos++;
    }
    return pos;
  };
  const prefix = original.slice(0, offset(start));
  const suffix = original.slice(offset(normalized.length - end));
  const newline =
    prefix.match(/\r\n?|\n/g)?.at(-1) ??
    suffix.match(/\r\n?|\n/)?.[0] ??
    original.match(/\r\n?|\n/)![0];
  return (
    prefix +
    value.slice(start, value.length - end).replaceAll("\n", newline) +
    suffix
  );
}

// Map the inside of each new block back to the old document. The opening
// token itself can be replaced by any formatting command or input rule.
export function mapSources(tr: Transaction) {
  const back = tr.mapping.invert();
  tr.doc.descendants((node, pos, parent) => {
    if (sources.has(node)) return false;
    if (parent?.type === schema.nodes.toggle)
      return node.type === schema.nodes.toggle_body;
    const inside = node.isLeaf ? pos : pos + 1;
    const prior = tr.before.resolve(back.map(inside));
    const depth = parent === tr.doc ? 0 : 2;
    const old =
      prior.depth >= depth && prior.node(depth).maybeChild(prior.index(depth));
    const source = old && sources.get(old);
    if (source) sources.set(node, source);
    return node.type === schema.nodes.toggle;
  });
}

function format(node: Node, newline: string): string {
  if (node.type.name === "as_written") return node.attrs.text;
  if (node.type.name === "toggle") return toggleText(node, serializeMarkdown);
  // A quote can include verbatim blocks. Prefix their lines without
  // passing the raw line endings through a second normalization step.
  if (node.type.name === "blockquote") {
    return node.content.content
      .map(
        (child) => "> " + format(child, newline).replace(/(\r\n?|\n)/g, "$1> "),
      )
      .join(newline + ">" + newline);
  }
  return serializer
    .serialize(schema.node("doc", null, [node]))
    .replaceAll("\n", newline);
}

// Source offsets include markup and line endings. Inside a plain text block
// the caret maps exactly; for structured blocks keep it in the same block.
export function markdownCaret(
  doc: Node,
  head: number,
  from: "source" | "formatted",
) {
  let mapped = 0;
  serializeMarkdown(doc, (node, pos, start, raw) => {
    if (head < (from === "source" ? start : pos)) return;
    const prefix = node.isTextblock ? raw.indexOf(node.textContent) : -1;
    if (prefix < 0) {
      mapped = from === "source" ? pos : start;
      return;
    }
    const source = start + prefix;
    const formatted = pos + 1;
    const offset = head - (from === "source" ? source : formatted);
    mapped =
      (from === "source" ? formatted : source) +
      Math.min(node.content.size, Math.max(0, offset));
  });
  return mapped;
}

export function serializeMarkdown(
  doc: Node,
  visit?: (node: Node, pos: number, start: number, raw: string) => void,
): string {
  let result = "";
  doc.forEach((node, pos, index) => {
    const source = sources.get(node);
    const prior = index ? doc.child(index - 1) : null;
    const previous = prior && sources.get(prior);
    result +=
      source &&
      (index === 0) === (source.index === 0) &&
      (!prior ||
        (previous !== source && source.before.split(/\r\n?|\n/).length > 2) ||
        (previous?.index === source.index - 1 &&
          (node.type === schema.nodes.heading ||
            (source.original.type === node.type &&
              (prior.type === schema.nodes.heading ||
                previous.original.type === prior.type)))))
        ? source.before
        : index
          ? doc.attrs.newline.repeat(2)
          : "";
    const raw = source?.original.eq(node)
      ? source.raw
      : format(
          node,
          source?.raw.match(/\r\n?|\n/)?.[0] ??
            source?.before.match(/\r\n?|\n/g)?.at(-1) ??
            doc.attrs.newline,
        );
    visit?.(node, pos, result.length, raw);
    result += raw;
  });
  return result + doc.attrs.trailing;
}
