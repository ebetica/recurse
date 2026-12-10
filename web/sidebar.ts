// Opening a conversation snaps its keyboard cursor; j/k only move that cursor.
// Keyed forest rows preserve DOM/scroll; tree_projection owns reveal policy.
// Rename/swipe freeze repaint until done; accepted deletes fence older reads.
// Rows keep title, badges and time on one line; models stay in the composer.
import { sharedTrees } from "./shared-trees.js";
import { remoteSectionHeader } from "./backends/discovery/index.js";
import { treeOf } from "./backends/tree.js";
import { backends } from "./backends/backend.js";
import { parseConversationId } from "./backends/conversation-id/index.js";
import { html, render } from "lit";
import { repeat } from "lit/directives/repeat.js";
import { unsafeHTML } from "lit/directives/unsafe-html.js";
import {
  currentUiOwnerId,
  state,
  DRAFT,
  LAST_AGENT_KEY,
  embedded,
} from "./state.js";
import { $, listEl, inputEl } from "./dom.js";
import { guest } from "./access.js";
import { NEW_ICON } from "./icons.js";
import { onEnvironmentsChange } from "./environments.js";
import {
  abandonBackgroundWarming,
  refreshConv,
  showSelectedConversation,
} from "./conversation/fetch.js";
import { beginShowingConversation } from "./show-timing.js";
import { beginPaneVisit, syncPanes } from "./panes.js";
import { guardLeaveComments } from "./comments.js";
import {
  clearDeleteArm,
  disarmDelete,
  isDeleteArmed,
  killAgent,
  refreshUpBtn,
} from "./agent-controls.js";
import {
  goUp,
  openHistoryEntry,
  syncHistoryToSelection,
} from "./agent-history.js";
import { phoneNavigation, phoneListEntry } from "./phone-nav.js";
import { preloadSkills } from "./skills.js";
import {
  promoteComposerOwner,
  snapshotComposerOwner,
  switchComposerOwner,
} from "./composer/view-state.js";
import {
  applySelectedRowReveal,
  nearestRowScrollTop,
  requestSelectedRowReveal,
  resolveHAction,
  resolveLAction,
} from "./tree_projection.js";
import {
  SIDEBAR_CHANGE,
  collapsedAgent,
  focusAgentTree,
  foldAgent,
  initAgentDrag,
  initRowTouch,
  isDraggingAgent,
  keepSubagentsOpen,
  noteSelection,
  restoreMovedListControl,
  sectionKey,
  startDraft,
  unfoldAgent,
  agentRowEl,
  announceNode,
  agentRowT,
  isRenaming,
  type TreeRowHandlers,
  removalUnconfirmed,
  visibleTree,
  type TreeEntry,
} from "./sidebar/index.js";

let selectedRowReveal = requestSelectedRowReveal("");
let openSection = { id: "", section: "" };

function anchorId(): string {
  if (state.draft) return state.draft.parent || "";
  return state.selectedId && state.nodes[state.selectedId]
    ? state.selectedId
    : "";
}

function anchorHasChildren(anchor: string): boolean {
  return (
    !!anchor &&
    Object.values(state.nodes).some((node) => node.parent === anchor)
  );
}

// Agent ids key real rows; one fixed sentinel keys the draft row.
const rowKey = (e: TreeEntry): string =>
  e.header
    ? `section:${sectionKey(e.header)}`
    : e.draftRow
      ? "__draft__"
      : e.n!.id;

// Invariant: Row clicks re-run after the unsent-comments guard resolves.
function rowClick(id: string): void {
  if (rowTouch.takeTap()) return;
  if (id !== state.selectedId && !guardLeaveComments(() => rowClick(id)))
    return;
  state.cursorId = id;
  selectAgent(id);
}
function rowDblClick(id: string): void {
  if (id !== state.selectedId && !guardLeaveComments(() => rowDblClick(id)))
    return;
  selectAgent(id);
}
function treeRowHandlers(): TreeRowHandlers {
  return {
    armed: isDeleteArmed(),
    click: rowClick,
    dblclick: rowDblClick,
    draftClick: () => {
      syncHistoryToSelection();
      inputEl.focus();
    },
  };
}

