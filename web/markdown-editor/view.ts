// One editor owns the rich and source views of a Markdown draft. The caller
// owns saving, conflicts and the lifetime of the containing pane.
import { closeHistory, isHistoryTransaction } from "prosemirror-history";
import { Fragment, Slice, type Node } from "prosemirror-model";
import {
  EditorState,
  Selection,
  TextSelection,
  type SelectionBookmark,
} from "prosemirror-state";
import { Decoration, DecorationSet, EditorView } from "prosemirror-view";
import type { mountCode } from "../code-editor/index.js";
import { codeSelections } from "../comments/selection-text/index.js";
import { documentClass } from "../document-markdown.js";
import { markDocumentChanges } from "../document-diff.js";
import { asWritten, type RenderOptions } from "./as-written.js";
import { plugins } from "./commands.js";
import { folds } from "./folds.js";
import { bareLinks, documentLink } from "./links.js";
import {
  blockAtOffset,
  mapSources,
  markdownCaret,
  parseMarkdown,
  safeLink,
  serializeMarkdown,
} from "./markdown.js";
import { toolbar } from "./toolbar.js";

// Rendered Markdown copies tasks as text, without editor-specific HTML attributes.
function pastedTasks(node: Node): Node {
  if (node.isLeaf || node.isTextblock) return node;
  const content = Fragment.fromArray(node.content.content.map(pastedTasks));
  const first = content.firstChild;
  if (
    node.type.name === "list_item" &&
    node.attrs.checked == null &&
    first?.type.name === "paragraph" &&
    /^\[[ xX]\] /.test(first.firstChild?.text ?? "")
  ) {
    return node.type.create(
      { checked: first.textContent[1] !== " " },
      content.replaceChild(0, first.cut(4)),
    );
  }
  return node.copy(content);
}

