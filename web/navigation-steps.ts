// Implements each navigation step for web/navigation/, which owns their order.
// A step does only its own work; it never calls a later step early.
import {
  DRAFT,
  LAST_AGENT_KEY,
  currentUiOwnerId,
  embedded,
  state,
} from "./state.js";
import { listEl } from "./dom.js";
import {
  installNavigationSteps,
  selectionMoving,
  type Transition,
} from "./navigation/index.js";
import { stageOpenComment, showPendingComments } from "./comments.js";
import { disarmDelete, refreshUpBtn } from "./agent-controls.js";
import {
  abandonBackgroundWarming,
  enterConversation,
  refreshConv,
  renderDraft,
  renderEmptyAgentList,
  retargetFocusedEvents,
  saveThreadViewport,
  showSelectedConversation,
} from "./conversation/index.js";
import { beginShowingConversation } from "./show-timing.js";
import { beginPaneVisit, syncPanes } from "./panes.js";
import { preloadSkills } from "./skills.js";
import {
  focusComposerAtEnd,
  promoteComposerOwner,
  snapshotComposerOwner,
  switchComposerOwner,
} from "./composer/index.js";
import { focusAgentTree, noteSelection } from "./sidebar/index.js";
import { historyMode, writeHistory } from "./agent-history.js";
import { showOpenedRow } from "./sidebar.js";

/** Whether a navigation sends its focused read now. */
function reads({ intent }: Transition): boolean {
  if (intent.kind === "draft") return false;
  if (intent.kind !== "correct") return true;
  // Reclaim and outbox run inside a poll that reads next; recovery and an
  // emptied list have nothing to read; a hidden Side frame stays paused.
  const { cause } = intent;
  return cause === "delete" || (cause === "boot" && !embedded);
}
const recovers = ({ intent }: Transition) =>
  intent.kind === "correct" && intent.cause === "recover";
const keepsAttachments = (move: Transition) =>
  recovers(move) || move.intent.kind === "promote";

installNavigationSteps({
  focus: () => (listEl.contains(document.activeElement) ? "list" : "other"),
  run: {
    leave(move) {
      if (move.intent.kind === "show-list") return stageOpenComment();
      const { from, to } = move;
      if (to.agent !== from.agent) {
        stageOpenComment();
        disarmDelete();
      }
      if (to.agent !== from.agent || to.agent !== state.cursorId)
        selectionMoving.emit();
      if (from.agent && from.agent !== to.agent && from.agent !== DRAFT)
        saveThreadViewport();
      // Invariant: Recovery skips the outgoing snapshot; the composer already
      // holds the recovered text.
      if (!recovers(move)) snapshotComposerOwner(currentUiOwnerId());
    },
    commit(move) {
      const { from, to } = move;
      state.openConvHash = "";
      showPendingComments();
      // An emptied list keeps the composer's owner and the folds as they were.
      if (move.clears) return;
      // Invariant: A new draft never inherits a saved agent's or a replaced
      // draft's text; the replaced draft is unreachable, so its record drops.
      if (to.agent === DRAFT)
        return switchComposerOwner(currentUiOwnerId(), from.agent === DRAFT);
      noteSelection(to.agent);
      // Invariant: Staged files switch through the same owner lifecycle as
      // text. Saved owners stay cached; an unreachable draft is disposed,
      // while promotion transfers both views to the created conversation.
      if (from.agent === DRAFT && keepsAttachments(move))
        promoteComposerOwner(to.agent);
      else switchComposerOwner(to.agent, from.agent === DRAFT);
    },
    clear() {
      retargetFocusedEvents(null);
      state.currentConv = null;
      renderEmptyAgentList();
    },
    "end-visit"({ from, to }) {
      // Invariant: Cancel departed work before registering the new visit's
      // probes. Re-selecting the same conversation keeps still-relevant work.
      if (to.agent !== from.agent) abandonBackgroundWarming();
      beginPaneVisit(to.agent);
    },
    "focused-read"(move) {
      const id = move.to.agent;
      // Invariant: Only a navigation that reads is an interaction worth
      // timing; a correction nobody asked for stays out of the numbers.
      if (id !== DRAFT && reads(move)) beginShowingConversation(id);
      // Invariant: Never inherit the previous agent's Stop eligibility across
      // a cache miss; Stop always targets the open conversation.
      const cached = state.convCache.peek(id);
      state.selectedRunning =
        Boolean(cached?.active_run) || cached?.status === "running";
      if (!cached) state.currentConv = null;
      const thread =
        id !== DRAFT ? enterConversation(id, keepsAttachments(move)) : null;
      // Read before painting: a long cached thread must not delay the read.
      if (reads(move)) refreshConv();
      // Invariant: Warm cached threads stay interactive while reconciling.
      // Cold switches stand down old chrome; draft promotion is already this
      // conversation and must never dim or become inert.
      if (id !== DRAFT)
        showSelectedConversation(id, thread, keepsAttachments(move));
      else renderDraft();
      // Invariant: A first visit to a working folder fetches its skills, which
      // backgroundWork does not hold; send it after the focused read.
      preloadSkills();
    },
    panes: () => syncPanes(),
    list: ({ to }) => showOpenedRow(to.agent),
    focus({ to }) {
      if (to.focus === "list") focusAgentTree();
    },
    history: (move) => writeHistory(historyMode(move)),
    chrome({ to, clears }) {
      try {
        if (clears) localStorage.removeItem(LAST_AGENT_KEY);
        else if (to.agent !== DRAFT && !embedded)
          localStorage.setItem(LAST_AGENT_KEY, to.agent);
      } catch {}
      refreshUpBtn();
    },
    compose({ to }) {
      // Invariant: Last, once history has shown the conversation: from the
      // phone list the main view stays inert until then.
      if (to.focus === "composer") focusComposerAtEnd();
    },
  },
});
