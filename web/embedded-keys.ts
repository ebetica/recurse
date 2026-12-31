// Forward reader shortcuts only from the focused, visible embedded page.
import { embedded } from "./state.js";
const coarsePointer = matchMedia("(pointer: coarse)");

function owningSideFrame(): Element | null {
  if (!embedded || coarsePointer.matches) return null;
  const owner = window.frameElement;
  return owner?.matches("#panes iframe.side-frame") &&
    owner.ownerDocument.activeElement === owner
    ? owner
    : null;
}

/** Relay reader keys to the focused, mounted Side pane's dispatcher. */
export function relaySideKey(event: KeyboardEvent): void {
  if (event.defaultPrevented || event.isComposing || event.keyCode === 229)
    return;
  const owner = owningSideFrame();
  if (!owner) return;
  const forwarded = new CustomEvent("recurse:side-key", {
    bubbles: true,
    cancelable: true,
    detail: event,
  });
  if (!owner.dispatchEvent(forwarded)) {
    event.preventDefault();
    event.stopPropagation();
  }
}

if (embedded)
  for (const type of ["focusin", "click"])
    document.addEventListener(type, () => {
      // Invariant: A native dock click focuses pane chrome and steals an inner
      // editor's focus; only notify the key dispatcher about the interaction.
      const forwarded = type === "click" ? "recurse:side-click" : type;
      owningSideFrame()?.dispatchEvent(new Event(forwarded, { bubbles: true }));
    });