export function renderSidebar(): void {
  // Invariant: Repainting during imperative rename/swipe would destroy input or
  // overwrite live gesture classes. Freeze until the interaction completes.
  if (isRenaming() || rowTouch.active() || isDraggingAgent()) return;
  if (
    !state.nodes[state.cursorId] &&
    state.nodes[state.selectedId] &&
    !removalUnconfirmed(state.cursorId)
  ) {
    state.cursorId = state.selectedId;
    window.dispatchEvent(new Event("recurse:selection-change"));
    disarmDelete();
  }
  const sharedLabel = $("#shared-tree-status")!;
  sharedLabel.hidden = sharedTrees === null;
  const rootCount = Object.values(state.nodes).filter(
    (node) => !node.parent,
  ).length;
  sharedLabel.textContent = rootCount
    ? `${rootCount} shared conversation${rootCount === 1 ? "" : "s"}`
    : "Shared conversations are unavailable.";
  const entries = visibleTree();
  const rows = entries.flatMap((e) => (e.n ? [e.n] : []));
  // Invariant: A vanished cursor cannot retain an armed delete.
  if (isDeleteArmed() && !rows.find((n) => n.id === state.cursorId))
    clearDeleteArm();
  const focused = document.activeElement;
  const hadListFocus =
    focused instanceof HTMLElement && listEl.contains(focused);
  // Invariant: One section per backend, in backends() order; the home's rows
  // sit directly in the list, each remote's below its divider and header.
  render(
    html`${repeat(
      backends().filter(
        (backend) =>
          sharedTrees === null ||
          entries.some(
            (entry) =>
              entry.n &&
              parseConversationId(entry.n.id).label === backend.label,
          ),
      ),
      (backend) => backend.label,
      (backend) => {
        const { label } = backend;
        const sectionRows = repeat(
          entries.filter((e) =>
            e.draftRow
              ? (state.draft?.backendLabel ?? "") === label
              : e.header
                ? e.header.backend === label
                : parseConversationId(e.n!.id).label === label,
          ),
          rowKey,
          (entry) => agentRowT(entry, treeRowHandlers()),
        );
        if (!label) return sectionRows;
        const connected = treeOf(backend).status === "connected";
        return html`<section
          class="backend-section"
          data-backend=${label}
          role="group"
          aria-label=${label}
        >
          <hr />
          <div class="backend-section-header">
            ${remoteSectionHeader(backend)}
            <button
              class="icon-btn lg backend-new-agent"
              aria-label=${`New agent on ${label}`}
              title=${connected
                ? `New agent on ${label}`
                : `${label} is offline`}
              ?disabled=${!connected}
              ?hidden=${sharedTrees !== null}
              @click=${() => startDraft(label)}
            >
              ${unsafeHTML(NEW_ICON)}
            </button>
          </div>
          ${sectionRows}
        </section>`;
      },
    )}`,
    listEl,
  );
  rowTouch.sync();

  // Invariant: Opening gets one centring pass after keyed row creation, and
  // again when the open row moves to another section. Polls never otherwise
  // recenter or override scrolling.
  let section: string | null = null;
  let title = "";
  for (const entry of entries) {
    if (entry.header) title = sectionKey(entry.header);
    else if (entry.n?.id === state.selectedId) section = title;
  }
  if (section !== null) {
    const { id, section: before } = openSection;
    if (id === state.selectedId && before !== section)
      selectedRowReveal = requestSelectedRowReveal(id);
    openSection = { id: state.selectedId, section };
  }
  selectedRowReveal = applySelectedRowReveal(
    selectedRowReveal,
    rows.map((n) => n.id),
    listEl,
    (id) => agentRowEl(id),
  );
  // Lit's keyed moves can blur a control even when it survives the render.
  if (
    hadListFocus &&
    document.activeElement === document.body &&
    listEl.contains(focused)
  )
    restoreMovedListControl(focused);
}

window.addEventListener("recurse:stop-pending", () => renderSidebar());
window.addEventListener(SIDEBAR_CHANGE, () => renderSidebar());
setInterval(() => renderSidebar(), 30_000);
onEnvironmentsChange(() => renderSidebar());

let lastAgentId: string | null = null;

/** Reopens the agent open before the current one; `g a` alternates them. */
export function openLastAgent(): void {
  if (lastAgentId && state.nodes[lastAgentId]) selectAgent(lastAgentId);
}

