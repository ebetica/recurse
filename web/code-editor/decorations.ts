// Use decorations; never rewrite virtual editor nodes.
import {
  countColumn,
  RangeSet,
  StateEffect,
  StateField,
  type Range,
} from "@codemirror/state";
import { foldable } from "@codemirror/language";
import { Decoration, EditorView, type DecorationSet } from "@codemirror/view";
import { codeSelections } from "../comments/selection-text/index.js";
import { highlightSource } from "../source-preview.js";

function marks() {
  const set = StateEffect.define<DecorationSet>();
  const field = StateField.define<DecorationSet>({
    create: () => Decoration.none,
    update(value, tr) {
      for (const effect of tr.effects) if (effect.is(set)) return effect.value;
      return tr.docChanged ? value.map(tr.changes) : value;
    },
    provide: (field) => EditorView.decorations.from(field),
  });
  return {
    field,
    paint(view: EditorView, spans: Range<Decoration>[]) {
      const next = Decoration.set(spans, true);
      if (!RangeSet.eq([view.state.field(field)], [next]))
        view.dispatch({ effects: set.of(next) });
    },
  };
}
const syntax = marks(),
  comments = marks(),
  currentComment = marks();
const wrappedLines = EditorView.decorations.of((view) => {
  const { state } = view;
  const spans: Range<Decoration>[] = [];
  for (const { from } of view.viewportLineBlocks) {
    const line = state.doc.lineAt(from);
    const start = line.text.search(/\S/);
    const fold = foldable(state, line.from, line.to);
    if (!fold && start <= 0) continue;
    const indent = start > 0 ? countColumn(line.text, state.tabSize, start) : 0;
    spans.push(
      Decoration.line({
        class: fold ? "code-foldable" : "",
        attributes: { style: `--code-indent: min(${indent}ch, 60%)` },
      }).range(line.from),
    );
  }
  return Decoration.set(spans);
});
export const decorations = [
  syntax.field,
  comments.field,
  currentComment.field,
  wrappedLines,
];

export function highlightCode(view: EditorView, path: string) {
  const doc = view.state.doc;
  highlightSource(view.contentDOM, path, {
    text: doc.toString(),
    apply(tokens) {
      if (view.state.doc !== doc || !view.contentDOM.isConnected) return;
      let at = 0;
      const spans: Range<Decoration>[] = [];
      for (const { text, scopes } of tokens) {
        for (const classes of scopes)
          spans.push(
            Decoration.mark({ class: classes.join(" ") }).range(
              at,
              at + text.length,
            ),
          );
        at += text.length;
      }
      syntax.paint(view, spans);
    },
  });
}

export function attachComments(view: EditorView) {
  const fileOffset = (pos: number) =>
    pos +
    (view.state.lineBreak.length - 1) * (view.state.doc.lineAt(pos).number - 1);
  const editorOffset = (pos: number) =>
    view.state.lineBreak.length === 1
      ? pos
      : pos - (view.state.sliceDoc().slice(0, pos).match(/\r\n/g)?.length ?? 0);
  codeSelections.set(view.contentDOM, {
    select(range) {
      const a = view.posAtDOM(range.startContainer, range.startOffset);
      const b = view.posAtDOM(range.endContainer, range.endOffset);
      return {
        start: fileOffset(a),
        end: fileOffset(b),
        text: view.state.sliceDoc(a, b),
      };
    },
    line: (start) => view.state.doc.lineAt(editorOffset(start)).number,
    reveal(cid) {
      const marks = view.state.field(comments.field);
      for (let i = marks.iter(); i.value; i.next()) {
        if (i.value.spec.attributes["data-cid"] !== cid) continue;
        currentComment.paint(view, [
          Decoration.mark({ class: "report-current" }).range(i.from, i.to),
        ]);
        view.dispatch({
          effects: EditorView.scrollIntoView(i.from, {
            y: "center",
            x: "center",
          }),
        });
        return true;
      }
      return false;
    },
    paint(notes) {
      const spans: Range<Decoration>[] = [];
      for (const { cid, textRange } of notes) {
        if (!textRange) continue;
        const from = editorOffset(textRange.start),
          to = editorOffset(textRange.end);
        if (from >= 0 && to > from && to <= view.state.doc.length)
          spans.push(
            Decoration.mark({
              tagName: "mark",
              class: "report-cmark",
              attributes: { "data-cid": cid },
            }).range(from, to),
          );
      }
      const previous = view.state.field(comments.field);
      comments.paint(view, spans);
      if (previous !== view.state.field(comments.field))
        currentComment.paint(view, []);
    },
  });
}
