// In-app notifications about navigation, in registration order. A listener
// that throws is reported and the others still run, as with window events.
type Listener<Args extends unknown[]> = (...args: Args) => void;

function channel<Args extends unknown[] = []>() {
  const listeners: Listener<Args>[] = [];
  return {
    on(listener: Listener<Args>): void {
      listeners.push(listener);
    },
    emit(...args: Args): void {
      for (const listener of listeners.slice())
        try {
          listener(...args);
        } catch (error) {
          reportError(error);
        }
    },
  };
}

/** The selected agent or the list cursor is about to move. */
export const selectionMoving = channel();
/** A phone switched between the agent list and a conversation. */
export const phoneScreenChanged = channel();
/** Dropping a linked phone pane left the open agent's entry to rewrite. */
export const agentEntryUncovered = channel();

interface ChatLayout {
  /** Whether this layout is the one that shows Chat now. */
  handles(): boolean;
  show(focus?: () => void): void;
}
const chatLayouts: ChatLayout[] = [];

export function onShowChat(layout: ChatLayout): void {
  chatLayouts.push(layout);
}

/** Asks a hiding layout to show Chat; true if it runs `focus` once shown. */
export function showChat(focus?: () => void): boolean {
  let handled = false;
  for (const layout of chatLayouts.slice())
    try {
      if (!layout.handles()) continue;
      handled = true;
      layout.show(focus);
    } catch (error) {
      reportError(error);
    }
  return handled;
}
