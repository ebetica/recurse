// One command set for toolbar buttons, Markdown typing and keyboard users.
import {
  baseKeymap,
  newlineInCode,
  lift,
  setBlockType,
  toggleMark,
  wrapIn,
} from "prosemirror-commands";
import { dropCursor } from "prosemirror-dropcursor";
import { gapCursor } from "prosemirror-gapcursor";
import { history, redo, undo } from "prosemirror-history";
import {
  InputRule,
  inputRules,
  textblockTypeInputRule,
  undoInputRule,
  wrappingInputRule,
} from "prosemirror-inputrules";
import { keymap } from "prosemirror-keymap";
import {
  liftListItem,
  sinkListItem,
  splitListItem,
  wrapInList,
} from "prosemirror-schema-list";
import {
  Selection,
  TextSelection,
  type Command,
  type EditorState,
} from "prosemirror-state";
import { safeLink, schema } from "./markdown.js";

const { nodes, marks } = schema;
export function active(state: EditorState, name: string): boolean {
  const { $from, from, to, empty } = state.selection;
  const mark = marks[name];
  if (mark)
    return empty
      ? !!mark.isInSet(state.storedMarks ?? $from.marks())
      : state.doc.rangeHasMark(from, to, mark);
  for (let i = $from.depth; i; i--)
    if ($from.node(i).type.name === name) return true;
  return false;
}

function wrap(name: string): Command {
  const quote = name === "blockquote";
  const enter = quote ? wrapIn(nodes[name]!) : wrapInList(nodes[name]!);
  return (state, dispatch) => {
    if (active(state, name))
      return (quote ? lift : liftListItem(nodes.list_item!))(state, dispatch);
    const { $from } = state.selection;
    if (!quote)
      for (let i = $from.depth; i; i--) {
        if (!$from.node(i).type.name.endsWith("_list")) continue;
        dispatch?.(state.tr.setNodeMarkup($from.before(i), nodes[name]!));
        return true;
      }
    return enter(state, dispatch);
  };
}

export function block(level: number): Command {
  return level
    ? setBlockType(nodes.heading!, { level })
    : setBlockType(nodes.paragraph!);
}

function inline(pattern: RegExp, name: string) {
  return new InputRule(pattern, (state, match, start, end, input) => {
    const mark = marks[name]!;
    const length = match[1]!.length;
    const delimiter = (match[0].length - length) / 2;
    // The triggering input isn't in the document yet. Remove only the
    // delimiters already present so links and other marks stay intact.
    if (input.length > delimiter) return null;
    return state.tr
      .delete(start + delimiter + length, end)
      .delete(start, start + delimiter)
      .addMark(start, start + length, mark.create())
      .removeStoredMark(mark);
  });
}

export function commands(link: Command, inline = false) {
  return [
    { name: "strong", label: "Bold", key: "b", run: toggleMark(marks.strong!) },
    { name: "em", label: "Italic", key: "i", run: toggleMark(marks.em!) },
    {
      name: "code",
      label: "Inline code",
      key: "e",
      run: toggleMark(marks.code!),
    },
    ...(inline
      ? [
          {
            name: "underline",
            label: "Underline",
            key: "u",
            run: toggleMark(marks.underline!),
          },
        ]
      : []),
    { name: "link", label: "Link…", key: "k", run: link },
    { name: "bullet_list", label: "Bulleted list", run: wrap("bullet_list") },
    { name: "ordered_list", label: "Numbered list", run: wrap("ordered_list") },
    { name: "blockquote", label: "Quote", run: wrap("blockquote") },
  ];
}

