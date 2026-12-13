// Desktop "type to compose" policy. Keep the keyboard classification and text
// insertion pure so the exclusions can be regression-tested without a browser
// DOM; app.ts supplies the live focus/dialog/composer state.
interface TypeToComposeKey {
  key: string;
  defaultPrevented: boolean;
  isComposing: boolean;
  keyCode: number;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
}

interface TypeToComposeContext {
  desktop: boolean;
  composerFocused: boolean;
  paneFocused: boolean;
  composerAvailable: boolean;
  textEditorFocused: boolean;
  textSelected: boolean;
  dialogOpen: boolean;
}

/** Shift can produce printable text; shortcut modifiers and IME own their keys. */
export function isPrintableKey(event: TypeToComposeKey): boolean {
  return (
    !event.defaultPrevented &&
    !event.isComposing &&
    event.keyCode !== 229 &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.altKey &&
    [...event.key].length === 1 &&
    !/[\u0000-\u001f\u007f]/u.test(event.key)
  );
}

export function shouldTypeToCompose(
  event: TypeToComposeKey,
  context: TypeToComposeContext,
): boolean {
  return (
    context.desktop &&
    !context.composerFocused &&
    !context.paneFocused &&
    context.composerAvailable &&
    !context.textEditorFocused &&
    !context.textSelected &&
    !context.dialogOpen &&
    event.key !== " " &&
    isPrintableKey(event)
  );
}

// A dialog owns even non-editing key presses made inside it. App.ts separately
// reports globally-open native/settings/inspector dialogs whose backdrop has
// focus, so typing can never jump behind a modal.
export function isDialogTarget(target: EventTarget | null): boolean {
  let element = target as HTMLElement | null;
  while (element && typeof element === "object") {
    const tag =
      typeof element.tagName === "string" ? element.tagName.toLowerCase() : "";
    if (tag === "dialog") return true;
    if (
      typeof element.getAttribute === "function" &&
      (element.getAttribute("role") === "dialog" ||
        element.getAttribute("aria-modal") === "true")
    )
      return true;
    element = element.parentElement;
  }
  return false;
}

interface TextInsertion {
  value: string;
  caret: number;
}

// Textarea selection offsets use UTF-16 code units, so text.length is the right
// caret increment even when the initiating key is an astral Unicode character.
export function insertTextAtSelection(
  value: string,
  selectionStart: number | null,
  selectionEnd: number | null,
  text: string,
): TextInsertion {
  const rawStart = selectionStart ?? value.length;
  const start = Math.max(0, Math.min(value.length, rawStart));
  const rawEnd = selectionEnd ?? start;
  const end = Math.max(start, Math.min(value.length, rawEnd));
  return {
    value: value.slice(0, start) + text + value.slice(end),
    caret: start + text.length,
  };
}
