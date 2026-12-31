// Agent-tree focus refreshes the current rows before targeting the cursor.
// Pane exits share the phone menu fallback. The app supplies list rendering
// during startup, keeping focus callers independent of the sidebar root.
// Screen-reader announcements for the tree share one polite live region.
import { $, listEl } from "../dom.js";
import { state } from "../state.js";
import { isTakenOver } from "../active-agents.js";
import {
  presentAgentState,
  QUESTION_DESCRIPTION,
  queuedDescription,
} from "../agent-status.js";
import type { TreeNode } from "../types.js";

export let renderAgentList: () => void;
export function configureAgentFocus(render: () => void): void {
  renderAgentList = render;
}

export let restoringMovedListControl: HTMLElement | null = null;
export function restoreMovedListControl(control: HTMLElement): void {
  restoringMovedListControl = control;
  try {
    control.focus({ preventScroll: true });
  } finally {
    restoringMovedListControl = null;
  }
}

export function focusAgentTree(): boolean {
  renderAgentList();
  const row = agentRowEl(state.cursorId);
  row?.focus();
  return !!row && document.activeElement === row;
}

export function restoreAgentFocus(): boolean {
  if (focusAgentTree()) return true;
  if (!matchMedia("(max-width: 700px)").matches) return false;
  const menu = document.getElementById("menu-btn");
  menu?.focus();
  return document.activeElement === menu;
}

/** The painted list row for an agent, if it is shown. */
export function agentRowEl(id: string): HTMLElement | null {
  return listEl.querySelector<HTMLElement>(
    `.agent[data-id="${CSS.escape(id)}"]`,
  );
}

const treeAnnouncer = $<HTMLElement>("#tree-announcer")!;
export function announceNode(n: TreeNode, action: string): void {
  const takenOver = isTakenOver(n);
  const status = presentAgentState(
    n.status,
    n.restart_parked,
    takenOver,
  ).description;
  const details = [
    action,
    n.title,
    status,
    n.question ? QUESTION_DESCRIPTION : "",
    n.queued ? queuedDescription(n.queued) : "",
  ].filter(Boolean);
  announce(details.join(". "));
}

export function announce(text: string): void {
  // Invariant: Reset first so moving away and back to the same row is announced
  // again.
  treeAnnouncer.textContent = "";
  treeAnnouncer.textContent = text;
}