export function mountEditor(
  root: HTMLElement,
  options: RenderOptions & {
    externalSource?: boolean;
    reading?: boolean;
    uploadImage?: (file: File) => Promise<string>;
    imageStatus?: (message: string) => void;
  },
  text: string,
  change: (text: string) => void | boolean,
  save: () => void,
) {
  const { signal } = options;
  root.replaceChildren();
  let editing = !options.reading;
  root.classList.add(editing ? "doc-editing" : "doc-reading");
  const source = document.createElement("div");
  source.hidden = true;
  source.className = "explorer-code doc-source";
  let code: ReturnType<typeof mountCode> | undefined;
  let controller: AbortController | undefined;
  const inline = "inlineTools" in options;
  let insertion: { at: SelectionBookmark } | undefined;
  async function insertImage(file: File) {
    if (!options.uploadImage) return;
    if (insertion)
      return options.imageStatus?.(
        "Wait for the current image to finish uploading.",
      );
    const upload = { at: view.state.selection.getBookmark() };
    insertion = upload;
    options.imageStatus?.("Uploading image…");
    try {
      const markdown = await options.uploadImage(file);
      if (signal.aborted) return;
      if (insertion !== upload || conflict || !source.hidden)
        throw new Error(
          "Return to formatted editing and insert the image again.",
        );
      const { to } = upload.at.resolve(view.state.doc);
      const tr = view.state.tr;
      const image = view.state.schema.nodes.as_written!.create({
        text: markdown,
      });
      tr.insert(to, image);
      const end = tr.mapping.map(to, 1);
      let after = Selection.findFrom(tr.doc.resolve(end), 1, true);
      if (!after) {
        tr.insert(end, view.state.schema.nodes.paragraph!.create());
        after = Selection.near(tr.doc.resolve(end), 1);
      }
      view.dispatch(tr.setSelection(after).scrollIntoView());
      view.focus();
    } catch (error) {
      if (!signal.aborted)
        options.imageStatus?.(
          error instanceof Error
            ? error.message
            : "Image upload failed. Try again.",
        );
    } finally {
      if (insertion === upload) insertion = undefined;
    }
  }
  const tools = toolbar(
    inline ? options.inlineTools : root,
    () => view,
    signal,
    inline,
    options.uploadImage ? insertImage : undefined,
  );
  const referenced = new Map<string, import("marked").Token>();
  const state = () =>
    EditorState.create({
      doc: parseMarkdown(text, !inline, referenced),
      plugins: inline
        ? plugins(tools.actions)
        : [...plugins(tools.actions), folds, bareLinks(() => editing)],
    });
  // Unchanged raw blocks keep their node views even when a definition elsewhere changes.
  function refreshPreviews() {
    for (const dom of view.dom.querySelectorAll(".doc-verbatim"))
      dom.dispatchEvent(new Event("doc-refresh"));
  }
  function refreshReferences() {
    parseMarkdown(text, !inline, referenced);
    refreshPreviews();
  }
  function load(highlight = false) {
    const hadReferences = referenced.size;
    insertion = undefined;
    const old = view.state;
    const next = state();
    const { $head } = old.selection;
    const oldIndex = Math.min($head.index(0), old.doc.childCount - 1);
    const current = old.doc.child(oldIndex);
    let at = Math.min(oldIndex, next.doc.childCount - 1);
    const previous = new Set<string>();
    old.doc.forEach((node) => previous.add(node.textContent));
    let distance = Infinity;
    next.doc.forEach((node, _, index) => {
      if (
        node.textContent === current.textContent &&
        Math.abs(index - oldIndex) < distance
      ) {
        at = index;
        distance = Math.abs(index - oldIndex);
      }
    });
    let start = 0;
    for (let i = 0; i < at; i++) start += next.doc.child(i).nodeSize;
    const offset = $head.depth ? $head.pos - $head.before(1) : 0;
    const pos = start + Math.min(offset, next.doc.child(at).nodeSize - 1);
    view.updateState(
      next.apply(next.tr.setSelection(Selection.near(next.doc.resolve(pos)))),
    );
    if (hadReferences || referenced.size) refreshPreviews();
    if (highlight)
      next.doc.forEach((node, pos) => {
        if (previous.has(node.textContent)) return;
        const el = view.nodeDOM(pos);
        if (el instanceof HTMLElement)
          el.animate(
            [
              {
                backgroundColor:
                  "color-mix(in srgb, var(--running) 22%, transparent)",
              },
              { backgroundColor: "transparent" },
            ],
            1800,
          );
      });
    tools.update(!source.hidden, true);
  }
  let conflict: HTMLElement | undefined;
  function viewChanged() {
    root.dispatchEvent(new Event("doc-view-change", { bubbles: true }));
  }
  function sourceOffset() {
    const { doc, selection } = view.state;
    return markdownCaret(
      doc,
      selection instanceof TextSelection ? selection.head : selection.from,
      "formatted",
    );
  }
  function resumeFormatted(next: string, offset?: number) {
    text = next;
    const { state } = view;
    const tr = closeHistory(state.tr);
    const hadReferences = referenced.size;
    if (serializeMarkdown(state.doc) !== next) {
      const doc = parseMarkdown(next, true, referenced);
      tr.replaceWith(0, state.doc.content.size, doc.content);
      for (const key of ["trailing", "newline"])
        if (state.doc.attrs[key] !== doc.attrs[key])
          tr.setDocAttribute(key, doc.attrs[key]);
    }
    if (offset !== undefined && (tr.docChanged || offset !== sourceOffset())) {
      const pos = markdownCaret(tr.doc, offset, "source");
      tr.setSelection(Selection.near(tr.doc.resolve(pos)));
    }
    // Source edits already reached the draft. Record the visit once, without
    // calling change again or merging subsequent typing into its undo step.
    const restored = state.apply(tr.scrollIntoView());
    view.updateState(restored.apply(closeHistory(restored.tr)));
    if (tr.docChanged && (hadReferences || referenced.size)) refreshPreviews();
    tools.update(false, true);
    view.focus();
  }
  async function toggle() {
    if (conflict) {
      tools.update(conflict.classList.toggle("show-source"), true, true);
      viewChanged();
      return;
    }
    if (source.hidden) {
      insertion = undefined;
      view.dom.hidden = true;
      source.hidden = false;
      root.append(source);
      controller = new AbortController();
      const { signal } = controller;
      source.setAttribute("role", "status");
      source.textContent = "Loading editor…";
      tools.update(true);
      viewChanged();
      try {
        const { mountCode } = await import("../code-editor/index.js");
        if (signal.aborted) return;
        source.removeAttribute("role");
        source.replaceChildren();
        code = mountCode(source, {
          path: (!inline && options.documentPath) || "index.md",
          label: "Markdown source",
          text,
          readonly: false,
          phone: matchMedia("(max-width: 700px)"),
          signal,
          change(next) {
            text = next;
            change(text);
          },
          save,
        });
        code.focus(sourceOffset());
      } catch {
        if (signal.aborted) return;
        source.setAttribute("role", "alert");
        source.textContent =
          "Could not load the editor. Switch to Formatted and try Source again.";
      }
    } else {
      const offset = code?.offset();
      controller?.abort();
      code = undefined;
      source.remove();
      source.hidden = true;
      view.dom.hidden = false;
      resumeFormatted(text, offset);
    }
    tools.update(!source.hidden);
    viewChanged();
  }
  let reading: number | undefined;
  const attributes = (): Record<string, string> => {
    const className = inline
      ? "slide-text"
      : options.externalSource
        ? `${documentClass} report-doc`
        : documentClass;
    if (!editing) return { class: className };
    return {
      class: className,
      role: "textbox",
      tabindex: "0",
      "aria-label": inline
        ? "Slide text"
        : options.artifactId
          ? "Doc text"
          : "File text",
      "aria-multiline": "true",
    };
  };
  const view: EditorView = new EditorView(root, {
    state: state(),
    editable: () => editing,
    attributes,
    transformPasted: (slice) =>
      new Slice(
        Fragment.fromArray(slice.content.content.map(pastedTasks)),
        slice.openStart,
        slice.openEnd,
      ),
    handlePaste(view, event) {
      const clipboard = event.clipboardData;
      if (view.state.selection.$from.parent.type.name === "table_cell") {
        const text = clipboard?.getData("text/plain");
        if (text)
          view.dispatch(
            view.state.tr
              .insertText(text.replace(/\r\n?|\n/g, " "))
              .scrollIntoView(),
          );
        return true;
      }
      if (
        !clipboard ||
        clipboard.types.includes("text/html") ||
        view.state.selection.$from.parent.type.spec.code ||
        (view.state.storedMarks ?? view.state.selection.$from.marks()).some(
          (mark) => mark.type.spec.code,
        )
      )
        return false;
      const text = clipboard.getData("text/plain");
      if (!/^ {0,3}(?:#{1,6} |[-+*>] |\d+\. |```)/m.test(text)) return false;
      const doc = parseMarkdown(text);
      if (
        !doc.content.content.some(
          (node) => !["paragraph", "as_written"].includes(node.type.name),
        )
      )
        return false;
      view.dispatch(
        view.state.tr
          .replaceSelection(new Slice(doc.content, 0, 0))
          .setMeta("paste", true)
          .setMeta("uiEvent", "paste")
          .scrollIntoView(),
      );
      return true;
    },
    handleDOMEvents: {
      mousedown(view, event) {
        // With no browser selection, ProseMirror takes any press for a drag of
        // its remembered text, and the new selection misses its first letters.
        const { selection, tr } = view.state;
        if (
          event.button === 0 &&
          selection instanceof TextSelection &&
          !selection.empty &&
          !document.getSelection()?.rangeCount
        )
          view.dispatch(
            tr.setSelection(TextSelection.create(tr.doc, selection.anchor)),
          );
        return false;
      },
      paste(_, event) {
        const file = event.clipboardData?.files[0];
        if (
          !view.editable ||
          !options.uploadImage ||
          view.state.selection.$from.parent.type.name === "table_cell" ||
          !file?.type.startsWith("image/") ||
          conflict ||
          !source.hidden
        )
          return false;
        event.preventDefault();
        void insertImage(file);
        return true;
      },
    },
    nodeViews: {
      as_written: asWritten({ ...options, referenced }, refreshReferences),
    },
    markViews: {
      link(mark) {
        const target =
          options.reading && !inline
            ? documentLink(root, options, mark.attrs.href, () => editing)
            : undefined;
        const dom = target ?? document.createElement("span");
        if (options.externalSource) dom.classList.add("doc-link");
        if (dom.tagName === "SPAN") {
          dom.className = "doc-link";
          if (safeLink(mark.attrs.href)) dom.dataset.copyHref = mark.attrs.href;
        }
        return {
          dom,
          contentDOM: dom,
          ignoreMutation: (change) =>
            change.type === "attributes" &&
            change.attributeName === "data-touch-pressed",
        };
      },
    },
    dispatchTransaction(tr) {
      if (!editing && tr.docChanged) return;
      // Isolating cells stop joins at a caret, but not replacements across cells.
      for (const [index, map] of tr.mapping.maps.entries()) {
        const before = tr.docs[index]!,
          after = tr.docs[index + 1] ?? tr.doc;
        let crossesCells = false;
        map.forEach((from, to, afterFrom, afterTo) => {
          const start = before.resolve(from),
            end = before.resolve(to);
          if (
            (start.parent.type.name === "table_cell" ||
              end.parent.type.name === "table_cell") &&
            (!start.sameParent(end) ||
              !after.resolve(afterFrom).sameParent(after.resolve(afterTo)))
          )
            crossesCells = true;
        });
        if (crossesCells) return;
      }
      if (tr.selectionSet || tr.docChanged) reading = undefined;
      if (!conflict && tr.docChanged && view.props.decorations)
        view.setProps({ decorations: undefined });
      const next = view.state.apply(tr);
      if (tr.docChanged) {
        if (insertion) insertion.at = insertion.at.map(tr.mapping);
        mapSources(tr);
        const value = serializeMarkdown(next.doc);
        if (change(value) === false) {
          view.updateState(view.state);
          return;
        }
        text = value;
      }
      view.updateState(next);
      if (
        tr.docChanged &&
        isHistoryTransaction(tr) &&
        (referenced.size || text.includes("]:"))
      )
        refreshReferences();
      if (!conflict && editing)
        tools.update(false, tr.docChanged || tr.selectionSet);
    },
  });
  function updateControls() {
    tools.update(false, false, !editing);
    for (const box of view.dom.querySelectorAll<HTMLInputElement>(
      "input.doc-task",
    ))
      box.disabled = !editing;
  }
  updateControls();
  view.dom.addEventListener(
    "click",
    (event) => {
      const el = event.target as Element;
      if (
        view.editable ||
        el.closest("a,button,mark") ||
        el.closest(".ProseMirror") !== view.dom
      )
        return;
      el.closest(".doc-toggle-summary")
        ?.querySelector<HTMLButtonElement>(".doc-fold")
        ?.click();
    },
    { signal },
  );
  const pane = root.closest<HTMLElement>(".pane-body");
  const scroller = () =>
    pane?.closest<HTMLElement>("#panes.overlay .pane-col") ?? pane;
  if (!inline)
    pane?.parentElement?.addEventListener(
      "scroll",
      ({ target }) => {
        const el = scroller();
        if (!el || target !== el || !view.hasFocus() || !el.clientHeight)
          return;
        const { top, bottom } = el.getBoundingClientRect();
        const caret = view.coordsAtPos(view.state.selection.head);
        // Preserve reading progress when the caret is outside the viewport.
        reading =
          (caret.bottom < top || caret.top > bottom) &&
          el.scrollHeight > el.clientHeight
            ? el.scrollTop / (el.scrollHeight - el.clientHeight)
            : undefined;
      },
      { capture: true, signal },
    );
  view.dom.addEventListener(
    "editor-reparented",
    () => {
      const progress = reading;
      view.focus();
      requestAnimationFrame(() => {
        if (signal.aborted || !view.hasFocus() || progress !== reading) return;
        const el = scroller();
        if (el && progress !== undefined)
          el.scrollTop = progress * (el.scrollHeight - el.clientHeight);
        else view.dispatch(view.state.tr.scrollIntoView());
      });
    },
    { signal },
  );
  root.addEventListener(
    "keydown",
    (event) => {
      if (!editing || event.defaultPrevented) return;
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
        event.preventDefault();
        save();
      }
    },
    { signal },
  );
  signal.addEventListener(
    "abort",
    () => {
      controller?.abort();
      view.destroy();
      root.classList.remove("doc-editing", "doc-reading");
    },
    { once: true },
  );
  function anchors() {
    let rendered = 0;
    const spans: {
      rendered: number;
      node: Text;
      pos: number;
      offset: number;
      length: number;
      atomic: boolean;
    }[] = [];
    serializeMarkdown(view.state.doc, (block, pos, start, raw) => {
      const dom = view.nodeDOM(pos);
      if (!dom) return;
      const atomic = block.type.name === "as_written";
      const walker = document.createTreeWalker(dom, NodeFilter.SHOW_TEXT);
      let cursor = 0;
      for (let next = walker.nextNode(); next; next = walker.nextNode()) {
        const node = next as Text;
        if (
          !node.length ||
          node.parentElement?.closest(".doc-fold, .doc-conflict")
        )
          continue;
        const at = atomic ? pos : view.posAtDOM(node, 0);
        const offset = options.externalSource
          ? atomic
            ? cursor
            : at
          : raw.indexOf(node.data, cursor);
        spans.push({
          node,
          pos: at,
          rendered,
          offset:
            options.externalSource || offset < 0 ? offset : start + offset,
          length: node.length,
          atomic,
        });
        rendered += node.length;
        if (offset < 0) continue;
        cursor = offset + node.length;
        if (options.externalSource) continue;
        if (
          node.parentElement?.closest("a,.doc-link") &&
          raw.startsWith("](", cursor)
        ) {
          const end = raw.indexOf(")", cursor + 2);
          if (end >= 0) cursor = end + 1;
        }
      }
    });
    return spans;
  }
  if (inline) view.focus();
  else
    codeSelections.set(view.dom, {
      select(range) {
        const text = range.toString();
        const runs = anchors().filter(({ node }) => range.intersectsNode(node));
        const first = runs[0],
          last = runs.at(-1);
        const rendered = runs.some((run) => run.offset < 0);
        const start = first
          ? (rendered ? first.rendered : first.offset) +
            (range.startContainer === first.node ? range.startOffset : 0)
          : 0;
        const end = last
          ? (rendered ? last.rendered : last.offset) +
            (range.endContainer === last.node ? range.endOffset : last.length)
          : 0;
        if (options.externalSource && (first?.atomic || last?.atomic))
          return {
            text,
            start: first?.atomic ? first.pos : start,
            end: last?.atomic ? last.pos + 1 : end,
            insideBlock: {
              start: first?.atomic ? start : undefined,
              end: last?.atomic ? end : undefined,
            },
          };
        return { start, end, text, rendered };
      },
      line: options.externalSource
        ? undefined
        : (start) => text.slice(0, start).split(/\r\n?|\n/).length,
      paint(notes) {
        if (conflict || (!notes.length && !view.props.decorations)) return;
        for (const mark of view.dom.querySelectorAll(
          ".doc-verbatim mark.report-cmark:not(.report-cbox)",
        )) {
          const parent = mark.parentElement!;
          mark.replaceWith(...mark.childNodes);
          parent.normalize();
        }
        const runs = notes.length ? anchors() : [];
        const decorations: Decoration[] = [];
        const blocks: { range: Range; cid: string }[] = [];
        let coveredTo = 0;
        for (const { cid, textRange: r, quote } of notes) {
          if (!r || r.start >= r.end) continue;
          const attrs = {
            nodeName: "mark",
            class: "report-cmark",
            "data-cid": cid,
          };
          const uncovered = r.rendered ? r.start : Math.max(coveredTo, r.start);
          if (uncovered >= r.end) continue;
          if (!options.externalSource && !r.rendered) coveredTo = r.end;
          let focusable = !!quote && !options.externalSource;
          for (const run of runs) {
            const { node, pos, length, atomic } = run;
            const offset = r.rendered ? run.rendered : run.offset;
            if (offset < 0) continue;
            let from = uncovered,
              to = r.end;
            if (options.externalSource && atomic) {
              if (pos < from || pos >= to) continue;
              from = pos === from ? (r.insideBlock?.start ?? 0) : 0;
              to = pos + 1 === to ? (r.insideBlock?.end ?? Infinity) : Infinity;
            }
            const start = Math.max(0, from - offset);
            const end = Math.min(length, to - offset);
            if (start >= end) continue;
            if (!atomic) {
              if (focusable && !node.parentElement?.closest("a")) {
                decorations.push(
                  Decoration.inline(pos + start, pos + end, {
                    ...attrs,
                    role: "button",
                    tabindex: "0",
                    "aria-haspopup": "dialog",
                    "aria-label": `Edit comment: ${quote}`,
                  }),
                );
                focusable = false;
              } else
                decorations.push(
                  Decoration.inline(pos + start, pos + end, attrs),
                );
            } else {
              const range = document.createRange();
              range.setStart(node, start);
              range.setEnd(node, end);
              blocks.push({ range, cid });
            }
          }
        }
        for (const { range, cid } of blocks) {
          if (range.startContainer !== range.endContainer) continue;
          const mark = document.createElement("mark");
          mark.className = "report-cmark";
          mark.dataset.cid = cid;
          range.surroundContents(mark);
        }
        const marks = DecorationSet.create(view.state.doc, decorations);
        view.setProps({ decorations: () => marks });
      },
    });
  return {
    dom: view.dom,
    compare(previous: DocumentFragment | Element) {
      const changes: Decoration[] = [];
      const marked = markDocumentChanges(
        previous,
        view.dom,
        (node, start, end) => {
          const pos = view.posAtDOM(node, 0);
          changes.push(
            Decoration.inline(pos + start, pos + end, {
              nodeName: "ins",
              class: "doc-diff-added",
            }),
          );
        },
      );
      if (changes.length) {
        const marks = DecorationSet.create(view.state.doc, changes);
        view.setProps({ decorations: () => marks });
      }
      return marked;
    },
    clearComparison() {
      view.setProps({ decorations: undefined });
    },
    setEditing(enabled: boolean) {
      if (editing === enabled) return;
      if (!enabled && !source.hidden) {
        controller?.abort();
        code = undefined;
        source.remove();
        source.hidden = true;
        view.dom.hidden = false;
        load();
      }
      editing = enabled;
      root.classList.toggle("doc-editing", editing);
      root.classList.toggle("doc-reading", !editing);
      view.setProps({ editable: () => editing, attributes });
      updateControls();
    },
    toggle,
    sourceOffset,
    resumeFormatted,
    get uploadingImage() {
      return !!insertion;
    },
    get source() {
      return !source.hidden || !!conflict?.classList.contains("show-source");
    },
    formatText(name: string) {
      view.dispatch(
        view.state.tr.setSelection(
          TextSelection.between(
            view.state.doc.resolve(0),
            view.state.doc.resolve(view.state.doc.content.size),
          ),
        ),
      );
      tools.actions
        .find((action) => action.name === name)
        ?.run(view.state, view.dispatch, view);
    },
    replace(next: string) {
      if (next === text) return;
      text = next;
      code?.replace(text);
      load(true);
      if (code) viewChanged();
    },
    conflict(region?: { banner: HTMLElement; offset: number }) {
      insertion = undefined;
      if (!source.hidden) toggle();
      if (region)
        view.dom
          .querySelector<HTMLTextAreaElement>(".doc-verbatim textarea")
          ?.blur();
      conflict = region?.banner;
      tools.update(false, true, !!region);
      view.setProps({
        editable: () => !region,
        decorations: region
          ? (state) =>
              DecorationSet.create(state.doc, [
                Decoration.widget(
                  blockAtOffset(state.doc, region.offset),
                  region.banner,
                  { stopEvent: () => true },
                ),
              ])
          : undefined,
      });
      viewChanged();
      region?.banner.scrollIntoView({ block: "nearest" });
    },
  };
}
