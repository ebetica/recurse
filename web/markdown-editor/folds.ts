// Section folds and task checkboxes.
import type { Node } from "prosemirror-model";
import { taskBox } from "../markdown-model/index.js";
import { Plugin, PluginKey, TextSelection } from "prosemirror-state";
import { Decoration, DecorationSet, type EditorView } from "prosemirror-view";

import { foldButton, sectionLayout } from "../document-markdown.js";
import { wrapsTableText } from "../util.js";

const key = new PluginKey<{
  folded: Set<number>;
  decorations: DecorationSet;
}>();

function sections(doc: Node, folded: Set<number>) {
  const decorations: Decoration[] = [];
  const visit = sectionLayout();
  const level = (node: Node) =>
    node.type.name === "heading" ? node.attrs.level : 0;
  doc.forEach((node, pos, index) => {
    const disclosure = node.type.name === "toggle";
    const closed = folded.has(pos);
    const next = doc.maybeChild(index + 1);
    const action = visit(level(node), next ? level(next) : undefined, closed);
    if (action === "hidden") {
      decorations.push(
        Decoration.node(pos, pos + node.nodeSize, { class: "doc-folded" }),
      );
      return;
    }
    if (!disclosure && action !== "fold") return;
    const label = disclosure ? node.child(0).textContent : node.textContent;
    const offset = disclosure ? 2 : 1;
    if (!disclosure && node.textContent)
      decorations.push(
        Decoration.node(pos, pos + node.nodeSize, {
          "aria-label": node.textContent,
        }),
      );
    decorations.push(
      Decoration.widget(
        pos + offset,
        (view, getPos) => {
          const button = foldButton(label, closed, () => {
            const start = getPos();
            if (start === undefined) return;
            const heading = button.parentElement;
            const tr = view.state.tr.setMeta(key, start - offset);
            if (!closed) tr.setSelection(TextSelection.create(tr.doc, start));
            view.dispatch(tr);
            heading
              ?.querySelector<HTMLButtonElement>(".doc-fold")
              ?.focus({ preventScroll: true });
          });
          return button;
        },
        {
          key: `${offset}:${closed}:${label}`,
          side: -1,
          stopEvent: () => true,
        },
      ),
    );
  });
  doc.descendants((node, pos) => {
    if (node.type.name === "table") {
      const wrap = new Set<number>();
      node.descendants((cell, _, __, index) => {
        if (!cell.isTextblock) return true;
        if (wrapsTableText(cell.textContent)) wrap.add(index);
        return false;
      });
      if (wrap.size)
        node.descendants((cell, offset, _, index) => {
          if (!cell.isTextblock) return true;
          if (wrap.has(index)) {
            const at = pos + 1 + offset;
            decorations.push(
              Decoration.node(at, at + cell.nodeSize, {
                class: "table-wrap-text",
              }),
            );
          }
          return false;
        });
      return false;
    }
    if (
      node.type.name === "list_item" &&
      node.attrs.checked != null &&
      node.firstChild?.type.name === "paragraph"
    ) {
      const label = node.firstChild.textContent.trim() || "Task";
      decorations.push(
        Decoration.widget(
          pos + 2,
          (view, getPos) => {
            const box = taskBox(document, node.attrs.checked, label);
            box.disabled = !view.editable;
            box.onchange = () => {
              const at = getPos();
              if (at === undefined || !view.editable) {
                box.checked = node.attrs.checked;
                return;
              }
              const focused = document.activeElement === box;
              view.dispatch(
                view.state.tr.setNodeAttribute(at - 2, "checked", box.checked),
              );
              if (focused)
                (view.nodeDOM(at - 2) as HTMLElement)
                  .querySelector<HTMLInputElement>(".doc-task")
                  ?.focus({ preventScroll: true });
            };
            return box;
          },
          {
            side: -1,
            key: JSON.stringify([label, node.attrs.checked]),
            stopEvent: () => true,
          },
        ),
      );
    }
    return !node.isTextblock;
  });
  return { folded, decorations: DecorationSet.create(doc, decorations) };
}

export const folds = new Plugin({
  key,
  state: {
    init(_, state) {
      const folded = new Set<number>();
      state.doc.forEach((node, pos) => {
        if (node.type.name === "toggle" && !node.attrs.open) folded.add(pos);
      });
      return sections(state.doc, folded);
    },
    apply(tr, previous) {
      const toggle = tr.getMeta(key);
      const { $head } = tr.selection;
      const inside =
        $head.depth >= 2 && $head.node(2).type.name === "toggle_body";
      if (
        !tr.docChanged &&
        toggle === undefined &&
        (!inside || !previous.folded.has($head.before(1)))
      )
        return previous;
      const folded = new Set<number>();
      for (const pos of previous.folded) {
        const mapped = tr.mapping.mapResult(pos);
        if (
          !mapped.deleted &&
          ["heading", "toggle"].includes(
            tr.doc.nodeAt(mapped.pos)?.type.name ?? "",
          )
        )
          folded.add(mapped.pos);
      }
      if (toggle !== undefined && !folded.delete(toggle)) folded.add(toggle);
      if (inside) folded.delete($head.before(1));
      return sections(tr.doc, folded);
    },
  },
  props: {
    decorations: (state) => key.getState(state)?.decorations,
    handleKeyDown(view, event) {
      const { selection, tr } = view.state;
      const { $head } = selection;
      if (
        event.key !== "Enter" ||
        !selection.empty ||
        $head.parent.type.name !== "toggle_summary" ||
        $head.parentOffset !== $head.parent.content.size
      )
        return false;
      view.dispatch(
        tr
          .setSelection(TextSelection.near(tr.doc.resolve($head.after())))
          .scrollIntoView(),
      );
      return true;
    },
  },
});

export function taskBoxes(
  dom: HTMLElement,
  text: string,
  view: EditorView,
  getPos: () => number | undefined,
) {
  const boxes = dom.querySelectorAll<HTMLInputElement>(
    "li input.doc-task[disabled]",
  );
  if (!boxes.length || /<input\b/i.test(text)) return;
  const markers = [
    ...text.matchAll(/^[ \t]*(?:[-+*]|\d+[.)])[ \t]+\[[ xX]\](?=[ \t])/gm),
  ];
  if (markers.length !== boxes.length) return;
  boxes.forEach((box, index) => {
    const marker = markers[index]!;
    const offset = marker.index + marker[0].length - 2;
    box.disabled = false;
    box.onclick = (event) => {
      event.stopPropagation();
      const pos = getPos();
      if (!view.editable || pos === undefined) {
        event.preventDefault();
        return;
      }
      const updated =
        text.slice(0, offset) +
        (box.checked ? "x" : " ") +
        text.slice(offset + 1);
      view.dispatch(view.state.tr.setNodeAttribute(pos, "text", updated));
      dom
        .querySelectorAll<HTMLInputElement>(".doc-task")
        [index]?.focus({ preventScroll: true });
    };
  });
}
