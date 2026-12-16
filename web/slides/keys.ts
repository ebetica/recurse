// Keyboard commands belong to the focused slide, including during presentation.
import { slideCommand, type SlideCommand } from "../keymap.js";

export interface Editing {
  key(event: KeyboardEvent): boolean;
  leave(index: number): void;
}
export const editors = new WeakMap<Element, Editing>();
export const stages = new WeakMap<Element, (command: SlideCommand) => void>();
export function exitPresentation(pane: HTMLElement) {
  const stage = pane.querySelector(".slide-stage.presenting");
  if (stage) stages.get(stage)?.("exit");
}
export function slidesOwnKey(event: KeyboardEvent): boolean {
  if (!(event.target instanceof Element)) return false;
  if (event.target.closest(".slide-choices")) return true;
  const viewer = event.target.closest(".slide-viewer");
  const stage = event.target.closest(".slide-stage");
  if (
    viewer &&
    !stage?.classList.contains("presenting") &&
    editors.get(viewer)?.key(event)
  )
    return true;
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
