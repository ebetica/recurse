// The editor and plain DOM renderer consume the same tag, attribute and content-hole definitions.
import { MATH_PLACEHOLDER_ATTR } from "../../src/shared/markdown/index.js";

export function safeLink(href: string, display = false): boolean {
  return (
    !!href &&
    !/[\x00-\x20\\]/.test(href) &&
    ((display && /^(?:\/(?!\/)|tel:)/i.test(href)) ||
      /^(?:https?:\/\/|mailto:|(?!(?:[a-z][\w+.-]*:|\/)))/i.test(href))
  );
}

export function taskBox(doc: Document, checked: boolean, label: string) {
  const box = doc.createElement("input");
  box.type = "checkbox";
  box.className = "doc-task";
  if (checked) box.setAttribute("checked", "");
  box.disabled = true;
  box.setAttribute("aria-label", label.trim() || "Task");
  return box;
}

export type Attrs = Record<string, unknown>;
export type Tag = [string, ...(Tag | Attrs | 0 | string)[]];
type Definition = {
  attrs?: Record<string, object>;
  toDOM: (node: { attrs: Attrs }) => Tag;
};

function list(tag: "ol" | "ul"): Definition {
  return {
    attrs: {
      tight: { default: false },
      ...(tag === "ol" && { order: { default: 1 } }),
    },
    toDOM: ({ attrs }) => [
      tag,
      {
        start: attrs.order === 1 ? null : attrs.order,
        "data-tight": attrs.tight || null,
      },
      0,
    ],
  };
}
export const nodes = {
  paragraph: { toDOM: () => ["p", 0] },
  footnote: {
    attrs: { number: {} },
    toDOM: ({ attrs }) => [
      "p",
      { id: `fn-${attrs.number}` },
      ["sup", String(attrs.number)],
      " ",
      ["span", 0],
    ],
  },
  toggle: {
    attrs: { start: {}, middle: {}, end: {}, open: {} },
    toDOM: () => ["div", { class: "doc-toggle" }, 0],
  },
  toggle_summary: {
    toDOM: () => ["div", { class: "doc-toggle-summary" }, 0],
  },
  toggle_body: {
    attrs: { trailing: { default: "" }, newline: { default: "\n" } },
    toDOM: () => ["div", { class: "doc-toggle-body" }, 0],
  },
  blockquote: { toDOM: () => ["blockquote", 0] },
  heading: {
    attrs: { level: { default: 1, validate: "number" } },
    toDOM: ({ attrs }) => [`h${attrs.level}`, 0],
  },
  code_block: {
    attrs: { params: { default: "" } },
    toDOM: ({ attrs }) => [
      "pre",
      { "data-params": attrs.params || null },
      ["code", 0],
    ],
  },
  table: {
    attrs: { lines: { default: [] } },
    toDOM: () => ["div", { class: "table-scroll" }, ["table", 0]],
  },
  table_head: { toDOM: () => ["thead", 0] },
  table_body: { toDOM: () => ["tbody", 0] },
  table_row: { toDOM: () => ["tr", 0] },
  table_cell: {
    attrs: { header: { default: false }, align: { default: null } },
    toDOM: ({ attrs }) => [
      attrs.header ? "th" : "td",
      { align: attrs.align },
      0,
    ],
  },
  ordered_list: list("ol"),
  bullet_list: list("ul"),
  list_item: {
    attrs: { checked: { default: null } },
    toDOM: ({ attrs }) => ["li", { "data-checked": attrs.checked }, 0],
  },
  math: {
    attrs: { payload: {} },
    toDOM: ({ attrs }) => ["span", { [MATH_PLACEHOLDER_ATTR]: attrs.payload }],
  },
  image: { toDOM: ({ attrs }) => ["img", attrs] },
  hard_break: { toDOM: () => ["br"] },
  horizontal_rule: { toDOM: () => ["div", ["hr"]] },
  as_written: {
    attrs: { text: { default: "" } },
    toDOM: ({ attrs }) => ["pre", String(attrs.text)],
  },
} satisfies Record<string, Definition>;
export const marks = {
  em: { toDOM: () => ["em"] },
  strong: { toDOM: () => ["strong"] },
  link: {
    attrs: { href: {}, title: { default: null } },
    toDOM: ({ attrs }) => [
      "a",
      {
        title: attrs.title,
        href:
          typeof attrs.href === "string" && safeLink(attrs.href, true)
            ? attrs.href
            : null,
      },
      0,
    ],
  },
  code: { toDOM: () => ["code"] },
  note: {
    attrs: { number: {} },
    toDOM: ({ attrs }) => ["sup", ["a", { href: `#fn-${attrs.number}` }, 0]],
  },
  del: { toDOM: () => ["del", 0] },
  underline: { toDOM: () => ["u", 0] },
} satisfies Record<string, Definition>;