const closeFence = new InputRule(
  /(?:^|\n)```$/,
  (state, match, start, end) => {
    const { $from } = state.selection;
    if (
      end !== $from.end() ||
      (match[0].length === 3 && start !== $from.start())
    )
      return null;
    return state.tr
      .delete(start, end)
      .split(start, 1, [{ type: nodes.paragraph! }]);
  },
  { inCode: "only" },
);

const task = new InputRule(/^\[([ xX])\] $/, (state, match, start, end) => {
  const { $from } = state.selection;
  if (
    $from.node(-1).type !== nodes.list_item ||
    $from.index(-1) ||
    start !== $from.start()
  )
    return null;
  return state.tr
    .delete(start, end)
    .setNodeAttribute($from.before(-1), "checked", match[1] !== " ");
});

const link = new InputRule(
  /(?<!!)\[([^\][\n]+)\]\(([^()\s]+)\)$/,
  (state, match, start, end, input) => {
    const href = match[2]!;
    const length = match[1]!.length;
    if (!safeLink(href) || input.length > href.length + 3) return null;
    return state.tr
      .delete(start + 1 + length, end)
      .delete(start, start + 1)
      .addMark(start, start + length, marks.link!.create({ href }))
      .removeStoredMark(marks.link!);
  },
);

function tab(direction: number): Command {
  const list =
    direction > 0
      ? sinkListItem(nodes.list_item!)
      : liftListItem(nodes.list_item!);
  return (state, dispatch, view) => {
    const { $head } = state.selection;
    if ($head.parent.type !== nodes.table_cell) return list(state, dispatch);
    const edge = direction > 0 ? $head.after() : $head.before();
    const next = Selection.findFrom(
      state.doc.resolve(edge),
      direction,
      true,
    )?.$head;
    if (
      !next ||
      next.parent.type !== nodes.table_cell ||
      next.start(-3) !== $head.start(-3)
    )
      return false;
    if (dispatch) {
      dispatch(
        state.tr
          .setSelection(
            TextSelection.create(state.doc, next.start(), next.end()),
          )
          .scrollIntoView(),
      );
      const cell = view?.nodeDOM(next.before());
      if (cell instanceof HTMLElement)
        cell.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
    return true;
  };
}

export function plugins(actions: ReturnType<typeof commands>) {
  const bindings: Record<string, Command> = {
    "Mod-z": undo,
    "Shift-Mod-z": redo,
    // Immediately after focus ProseMirror treats a native jump to the start
    // as a browser selection reset. Make the explicit shortcut a transaction.
    "Mod-Home": (state, dispatch) => {
      dispatch?.(
        state.tr.setSelection(Selection.atStart(state.doc)).scrollIntoView(),
      );
      return true;
    },
    "Ctrl-y": redo,
    "Shift-Enter": (state, dispatch) => {
      if (state.selection.$from.parent.type === nodes.table_cell) return true;
      if (state.selection.$from.parent.type.spec.code)
        return newlineInCode(state, dispatch);
      dispatch?.(
        state.tr
          .replaceSelectionWith(nodes.hard_break!.create())
          .scrollIntoView(),
      );
      return true;
    },
    Backspace: undoInputRule,
    Enter: (state, dispatch) =>
      state.selection.$from.parent.type === nodes.table_cell ||
      splitListItem(
        nodes.list_item!,
        state.selection.$from.node(-1)?.attrs.checked
          ? { checked: false }
          : undefined,
      )(state, dispatch),
    Tab: tab(1),
    "Shift-Tab": tab(-1),
  };
  for (const { key, run } of actions) if (key) bindings[`Mod-${key}`] = run;
  for (let level = 1; level <= 6; level++)
    bindings[`Mod-Alt-${level}`] = block(level);
  const rules = [
    closeFence,
    task,
    link,
    textblockTypeInputRule(/^(#{1,6}) $/, nodes.heading!, (m) => ({
      level: m[1]!.length,
    })),
    wrappingInputRule(/^- $/, nodes.bullet_list!),
    wrappingInputRule(/^1\. $/, nodes.ordered_list!),
    wrappingInputRule(/^> $/, nodes.blockquote!),
    textblockTypeInputRule(/^```$/, nodes.code_block!),
    inline(/`([^`]+)`$/, "code"),
    inline(/\*\*([^*]+)\*\*$/, "strong"),
    inline(/(?<!\*)\*([^*]+)\*$/, "em"),
  ];
  for (const rule of rules) rule.inCodeMark = false;
  return [
    inputRules({ rules }),
    keymap(bindings),
    keymap(baseKeymap),
    history(),
    dropCursor(),
    gapCursor(),
  ];
}
