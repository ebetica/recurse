// Keeps browser history and the address bar in step with the open agent:
// writes entries on selection, replays Back/Forward/hash and boot links into
// selection, and owns "Up to parent". Opens agents through the openAgent hook.
// The sidebar root registers the popstate/hashchange listeners.
import { openArtifactLink } from "./artifacts/index.js";
import { guardLeaveComments } from "./comments.js";
import {
  agentLinkUrl,
  historyDisposition,
  readHistoryView,
  readAgentLink,
  type AgentLinkRead,
  type HistoryView,
} from "./deep-link.js";
import {
  deferImageVisitSelectionHistory,
  phoneListEntry,
  syncPhoneSelection,
} from "./phone-nav.js";
import { reloadChangedTreeLink } from "./shared-trees.js";
import {
  openAgent,
  pendingDeleteParent,
  refreshSidebarTree,
  visibleRows,
} from "./sidebar/index.js";
import { DRAFT, embedded, state, visibleAgent } from "./state.js";
import { requestUiStatus } from "./ui-events.js";

const openedLink = readAgentLink(location.hash);

/** The address's agent link, else the one the page was opened with. */
export function bootAgentLink(): AgentLinkRead {
  // Invariant: Going back to the phone list before the first tree arrives
  // drops the hash; boot still opens the link the page was opened with, as it
  // would have had the tree come first, never an arbitrary first row.
  const link = readAgentLink(location.hash);
  return link.present ? link : openedLink;
}

// Marks correction rather than reader navigation for historyDisposition.
let correctingHistory = false;

/** The current history entry's state object, or an empty one. */
function historyState(): { settings?: unknown; [key: string]: unknown } {
  return history.state && typeof history.state === "object"
    ? history.state
    : {};
}

// Climbs the live routing parent via goUp; browser Back remains a separate
// return-to-previous-view action, regardless of navigation depth.
export function currentParent(): string | null {
  if (state.draft) return state.draft.parent;
  if (!state.selectedId || state.selectedId === DRAFT) return null;
  return (
    state.nodes[state.selectedId]?.parent ||
    pendingDeleteParent(state.selectedId) ||
    null
  );
}
export function goUp(): boolean {
  const target = currentParent();
  if (!target) return false;
  if (!guardLeaveComments(() => void goUp())) return false;
  openAgent(target);
  return true;
}

// Desktop keeps each opened view; phones keep one conversation above the list.
function currentHistoryView(): HistoryView {
  if (state.draft || state.selectedId === DRAFT)
    return { agent: currentParent() || "", draft: true };
  return { agent: state.selectedId, draft: false };
}

export function syncHistoryToSelection(): void {
  const correction = correctingHistory;
  if (!deferImageVisitSelectionHistory(() => writeSelectionHistory(correction)))
    writeSelectionHistory(correction);
}

function writeSelectionHistory(correctingHistory: boolean): void {
  const next = currentHistoryView();
  const url = agentLinkUrl(location.href, next.agent, correctingHistory);
  if (syncPhoneSelection(next, url, correctingHistory)) return;
  const entry = readHistoryView(history.state, location.hash);
  const { phoneScreen: _screen, phonePane: _pane, ...base } = historyState();
  const stamped = { ...base, recurseView: next };
  try {
    // Invariant: A frame's entries would join the parent page's Back stack.
    if (
      !embedded &&
      historyDisposition(entry, next, correctingHistory) === "push"
    ) {
      // Invariant: A new entry is not one of Settings' Back steps.
      const { settings: _settings, ...fresh } = stamped;
      history.pushState(fresh, "", url);
    } else history.replaceState(stamped, "", url);
  } catch {}
}

// Corrects the current entry without creating an unchosen Back step.
export function asHistoryCorrection<T>(select: () => T): T {
  correctingHistory = true;
  try {
    return select();
  } finally {
    correctingHistory = false;
  }
}

// Make the address bar name the current view without navigating.
export function canonicalizeAgentUrl(): void {
  asHistoryCorrection(syncHistoryToSelection);
}

// Rejected cold links strip; history replay keeps its entry on transient misses.
function keepEntryAddressing(view: HistoryView): void {
  const base = historyState();
  try {
    history.replaceState(
      { ...base, recurseView: view },
      "",
      agentLinkUrl(location.href, view.agent),
    );
  } catch {}
}

function reportAgentUnavailable(): void {
  // Invariant: Malformed, missing, deleted and hidden links look the same.
  requestUiStatus("That agent link is not available");
}

export function finishBootLink(unavailable = false): void {
  canonicalizeAgentUrl();
  if (unavailable) reportAgentUnavailable();
  else openArtifactLink();
}
// URL traversals can be undone for unsent work; push/replace fire no event.
let lastHandledEntry = "";
const LINK_WAIT_MS = 5000;
function openWhenListed(id: string, traversed: boolean): void {
  const hash = location.hash;
  const finish = () => {
    removeEventListener("recurse:tree-authoritative", listed);
    clearTimeout(bound);
    if (location.hash === hash) openHistoryEntry(traversed, true);
  };
  const listed = () => visibleAgent(id) && finish();
  const bound = setTimeout(finish, LINK_WAIT_MS);
  addEventListener("recurse:tree-authoritative", listed);
  void refreshSidebarTree();
}
export function openHistoryEntry(traversed: boolean, listed = false): void {
  if (reloadChangedTreeLink() || phoneListEntry()) return;
  // Invariant: Boot restores the URL after the first tree read. Until then
  // leave the URL and selection alone instead of reporting the link missing.
  const fallback = visibleRows()[0]?.id;
  if (!fallback) return;
  const entry = readHistoryView(history.state, location.hash);
  const current = currentHistoryView();
  if (entry.draft && current.draft && entry.agent === current.agent) return;
  if (!readAgentLink(location.hash).present)
    entry.agent = state.selectedId || fallback;
  const known = visibleAgent(entry.agent);
  if (embedded && !known && !listed && readAgentLink(location.hash).present)
    return openWhenListed(entry.agent, traversed);
  const target = known ? entry.agent : fallback;
  // Invariant: Deduplicate navigation by full input and unchanged outgoing
  // view. Popstate/hashchange describe one traversal; later same-URL navigation
  // still counts, while refusals and unavailable notices happen only once.
  const handled = [
    [location.href, history.state?.artifactView?.visit].join("\u0001"),
    entry.agent,
    entry.draft,
    current.agent,
    current.draft,
  ].join("\u0000");
  if (handled === lastHandledEntry) return;
  lastHandledEntry = handled;
  // Invariant: Draft-ness distinguishes real moves even when agent ids match.
  // Leaving a draft for its parent differs from revisiting that draft's entry.
  if (target === current.agent && entry.draft === current.draft) {
    if (known) canonicalizeAgentUrl();
    else {
      keepEntryAddressing(entry);
      reportAgentUnavailable();
    }
    openArtifactLink();
    return;
  }
  // Invariant: Unsent comments undo refused navigation, never push
  // replacements. Repeated Back must not grow history or discard the original
  // entry.
  if (!guardLeaveComments(() => history.go(traversed ? -1 : 1))) {
    if (traversed) history.go(1);
    else history.back();
    return;
  }
  asHistoryCorrection(() => openAgent(target));
  if (known) openArtifactLink();
  if (!known) {
    keepEntryAddressing(entry);
    reportAgentUnavailable();
  }
}
