// Atomic Markdown blocks use the same inert renderer as the reading view.
// Editing the source updates the document on every input, not just on blur.
import type { NodeViewConstructor } from "prosemirror-view";
import type { Token } from "marked";
import {
  type DocumentMarkdownOptions,
  renderVerbatimBlock,
} from "../document-markdown.js";
import { taskBoxes } from "./folds.js";
import { sourceEdit } from "./markdown.js";

export type RenderOptions =
  | DocumentMarkdownOptions
  | {
      signal: AbortSignal;
      previewBlock: (text: string, token?: Token) => Node;
      inlineTools: HTMLElement;
    };

export function asWritten(
  options: RenderOptions & { referenced: Map<string, Token> },
  refreshReferences: () => void,
): NodeViewConstructor {
  let scheduled = false;
  const counts = new WeakMap<Element, number>();
  const indices = new WeakMap<Element, number>();
  function updateImages(root: HTMLElement) {
    if ("previewBlock" in options || !options.onImageFrame || scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      let before = 0;
      for (const block of root.querySelectorAll(".doc-verbatim")) {
        for (const frame of block.querySelectorAll<HTMLElement>(
          "[data-box-image]",
        )) {
          const index = indices.get(frame) ?? Number(frame.dataset.boxImage);
          indices.set(frame, index);
          frame.dataset.boxImage = String(before + index);
        }
        before += counts.get(block) ?? 0;
      }
    });
  }
  return (node, view, getPos) => {
    const dom = document.createElement("div");
    dom.className = "doc-verbatim";
    dom.contentEditable = "false";
    dom.title = "Edit Markdown block";
    let controller = new AbortController();
    let editing = false;
    function preview() {
      controller.abort();
      controller = new AbortController();
      dom.replaceChildren();
      if ("previewBlock" in options)
        dom.append(
          options.previewBlock(
            node.attrs.text,
            options.referenced.get(node.attrs.text),
          ),
        );
      else {
        const count = renderVerbatimBlock(dom, node.attrs.text, {
          ...options,
          signal: controller.signal,
        });
        counts.set(dom, count);
        updateImages(view.dom);
        taskBoxes(dom, node.attrs.text, view, getPos);
      }
      const empty =
        !dom.textContent?.trim() &&
        !dom.querySelector(
          "img,iframe,hr,table,[id],a[name],[data-math-placeholder]",
        );
      dom.tabIndex = empty ? -1 : 0;
      if (empty) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "btn sm quiet doc-hidden-block";
        button.textContent = "Hidden Markdown";
        button.onclick = edit;
        dom.replaceChildren(button);
      }
    }
    function edit() {
      if (editing || !view.editable) return;
      editing = true;
      const field = document.createElement("textarea");
      field.setAttribute("aria-label", "Block Markdown");
      field.rows = Math.min(12, node.attrs.text.split("\n").length + 1);
      const original = node.attrs.text;
      field.value = original;
      field.oninput = () => {
        const pos = getPos();
        if (view.editable && pos !== undefined)
          view.dispatch(
            view.state.tr.setNodeAttribute(
              pos,
              "text",
              sourceEdit(node.attrs.text, field.value),
            ),
          );
        if ("previewBlock" in options && field.value !== node.attrs.text)
          field.value = node.attrs.text;
      };
      field.onblur = () => {
        editing = false;
        if (
          original !== node.attrs.text &&
          (options.referenced.size || node.attrs.text.includes("]:"))
        )
          refreshReferences();
        else preview();
      };
      field.onkeydown = (e) => {
        if (e.key === "Escape") {
          e.stopPropagation();
          dom.focus();
        }
      };
      dom.replaceChildren(field);
      field.focus();
    }
    dom.onclick = (e) => {
      if (
        !editing &&
        document.getSelection()?.isCollapsed &&
        !(e.target as Element).closest("a,button,img,mark.report-cmark")
      )
        edit();
    };
    dom.onkeydown = (e) => {
      if (e.target === dom && e.key === "Enter") {
        e.preventDefault();
        edit();
      }
    };
    dom.addEventListener("doc-refresh", () => {
      if (!editing) preview();
    });
    preview();
    return {
      dom,
      stopEvent: () => true,
      ignoreMutation: () => true,
      update(next) {
        if (next.type !== node.type) return false;
        node = next;
        const field = editing && dom.querySelector("textarea");
        if (!field) preview();
        else if (
          field.value !== String(next.attrs.text).replace(/\r\n?/g, "\n")
        ) {
          const { selectionStart, selectionEnd } = field;
          field.value = next.attrs.text;
          field.setSelectionRange(selectionStart, selectionEnd);
        }
        return true;
      },
      destroy() {
        controller.abort();
        updateImages(view.dom);
      },
    };
  };
}
