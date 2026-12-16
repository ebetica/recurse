// Preserve the original summary and body markup until edited.
import { DOMParser, DOMSerializer, type Node } from "prosemirror-model";
import { toggleParts } from "../markdown-model/index.js";
import { schema } from "./schema.js";

const originals = new WeakMap<Node, string>();

export function parseToggle(raw: string, parse: (text: string) => Node) {
  const parts = toggleParts(raw);
  if (!parts) return;
  const { label, text, ...attrs } = parts;
  const template = document.createElement("template");
  template.innerHTML = label;
  const summary = DOMParser.fromSchema(schema).parse(template.content, {
    topNode: schema.node("toggle_summary"),
    preserveWhitespace: true,
  });
  originals.set(summary, label);
  const parsed = parse(text);
  const body = schema.node(
    "toggle_body",
    {
      ...parsed.attrs,
      newline: raw.match(/\r\n?|\n/)?.[0] ?? parsed.attrs.newline,
    },
    parsed.content,
  );
  originals.set(body, text);
  return schema.node("toggle", attrs, [summary, body]);
}

export function toggleText(node: Node, serialize: (body: Node) => string) {
  const summary = node.child(0);
  let label = originals.get(summary);
  if (label === undefined) {
    const container = document.createElement("div");
    container.append(
      DOMSerializer.fromSchema(schema).serializeFragment(summary.content),
    );
    label = container.innerHTML;
    originals.set(summary, label);
  }
  const { start, middle, end } = node.attrs;
  const body = node.child(1);
  let content = originals.get(body);
  if (content === undefined) {
    const gap = body.attrs.newline.repeat(2);
    content = serialize(body);
    if (!middle.endsWith(gap)) content = gap + content;
    if (!content.endsWith(gap)) content += gap;
  }
  return start + label + middle + content + end;
}
