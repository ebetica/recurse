// Keyboard commands belong to the focused slide, including during presentation.
type SlideCommand = "previous" | "next" | "first" | "last" | "exit";
function slideCommand(
  event: KeyboardEvent,
  presenting: boolean,
  stageFocused: boolean,
): SlideCommand | null {
  if (
    event.defaultPrevented ||
    event.isComposing ||
    event.keyCode === 229 ||
    event.metaKey ||
    event.ctrlKey ||
    event.altKey ||
    event.shiftKey
  )
    return null;
  if (event.key === "ArrowRight") return "next";
  if (event.key === "ArrowLeft") return "previous";
  if (!presenting) return null;
  if (event.key === "Escape") return "exit";
  if (event.key === "PageDown" || (stageFocused && event.key === " "))
    return "next";
  if (event.key === "PageUp") return "previous";
  if (event.key === "Home") return "first";
  if (event.key === "End") return "last";
  return null;
}

export interface Editing {
  key(event: KeyboardEvent): boolean;
  leave(index: number): void;
}
export const stages = new WeakMap<Element, (command: SlideCommand) => void>();
export function exitPresentation(pane: HTMLElement) {
  const stage = pane.querySelector(".slide-stage.presenting");
  if (stage) stages.get(stage)?.("exit");
}
export function slidesOwnKey(event: KeyboardEvent, editing?: Editing): boolean {
  if (!(event.target instanceof Element)) return false;
  if (event.target.closest(".slide-choices")) return false;
  const stage = event.target.closest(".slide-stage");
  if (!stage?.classList.contains("presenting") && editing?.key(event))
    return event.defaultPrevented;
  if (!stage) return false;
  const run = stages.get(stage);
  if (!run) return false;
  const presenting = stage.classList.contains("presenting");
  const command = slideCommand(event, presenting, event.target === stage);
  if (command) {
    event.preventDefault();
    run(command);
  }
  return presenting || !!command;
}
