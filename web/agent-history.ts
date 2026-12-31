// Which agent history and links open: navigation's history step, Back/Forward
// and hash replay, boot links and Up. web/browser-history.ts does the writing.
import { can, guest, sharedArtifact } from "./access.js";
import { messageLink } from "./message-link.js";
import {
  readArtifactLink,
  readHistoryView,
  readAgentLink,
  type AgentLinkRead,
  type HistoryView,
} from "./deep-link.js";
import {
  keepEntryAddressing,
  resumePendingPhoneView,
  seedPhoneList,
  writeAgentEntry,
  type HistoryMode,
} from "./browser-history.js";
import { phoneListEntry, phoneQuery, syncPhoneScreen } from "./phone-nav.js";
import { reloadChangedTreeLink } from "./shared-trees.js";
import {
  agentEntryUncovered,
  navigate,
  type Transition,
} from "./navigation/index.js";
import {
  pendingDeleteParent,
  refreshSidebarTree,
  visibleRows,
} from "./sidebar/index.js";
import { parseConversationId } from "./backends/conversation-id/index.js";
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
  return !!target && navigate({ kind: "open", agent: target });
}

// Desktop keeps each opened view; phones keep one conversation above the list.
function currentHistoryView(): HistoryView {
  if (state.draft || state.selectedId === DRAFT)
    return { agent: currentParent() || "", draft: true };
  return { agent: state.selectedId, draft: false };
}

export function historyMode({ intent }: Transition): HistoryMode {
  if (intent.kind === "show-list") return "back";
  if (intent.kind === "traverse") return "replace";
  if (intent.kind !== "correct") return "push";
  // Outbox restore shows its agent above the phone list. An accepted delete is
  // the reader's own step unless they are on the phone list.
  return intent.cause === "outbox" ||
    (intent.cause === "delete" && !phoneListEntry())
    ? "push"
    : "replace";
}

/** Writes the open view to history; "push" adds a Back step for a new view. */
export function writeHistory(mode: HistoryMode): void {
  writeAgentEntry(currentHistoryView(), mode);
}

// Make the address bar name the current view without navigating.
function canonicalizeAgentUrl(): void {
  writeHistory("replace");
}
agentEntryUncovered.on(canonicalizeAgentUrl);

function reportAgentUnavailable(): void {
  // Invariant: Malformed, missing, deleted and hidden links look the same.
  requestUiStatus("That agent link is not available");
}

function openLinkedView() {
  messageLink({ action: "history", href: location.hash }, () => {});
}

export function finishBootLink(unavailable = false): void {
  const missing = unavailable && !agentForArtifact(bootAgentLink().id);
  canonicalizeAgentUrl();
  if (missing) reportAgentUnavailable();
  else openLinkedView();
}

/** Where a linked Artifact opens when its agent isn't listed: a conversation on the same Recurse, the current one first. */
export function agentForArtifact(linked: string | null): string | null {
  if (!linked || !can("operate") || !readArtifactLink(location.hash))
    return null;
  const { label } = parseConversationId(linked);
  return (
    [state.selectedId, ...visibleRows().map((row) => row.id)].find(
      (id) => visibleAgent(id) && parseConversationId(id).label === label,
    ) ?? null
  );
}
let lastHandledEntry = "";
const LINK_WAIT_MS = 5000;
function openWhenListed(id: string): void {
  const hash = location.hash;
  const finish = () => {
    removeEventListener("recurse:tree-authoritative", listed);
    clearTimeout(bound);
    if (location.hash === hash) openHistoryEntry(true);
  };
  const listed = () => visibleAgent(id) && finish();
  const bound = setTimeout(finish, LINK_WAIT_MS);
  addEventListener("recurse:tree-authoritative", listed);
  void refreshSidebarTree();
}
function openHistoryEntry(listed = false): void {
  if (reloadChangedTreeLink() || phoneListEntry()) return;
  // Invariant: Boot restores the URL after the first tree read. Until then
  // leave the URL and selection alone instead of reporting the link missing.
  const fallback = visibleRows()[0]?.id;
  if (!fallback) return;
  const entry = readHistoryView(history.state, location.hash);
  const current = currentHistoryView();
  if (entry.draft && current.draft && entry.agent === current.agent) return;
  const link = readAgentLink(location.hash);
  if (!link.present) entry.agent = state.selectedId || fallback;
  else if ((!embedded || listed) && !visibleAgent(entry.agent))
    entry.agent = agentForArtifact(entry.agent) ?? entry.agent;
  const known = visibleAgent(entry.agent);
  if (embedded && !known && !listed && link.present)
    return openWhenListed(entry.agent);
  const target = known ? entry.agent : fallback;
  // Invariant: Deduplicate navigation by full input and unchanged outgoing
  // view. Popstate/hashchange describe one traversal; later same-URL navigation
  // still counts, while unavailable notices happen only once.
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
    openLinkedView();
    return;
  }
  navigate({ kind: "traverse", agent: target });
  if (known) openLinkedView();
  if (!known) {
    keepEntryAddressing(entry);
    reportAgentUnavailable();
  }
}

export function openSharedArtifact() {
  const link = guest!.link;
  const panes = document.getElementById("panes")!;
  const notice = document.createElement("p");
  notice.className = "guest-link-ended";
  notice.textContent = `This link only shares ${link.label}`;
  document.body.classList.add("shared-artifact");
  document.body.replaceChildren(
    panes,
    notice,
    document.getElementById("pane-announcer")!,
  );
  const show = () => {
    const agent = readAgentLink(location.hash);
    const allowed =
      (!agent.present || agent.id === link.root) &&
      readArtifactLink(location.hash) === link.artifact &&
      new URLSearchParams(location.hash.slice(1))
        .getAll("version")
        .every((value) => value === link.version);
    panes.style.display = allowed ? "" : "none";
    notice.hidden = allowed;
    if (allowed) openLinkedView();
  };
  addEventListener("hashchange", show);
  show();
  return show;
}

if (!sharedArtifact) {
  addEventListener("popstate", () => {
    resumePendingPhoneView();
    syncPhoneScreen();
    openHistoryEntry();
  });
  addEventListener("hashchange", () => openHistoryEntry());
  phoneQuery.addEventListener("change", () => {
    seedPhoneList();
    syncPhoneScreen();
  });
  seedPhoneList();
  syncPhoneScreen();
}
