// The open agent's controls outside the list: Up, Share link and Delete.
// Covers their availability, the Delete arm/confirm chord and pane-menu button
// with its hold tip, and choosing a surviving selection after an accepted
// delete. Opens agents and repaints the list through the sidebar hooks.
import { conversationUiState } from "./conversation-ui-state/index.js";
import { renderEmptyAgentList } from "./conversation/index.js";
import {
  asHistoryCorrection,
  canonicalizeAgentUrl,
  currentParent,
  goUp,
  syncHistoryToSelection,
} from "./agent-history.js";
import { treeLinkUrl } from "./deep-link.js";
import { $, titleEl } from "./dom.js";
import { can } from "./access.js";
import { attachHoldTip } from "./hold-tip.js";
import { phoneListEntry } from "./phone-nav.js";
import { resolveConfirmedRemovalSelection } from "./selection.js";
import {
  announceNode,
  deleteAgent,
  focusAgentTree,
  openAgent,
  renderAgentList,
  type PendingDelete,
} from "./sidebar/index.js";
import { DRAFT, LAST_AGENT_KEY, state, visibleAgent } from "./state.js";
import { copyLink } from "./tool_details.js";

let deleteArmed = false;
let disarmTimer = 0;
// Saved/deep-link selection keeps Delete until the first tree proves absence.
let treeSnapshotKnown = false;

/** Whether the delete chord is armed for the cursor row. */
export function isDeleteArmed(): boolean {
  return deleteArmed;
}

/** Forgets the selection once the agent list is empty. */
export function clearSelectionState(): void {
  state.selectedId = "";
  state.cursorId = "";
  state.currentConv = null;
  state.openConvHash = "";
  try {
    localStorage.removeItem(LAST_AGENT_KEY);
  } catch {}
  renderEmptyAgentList();
}

// Arms then confirms modifier-X deletion of the painted cursor target. Any
// other key/click or timeout disarms, preventing stray destructive chords.
export function armDelete(timeoutMs = 3000): void {
  if (!state.nodes[state.cursorId]) return;
  deleteArmed = true;
  const target = state.nodes[state.cursorId];
  if (target)
    announceNode(
      target,
      "Delete armed; press the delete shortcut again to confirm",
    );
  const onOpen = state.cursorId === state.selectedId;
  titleEl.classList.toggle("armed", onOpen);
  trashBtn.classList.toggle("armed", onOpen);
  trashBtn.querySelector(".action-label")!.textContent = onOpen
    ? "Confirm delete agent and descendants"
    : "Delete agent";
  if (onOpen) trashHold.pin();
  renderAgentList();
  clearTimeout(disarmTimer);
  if (timeoutMs > 0)
    disarmTimer = setTimeout(disarmDelete, timeoutMs) as unknown as number;
}
export function clearDeleteArm(): void {
  deleteArmed = false;
  clearTimeout(disarmTimer);
  titleEl.classList.remove("armed");
  trashBtn.classList.remove("armed");
  trashBtn.querySelector(".action-label")!.textContent = "Delete agent";
  trashHold.hide();
}
export function disarmDelete(): void {
  if (!deleteArmed) return;
  clearDeleteArm();
  renderAgentList();
}
document.addEventListener(
  "click",
  (e) => {
    // Invariant: Capture runs before Delete's arm/confirm handler.
    // Exempt its button or the confirming tap would be disarmed first.
    if ((e.target as HTMLElement | null)?.closest?.("#trash-btn")) return;
    disarmDelete();
  },
  true,
);

export function killSelected(): void {
  killAgent(state.cursorId);
}

// Keyboard, swipe and pane-menu deletion share the same navigation path.
export function killAgent(dying: string | null | undefined): void {
  if (!dying || !state.nodes[dying]) return;
  trashHold.hide();
  deleteAgent(dying, settleRemovalSelection);
}

// Invariant: Accepted 200/202 deletes settle selection against surviving
// rows. Reclaim removed UI owners after navigation; refusal never changes
// selection.
function settleRemovalSelection(op: PendingDelete): void {
  const { selection, removedIds } = op;
  // Invariant: Navigate first: switching composer owners snapshots the
  // outgoing UI state, so reclaim deleted owners after the switch rather
  // than writing one back.
  try {
    const target = resolveConfirmedRemovalSelection(
      selection?.selectedId ?? null,
      op.neighbourIds,
      state.selectedId,
      new Set(Object.keys(state.nodes)),
    );
    if (target) {
      if (phoneListEntry()) asHistoryCorrection(() => openAgent(target));
      else openAgent(target);
    } else if (
      selection?.selectedId === state.selectedId &&
      !Object.keys(state.nodes).length
    ) {
      clearSelectionState();
      renderAgentList();
      if (phoneListEntry()) canonicalizeAgentUrl();
      else syncHistoryToSelection();
      refreshUpBtn();
    }
    renderAgentList();
    if (op.treeFocused) focusAgentTree();
  } finally {
    for (const id of removedIds) conversationUiState.remove(id);
  }
}

const shareBtn = $<HTMLButtonElement>("#share-link-btn")!;
shareBtn.onclick = async () => {
  let node = state.nodes[state.selectedId];
  if (!node) return;
  const seen = new Set<string>();
  while (node.parent && state.nodes[node.parent] && !seen.has(node.id)) {
    seen.add(node.id);
    node = state.nodes[node.parent];
  }
  await copyLink(
    treeLinkUrl(location.href, [node.id]),
    $("#share-link-status")!,
  );
};

// ---------------- up-to-parent button (visible twin of the phone back button)
const upTop = $("#up-top")!;
upTop.onclick = goUp;

// Touch Delete arms/confirms only the painted open agent and its subtree.
const trashBtn = $<HTMLButtonElement>("#trash-btn")!;
// Arm flag owns confirmation; holds reveal only, with no redundant menu tip.
const trashHold = attachHoldTip(trashBtn, document, {
  text: () =>
    trashBtn.closest("#pane-menu")
      ? null
      : trashBtn.classList.contains("on")
        ? deleteArmed
          ? "Tap again to delete this agent and all its descendants"
          : "Delete this agent and all its descendants"
        : null,
  enabled: () => trashBtn.classList.contains("on"),
  onHoldEnd: () => {
    // Invariant: A held peek cannot leave the next tap armed for deletion.
    disarmDelete();
    trashHold.show();
  },
});
trashBtn.onclick = () => {
  if (trashHold.takeHoldConsumed()) return;
  if (deleteArmed && state.cursorId === state.selectedId) {
    disarmDelete();
    killAgent(state.selectedId);
  } else {
    disarmDelete();
    state.cursorId = state.selectedId;
    armDelete();
  }
};

if (!can("operate")) {
  shareBtn.remove();
  trashBtn.remove();
}

export function refreshUpBtn(authoritativeTree = false): void {
  if (authoritativeTree) treeSnapshotKnown = true;
  const hasParent = currentParent() !== null;
  upTop.classList.toggle("on", hasParent);
  const selectedSaved = !!state.selectedId && state.selectedId !== DRAFT;
  const savedAgent =
    selectedSaved &&
    (visibleAgent(state.selectedId) ||
      // Invariant: Before the first tree response, a selected deep link or
      // cached conversation is enough to show the affordance. Once a response
      // lands, only its own rows keep it visible.
      !treeSnapshotKnown);

  shareBtn.hidden = !savedAgent;
  trashBtn.classList.toggle("on", savedAgent);
  trashHold.sync();
}
