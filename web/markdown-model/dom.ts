// Expand the shared tag definitions. Zero marks where child content goes.
import type { DocNode, Mark } from "./blocks.js";
import { nodes, marks, type Tag } from "./markup.js";

function append(parent: HTMLElement | DocumentFragment, [name, ...parts]: Tag) {
  const element = parent.ownerDocument.createElement(name);
  parent.append(element);
  let hole: HTMLElement | undefined;
  for (const part of parts) {
    if (part === 0) hole = element;
    else if (typeof part === "string") element.append(part);
    else if (Array.isArray(part)) hole = append(element, part);
    else
      for (const [key, value] of Object.entries(part))
        if (value != null) element.setAttribute(key, String(value));
  }
  return hole ?? element;
}

function same(a: Mark, b: Mark) {
  return (
    a === b ||
    (a.type === b.type &&
      (a.attrs === b.attrs ||
        Object.keys(a.attrs).every((k) => a.attrs[k] === b.attrs[k])))
  );
}

export function renderNodes(
  parent: HTMLElement | DocumentFragment,
  content: DocNode[],
) {
  const active: { mark: Mark; inside: HTMLElement }[] = [];
  for (const child of content) {
    const next = child.marks ?? [];
    let keep = 0;
    while (
      keep < active.length &&
      keep < next.length &&
      same(active[keep]!.mark, next[keep]!)
    )
      keep++;
    active.length = keep;
    let inside = active.at(-1)?.inside ?? parent;
    for (; keep < next.length; keep++) {
      const mark = next[keep]!;
      inside = append(inside, marks[mark.type].toDOM(mark));
      active.push({ mark, inside });
    }
    if (child.type === "text") inside.append(child.text!);
    else {
      const hole = append(inside, nodes[child.type].toDOM(child));
      if (child.content) renderNodes(hole, child.content);
    }
  }
}
