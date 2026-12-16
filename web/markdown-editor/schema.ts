// Doc schema adapted from prosemirror-markdown 1.14.1 (MIT, see serializer.ts).
import { Schema, type NodeSpec } from "prosemirror-model";
import { nodes, marks } from "../markdown-model/index.js";
function list(tag: "ol" | "ul"): NodeSpec {
  return {
    group: "block",
    content: "list_item+",
    ...(tag === "ol" ? nodes.ordered_list : nodes.bullet_list),
    parseDOM: [
      {
        tag,
        getAttrs: (el) => ({
          tight: el.hasAttribute("data-tight"),
          order: Number(el.getAttribute("start") ?? 1),
        }),
      },
    ],
  };
}
export const schema: Schema = new Schema({
  nodes: {
    doc: {
      content: "block+",
      attrs: { trailing: { default: "" }, newline: { default: "\n" } },
    },
    paragraph: {
      group: "block",
      content: "inline*",
      parseDOM: [{ tag: "p" }],
      ...nodes.paragraph,
    },
    footnote: {
      group: "block",
      content: "inline*",
      ...nodes.footnote,
    },
    toggle: {
      group: "block",
      content: "toggle_summary toggle_body",
      isolating: true,
      ...nodes.toggle,
    },
    toggle_summary: {
      content: "inline*",
      isolating: true,
      ...nodes.toggle_summary,
    },
    toggle_body: {
      content: "block+",
      isolating: true,
      ...nodes.toggle_body,
    },
    blockquote: {
      group: "block",
      content: "block+",
      parseDOM: [{ tag: "blockquote" }],
      ...nodes.blockquote,
    },
    heading: {
      group: "block",
      content: "inline*",
      defining: true,
      parseDOM: [1, 2, 3, 4, 5, 6].map((level) => ({
        tag: `h${level}`,
        attrs: { level },
      })),
      ...nodes.heading,
    },
    code_block: {
      group: "block",
      content: "text*",
      marks: "",
      code: true,
      defining: true,
      parseDOM: [
        {
          tag: "pre",
          preserveWhitespace: "full",
          getAttrs: (el) => ({ params: el.dataset.params ?? "" }),
        },
      ],
      ...nodes.code_block,
    },
    table: {
      group: "block",
      content: "table_head table_body",
      isolating: true,
      ...nodes.table,
    },
    table_head: { content: "table_row", ...nodes.table_head },
    table_body: { content: "table_row*", ...nodes.table_body },
    table_row: { content: "table_cell+", ...nodes.table_row },
    table_cell: {
      content: "inline*",
      isolating: true,
      ...nodes.table_cell,
    },
    ordered_list: list("ol"),
    bullet_list: list("ul"),
    list_item: {
      defining: true,
      content: "block+",
      parseDOM: [
        {
          tag: "li",
          getAttrs: (el) => ({
            checked: el.hasAttribute("data-checked")
              ? el.getAttribute("data-checked") === "true"
              : null,
          }),
        },
      ],
      ...nodes.list_item,
    },
    math: {
      inline: true,
      group: "inline",
      ...nodes.math,
    },
    text: { group: "inline" },
    hard_break: {
      inline: true,
      group: "inline",
      selectable: false,
      parseDOM: [{ tag: "br" }],
      ...nodes.hard_break,
    },
    horizontal_rule: {
      group: "block",
      parseDOM: [{ tag: "hr" }],
      ...nodes.horizontal_rule,
    },
    as_written: {
      group: "block",
      atom: true,
      ...nodes.as_written,
    },
  },
  marks: {
    em: {
      parseDOM: [
        { tag: "em" },
        { tag: "i" },
        { style: "font-style=italic" },
        { style: "font-style=normal", clearMark: (m) => m.type.name === "em" },
      ],
      ...marks.em,
    },
    strong: {
      parseDOM: [
        { tag: "strong" },
        {
          tag: "b",
          getAttrs: (el) => el.style.fontWeight !== "normal" && null,
        },
        {
          style: "font-weight=400",
          clearMark: (m) => m.type.name === "strong",
        },
        {
          style: "font-weight",
          getAttrs: (weight) =>
            /^(bold(er)?|[5-9]\d{2,})$/.test(weight) && null,
        },
      ],
      ...marks.strong,
    },
    link: {
      inclusive: false,
      parseDOM: [
        {
          tag: "a[href]",
          getAttrs: (el) => ({
            href: el.getAttribute("href"),
            title: el.getAttribute("title"),
          }),
        },
      ],
      ...marks.link,
    },
    code: { code: true, parseDOM: [{ tag: "code" }], ...marks.code },
    note: marks.note,
    del: { parseDOM: [{ tag: "del" }, { tag: "s" }], ...marks.del },
    underline: { parseDOM: [{ tag: "u" }], ...marks.underline },
  },
});
