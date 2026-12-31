// Opening code must not summon the phone keyboard.
import { EditorState, Compartment } from "@codemirror/state";
import {
  EditorView,
  keymap,
  lineNumbers,
  highlightActiveLine,
  highlightActiveLineGutter,
  drawSelection,
} from "@codemirror/view";
import {
  defaultKeymap,
  history,
  historyKeymap,
  indentWithTab,
  moveLineUp,
  moveLineDown,
  copyLineUp,
  copyLineDown,
  toggleComment,
} from "@codemirror/commands";
import {
  autocompletion,
  completeAnyWord,
  closeBrackets,
  closeBracketsKeymap,
} from "@codemirror/autocomplete";
import { bracketMatching, foldGutter, foldKeymap } from "@codemirror/language";
import {
  gotoLine,
  highlightSelectionMatches,
  searchKeymap,
  openSearchPanel,
} from "@codemirror/search";
import { showMinimap } from "@replit/codemirror-minimap";
import { indentationMarkers } from "@replit/codemirror-indentation-markers";
import { loadFileStyle } from "../file-styles.js";
import { language } from "./language.js";
import { attachComments, highlightCode, decorations } from "./decorations.js";
import { findPanel } from "./search.js";

interface FileEditor {
  path: string;
  text: string;
  readonly: boolean;
  phone: MediaQueryList;
  signal: AbortSignal;
  change(text: string): void;
  save(): void;
  diff?(): void;
  label?: string;
}

export function mountCode(root: HTMLElement, file: FileEditor) {
  loadFileStyle("code-editor");
  const { path, text, signal, phone } = file;
  const mode = language(path, text);
  const status = document.createElement("div");
  status.className = "code-status";
  const position = document.createElement("button");
  position.className = "btn sm quiet";
  position.title = "Go to line (Ctrl+G or Cmd+G)";
  position.onclick = () => gotoLine(view);
  status.append(mode.name!);
  if (file.diff) {
    const diff = document.createElement("button");
    diff.className = "btn sm quiet";
    diff.textContent = "Diff";
    diff.onclick = file.diff;
    status.append(diff);
  }
  const indent = document.createElement("span");
  indent.textContent = mode.indent;
  status.append(position, indent);
  const updatePosition = (state: EditorState) => {
    const at = state.selection.main.head;
    const line = state.doc.lineAt(at);
    position.textContent = `Ln ${line.number}, Col ${at - line.from + 1}`;
  };
  const layout = new Compartment();
  const desktop = () =>
    phone.matches
      ? []
      : [
          drawSelection(),
          showMinimap.of({
            create: () => ({ dom: document.createElement("div") }),
            displayText: "blocks",
            showOverlay: "always",
          }),
          autocompletion({ override: [completeAnyWord] }),
        ];
  let timer: ReturnType<typeof setTimeout>;
  root.replaceChildren();
  const config = (text: string) => ({
    doc: text,
    extensions: [
      EditorState.readOnly.of(file.readonly),
      file.readonly
        ? EditorState.transactionFilter.of((tr) => (tr.docChanged ? [] : tr))
        : [],
      EditorView.editable.of(!file.readonly),
      EditorState.lineSeparator.of(
        text.includes("\r\n") && !/(^|[^\r])\n/.test(text) ? "\r\n" : "\n",
      ),
      EditorView.contentAttributes.of({
        class: "explorer-source source-syntax report-doc",
        "aria-label": file.label ?? "File text",
        "aria-readonly": String(file.readonly),
        tabindex: "0",
        autocapitalize: "off",
        autocomplete: "off",
        spellcheck: "false",
      }),
      EditorState.allowMultipleSelections.of(true),
      EditorView.clickAddsSelectionRange.of((event) => event.altKey),
      lineNumbers(),
      foldGutter(),
      indentationMarkers({
        colors: {
          light: "var(--border)",
          dark: "var(--border)",
          activeLight: "var(--muted)",
          activeDark: "var(--muted)",
        },
      }),
      highlightActiveLine(),
      highlightActiveLineGutter(),
      EditorView.lineWrapping,
      history(),
      bracketMatching(),
      closeBrackets(),
      highlightSelectionMatches(),
      findPanel,
      keymap.of([
        {
          key: "Mod-s",
          run: () => {
            if (!file.readonly) file.save();
            return true;
          },
        },
        { key: "Mod-g", run: gotoLine },
        { key: "Alt-ArrowUp", run: moveLineUp, shift: copyLineUp },
        { key: "Alt-ArrowDown", run: moveLineDown, shift: copyLineDown },
        { key: "Mod-/", run: toggleComment },
        indentWithTab,
        ...closeBracketsKeymap,
        ...searchKeymap,
        ...foldKeymap,
        ...defaultKeymap,
        ...historyKeymap,
      ]),
      mode.extensions,
      layout.of(desktop()),
      decorations,
      EditorView.updateListener.of(({ docChanged, selectionSet, state }) => {
        if (docChanged || selectionSet) updatePosition(state);
        if (!docChanged) return;
        clearTimeout(timer);
        timer = setTimeout(() => highlightCode(view, path), 160);
        file.change(state.sliceDoc());
      }),
    ],
  });
  const view: EditorView = new EditorView({ parent: root, ...config(text) });
  root.append(status);
  updatePosition(view.state);
  attachComments(view);
  highlightCode(view, path);
  phone.addEventListener(
    "change",
    () => view.dispatch({ effects: layout.reconfigure(desktop()) }),
    { signal },
  );
  signal.addEventListener(
    "abort",
    () => {
      clearTimeout(timer);
      view.destroy();
      status.remove();
    },
    { once: true },
  );
  return {
    replace(next: string) {
      clearTimeout(timer);
      const { anchor, head } = view.state.selection.main;
      const state = EditorState.create(config(next));
      const clamp = (pos: number) => Math.min(pos, state.doc.length);
      view.setState(
        state.update({
          selection: { anchor: clamp(anchor), head: clamp(head) },
        }).state,
      );
      updatePosition(view.state);
      highlightCode(view, path);
    },
    find: () => openSearchPanel(view),
    offset: () => view.state.sliceDoc(0, view.state.selection.main.head).length,
    focus(offset?: number) {
      if (offset !== undefined) {
        // CodeMirror positions count each CRLF pair as one character.
        const anchor = view.state.toText(
          view.state.sliceDoc().slice(0, offset),
        ).length;
        view.dispatch({ selection: { anchor }, scrollIntoView: true });
      }
      view.focus();
    },
  };
}