export function selectAgent(
  id: string,
  refetch = true,
  preserveAttachments = false,
  skipComposerSnapshot = false,
): void {
  if (id !== state.selectedId) disarmDelete();
  if (id !== state.cursorId || id !== state.selectedId)
    window.dispatchEvent(new Event("recurse:selection-change"));
  const treeFocused = listEl.contains(document.activeElement);
  const outgoing = state.selectedId;
  if (outgoing && outgoing !== id && outgoing !== DRAFT) lastAgentId = outgoing;
  const outgoingUiOwner = currentUiOwnerId();
  // Invariant: The field still belongs to the outgoing owner here. Snapshot
  // before any selectedId/draft mutation so even a cold async navigation cannot
  // retarget it.
  if (!skipComposerSnapshot) snapshotComposerOwner(outgoingUiOwner);
  // Invariant: Staged files switch through the same owner lifecycle as text.
  // Saved owners stay cached; an unreachable draft is disposed by dropPrevious
  // below, while draft promotion transfers both views to the newly created
  // conversation.
  state.draft = null;
  noteSelection(id);
  state.selectedId = id;
  state.cursorId = id;
  if (outgoing === DRAFT && preserveAttachments) promoteComposerOwner(id);
  else switchComposerOwner(id, outgoing === DRAFT);
  if (state.nodes[id]) announceNode(state.nodes[id], "Opened conversation");
  selectedRowReveal = requestSelectedRowReveal(id);
  state.openConvHash = "";
  // Invariant: Cancel departed work before registering the new visit's probes.
  // Re-selecting the same conversation keeps still-relevant work.
  if (id !== outgoing) abandonBackgroundWarming();
  // End the old pane visit before the focused read. The new grid can paint
  // immediately, but its panes never receive the previous agent's data.
  beginPaneVisit(id);
  // Invariant: Only a navigation that will read this conversation is an
  // interaction worth timing. Reclaiming a deleted selection passes
  // refetch=false, and recording it would put a switch nobody asked for into
  // the reported numbers.
  if (id !== DRAFT && refetch) beginShowingConversation(id);
  // Invariant: Never inherit the previously-open agent's Stop eligibility
  // across a cache miss: stop actions always target the open conversation,
  // never stale chrome.
  const cached = state.convCache.peek(id);
  state.selectedRunning =
    Boolean(cached?.active_run) || cached?.status === "running";
  if (!cached) state.currentConv = null;
  if (id !== DRAFT && !embedded) {
    try {
      localStorage.setItem(LAST_AGENT_KEY, id);
    } catch {}
  }
  // Invariant: Warm cached threads stay interactive while reconciling. Cold
  // switches stand down old chrome; owner-preserving draft promotion is already
  // this conversation and must never dim or become inert.
  if (id !== DRAFT) showSelectedConversation(id, preserveAttachments);
  preloadSkills();
  // Dispatch the focused read before mounting saved panes. Its hold keeps
  // closed-pane probes from taking a connection ahead of the focused read.
  if (refetch) refreshConv();
  syncPanes();
  renderSidebar();
  if (treeFocused) focusAgentTree();
  syncHistoryToSelection();
  refreshUpBtn();
}

window.addEventListener("popstate", () => openHistoryEntry(true));
window.addEventListener("hashchange", () => openHistoryEntry(false));

export function treeAscendOrCollapse(): void {
  const anchor = anchorId();
  const action = resolveHAction(
    state.cursorId,
    anchor,
    anchorHasChildren(anchor),
    collapsedAgent() === anchor,
  );
  if (action === "collapse") {
    foldAgent(anchor);
    renderSidebar();
    if (state.nodes[anchor])
      announceNode(state.nodes[anchor], "Collapsed subagents");
    return;
  }
  goUp();
}

export function treeExpandIfCollapsed(): boolean {
  const anchor = anchorId();
  if (
    resolveLAction(state.cursorId, anchor, collapsedAgent() === anchor) !==
    "expand"
  )
    return false;
  unfoldAgent();
  keepSubagentsOpen(anchor);
  renderSidebar();
  if (state.nodes[anchor])
    announceNode(state.nodes[anchor], "Expanded subagents");
  return true;
}

export function moveCursor(id: string): void {
  if (id !== state.cursorId)
    window.dispatchEvent(new Event("recurse:selection-change"));
  const treeFocused = listEl.contains(document.activeElement);
  state.cursorId = id;
  if (state.nodes[id]) announceNode(state.nodes[id], "Agent cursor");
  renderSidebar();
  // Invariant: Minimal explicit scroll keeps the cursor visible without
  // stealing Normal-mode focus; tree-held focus suppresses competing browser
  // scrolling.
  revealCursorRowNearest(id);
  if (treeFocused) agentRowEl(id)?.focus({ preventScroll: true });
}

// Bring the cursor row into view within the sidebar list only — never the page
// or composer — and only when it's off-screen.
function revealCursorRowNearest(id: string): void {
  const row = agentRowEl(id);
  if (!row) return;
  const listRect = listEl.getBoundingClientRect();
  const rowRect = row.getBoundingClientRect();
  const nextScrollTop = nearestRowScrollTop(
    listRect.top,
    listEl.clientHeight,
    listEl.scrollTop,
    rowRect.top,
    rowRect.height,
  );
  if (nextScrollTop !== listEl.scrollTop) listEl.scrollTop = nextScrollTop;
}

// The phone list is a screen, not a dismissible drawer.
const sidebar = $("#sidebar")!;
const menuBtn = $<HTMLButtonElement>("#menu-btn")!;
menuBtn.onclick = () => {
  if (phoneNavigation()) {
    if (!phoneListEntry() && guardLeaveComments(() => history.back()))
      history.back();
    return;
  }
  const hidden = sidebar.classList.toggle("desktop-hidden");
  menuBtn.setAttribute("aria-expanded", String(!hidden));
};

if (guest) {
  const line = $("#brand-name")!;
  line.textContent = `Shared link · ${guest.name}`;
  line.hidden = false;
}

const rowTouch = initRowTouch({
  repaint: renderSidebar,
  remove: killAgent,
});
initAgentDrag(rowTouch.blocksDrag, renderSidebar);
