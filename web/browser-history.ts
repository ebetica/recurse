// Every write to browser history and the address bar: the open agent's entry,
// the phone list, phone panes and their steps, viewers, Settings and Artifact
// views.
import { agentEntryUncovered } from "./navigation/index.js";
import { $ } from "./dom.js";
import {
  agentLinkUrl,
  readAgentLink,
  readArtifactLink,
  readHistoryView,
  type HistoryView,
} from "./deep-link.js";
import { storedKeys } from "./panes/index.js";
import type { FileTabDescriptor } from "./panes/file-tabs.js";
import {
  phoneListEntry,
  phoneNavigation,
  syncPhoneScreen,
} from "./phone-nav.js";
import { embedded } from "./state.js";

let resyncPane = () => {};

/** The current history entry's state object, or an empty one. */
function historyState(): { settings?: unknown; [key: string]: unknown } {
  return history.state && typeof history.state === "object"
    ? history.state
    : {};
}

export type HistoryMode = "push" | "replace" | "back";

let pendingPhoneView: { view: HistoryView; url: string } | null = null;

/** Gives a phone a list entry below the open conversation. */
export function seedPhoneList(): void {
  if (!phoneNavigation() || history.state?.phoneScreen) return;
  const base = history.state ?? {};
  const href = location.href;
  history.replaceState(
    { ...base, phoneScreen: "list" },
    "",
    agentLinkUrl(href, "", false),
  );
  const hash = new URL(href).hash;
  if (
    readAgentLink(hash).present ||
    readArtifactLink(hash) ||
    base.recurseView?.draft
  )
    history.pushState({ ...base, phoneScreen: "conversation" }, "", href);
}

// Phones keep one conversation entry above the list; a chosen view first
// pops Settings, pane and Doc steps back to the list, then pushes.
function writePhoneHistory(
  view: HistoryView,
  url: string,
  replace: boolean,
): void {
  seedPhoneList();
  if (pendingPhoneView || (phoneListEntry() && replace)) return;
  const layers =
    Number(history.state?.settings || 0) +
    paneDepth() +
    (history.state?.artifactView?.depth || 0);
  if (!replace && layers) {
    pendingPhoneView = { view, url };
    history.go(-layers - Number(!phoneListEntry()));
    return;
  }
  const {
    settings: _settings,
    phonePane: _pane,
    artifactView: _artifact,
    ...base
  } = history.state ?? {};
  const next = {
    ...(replace ? history.state : base),
    phoneScreen: "conversation",
    recurseView: view,
  };
  if (phoneListEntry()) history.pushState(next, "", url);
  else history.replaceState(next, "", url);
  syncPhoneScreen();
}

/** Finishes an agent opened over phone layers once Back reaches the list. */
export function resumePendingPhoneView(): void {
  const pending = pendingPhoneView;
  pendingPhoneView = null;
  if (!pending) return;
  if (phoneNavigation()) writePhoneHistory(pending.view, pending.url, false);
  resyncPane();
}

/** Writes `next` as the open agent's entry; "push" adds a Back step for a new view. */
export function writeAgentEntry(next: HistoryView, mode: HistoryMode): void {
  if (mode === "back") return history.back();
  const url = agentLinkUrl(location.href, next.agent, mode === "replace");
  if (phoneNavigation())
    return writePhoneHistory(next, url, mode === "replace");
  const entry = readHistoryView(history.state, location.hash);
  const { phoneScreen: _screen, phonePane: _pane, ...base } = historyState();
  const stamped = { ...base, recurseView: next };
  try {
    // Invariant: A frame's entries would join the parent page's Back stack.
    if (
      !embedded &&
      mode === "push" &&
      (entry.agent !== next.agent || entry.draft !== next.draft)
    ) {
      // Invariant: A new entry is not one of Settings' Back steps.
      const { settings: _settings, ...fresh } = stamped;
      history.pushState(fresh, "", url);
    } else history.replaceState(stamped, "", url);
  } catch {}
}

// Rejected cold links strip; history replay keeps its entry on transient misses.
export function keepEntryAddressing(view: HistoryView): void {
  const base = historyState();
  try {
    history.replaceState(
      { ...base, recurseView: view },
      "",
      agentLinkUrl(location.href, view.agent),
    );
  } catch {}
}

let closeViewer: (() => void) | undefined;
let viewerStep:
  | { url: string; before: string; entry: string; current: boolean }
  | undefined;

function dismissOpenViewer(): void {
  const close = closeViewer;
  closeViewer = undefined;
  close?.();
}

/** Dismiss on navigation everywhere; add a Back step only on top-level phones. */
export function viewerHistoryDismiss(close: () => void): () => void {
  closeViewer = close;
  if (phoneNavigation() && window === window.top) {
    const entry = { ...history.state, phoneViewer: true };
    viewerStep = {
      url: location.href,
      before: JSON.stringify(history.state),
      entry: JSON.stringify(entry),
      current: true,
    };
    history.pushState(entry, "");
  }
  let dismissing = false;
  return () => {
    if (dismissing) return;
    dismissing = true;
    if (viewerStep?.current && history.state?.phoneViewer) history.back();
    else dismissOpenViewer();
  };
}

function consumesViewerTraversal(event: PopStateEvent): boolean {
  dismissOpenViewer();
  const step = viewerStep;
  if (step?.url === location.href) {
    const destination = JSON.stringify(event.state);
    if (step.current && step.before === destination) {
      step.current = false;
      return true;
    }
    if (!step.current && step.entry === destination) {
      // The closed viewer's Forward entry doesn't reopen the document.
      step.current = true;
      history.back();
      return true;
    }
  }
  viewerStep = undefined;
  return false;
}

function paneDepth(): number {
  const pane = history.state?.phonePane;
  return pane &&
    typeof pane === "object" &&
    Number.isSafeInteger(pane.depth) &&
    pane.depth > 0
    ? pane.depth
    : Number(!!pane);
}

/** Linked files add a Back step above the currently open phone pane. */
export function openLinkedPhonePane(
  id: string,
  previous: string | null,
  open: () => boolean,
  describe: (id: string) => FileTabDescriptor | undefined,
): boolean {
  const pane = history.state?.phonePane;
  const nested = phoneNavigation() && previous && pane;
  const depth = paneDepth();
  const prior = {
    ...history.state,
    phonePane: {
      id: previous,
      depth,
      file: previous ? describe(previous) : undefined,
      step: pane?.id === previous ? pane.step : undefined,
    },
  };
  if (!open()) return false;
  if (nested && previous !== id) {
    history.replaceState(prior, "");
    history.pushState(
      { ...prior, phonePane: { id, depth: depth + 1, file: describe(id) } },
      "",
    );
  }
  return true;
}

/** What phone pane `id` shows inside it at this entry, such as a file in Files. */
export function phonePaneStep(id: string): unknown {
  const pane = history.state?.phonePane;
  return phoneNavigation() && pane?.id === id ? pane.step : undefined;
}

/** Opening an item from a list inside phone pane `id` adds a Back step. */
export function pushPhonePaneStep(id: string, step: unknown): void {
  if (!phoneNavigation() || !history.state?.phonePane) return;
  history.pushState(
    {
      ...history.state,
      phonePane: { id, depth: paneDepth() + 1, step },
    },
    "",
  );
}

/** Previous and Next replace the step Back leaves, adding none. */
export function replacePhonePaneStep(id: string, step: unknown): void {
  const pane = history.state?.phonePane;
  if (phonePaneStep(id) === undefined) return;
  history.replaceState({ ...history.state, phonePane: { ...pane, step } }, "");
}

/** Leave phone pane `id` as Back does, returning to the pane it was opened from. */
export function leavePhonePane(id: string): boolean {
  const pane = history.state?.phonePane;
  if (!phoneNavigation() || pane?.id !== id) return false;
  history.back();
  return true;
}

/**
 * A linked phone pane that closes by itself gives up its Back step, and the
 * entries below name the conversation now selected, never a deleted one.
 */
export function dropLinkedPhonePane(id: string): void {
  const pane = history.state?.phonePane;
  if (
    !phoneNavigation() ||
    pane?.id !== id ||
    pane.step !== undefined ||
    paneDepth() < 2
  )
    return;
  dropping = { panes: [], steps: paneDepth() };
  history.back();
}
// Panes below the dropped one, read on the way down and pushed back in order.
let dropping: { panes: unknown[]; steps: number } | null = null;
addEventListener(
  "popstate",
  (event) => {
    if (!dropping) return;
    event.stopImmediatePropagation();
    dropping.steps -= 1;
    if (history.state?.phonePane && dropping.steps > 0) {
      dropping.panes.unshift(history.state.phonePane);
      history.back();
      return;
    }
    const { panes } = dropping;
    dropping = null;
    agentEntryUncovered.emit();
    for (const pane of panes)
      history.pushState(
        { ...history.state, phonePane: pane },
        "",
        location.href,
      );
  },
  true,
);
addEventListener(
  "popstate",
  (event) => {
    if (consumesViewerTraversal(event as PopStateEvent))
      event.stopImmediatePropagation();
  },
  true,
);

/** Reconcile a saved phone pane after reload or a change of desktop layout. */
export function reconcilePhonePane(active?: string | null): void {
  const saved = history.state?.phonePane;
  if (
    !phoneNavigation() ||
    !saved ||
    pendingPhoneView ||
    history.state?.settings
  )
    return;
  if (!$("#panes")!.classList.contains("on"))
    history.go(-paneDepth() - (history.state?.artifactView?.depth || 0));
  else if (active && saved.id && saved.id !== active)
    history.replaceState(
      { ...history.state, phonePane: { id: active, depth: paneDepth() } },
      "",
    );
}

/** Back closes the phone pane first; a refused close restores its entry. */
export function installPhonePaneHistory(
  close: () => boolean,
  restore: (id: string, file?: unknown) => boolean | null,
): void {
  const panes = $("#panes")!;
  let wasOpen = false;
  let paneUrl = "";
  const observe = () => {
    const open =
      phoneNavigation() && !phoneListEntry() && panes.classList.contains("on");
    if (open === wasOpen) return;
    wasOpen = open;
    if (open) paneUrl = location.href;
    const saved = history.state?.phonePane;
    if (open && saved?.file) restore(saved.id, saved.file);
    if (open && !history.state?.phonePane) {
      const entry = historyState();
      // Only the pane entry should replay the Artifact link on traversal.
      if (readArtifactLink(location.hash)) {
        const { artifactView: _artifact, ...conversation } = entry;
        const { agent } = readHistoryView(entry, location.hash);
        history.replaceState(
          conversation,
          "",
          agentLinkUrl(paneUrl, agent, false),
        );
      }
      history.pushState({ ...entry, phonePane: true }, "", paneUrl);
    } else if (
      !open &&
      phoneNavigation() &&
      !pendingPhoneView &&
      history.state?.phonePane &&
      !history.state?.settings
    )
      history.go(-paneDepth() - (history.state?.artifactView?.depth || 0));
  };
  resyncPane = () => {
    wasOpen = false;
    observe();
  };
  new MutationObserver(observe).observe(panes, {
    attributes: true,
    attributeFilter: ["class"],
  });
  addEventListener("popstate", () => {
    const pane = history.state?.phonePane;
    if (pane) paneUrl = location.href;
    if (
      phoneNavigation() &&
      pane &&
      typeof pane === "object" &&
      typeof pane.id === "string"
    ) {
      const restored = restore(pane.id, pane.file);
      if (restored === null) history.back();
      else if (!restored) history.forward();
      return;
    }
    if (wasOpen && !history.state?.phonePane) {
      wasOpen = false;
      if (location.href !== paneUrl && readArtifactLink(location.hash))
        observe();
      else if (!close()) {
        wasOpen = true;
        history.forward();
      }
    }
  });
}

interface SettingsView {
  open: () => boolean;
  /** A category page is shown, not just the list. */
  drilled: () => boolean;
  phone: () => boolean;
  /** Back from a category page to the category list. */
  showList: () => void;
  close: () => void;
}

export const settingsDepth = (): number => Number(history.state?.settings) || 0;
let unwinding = false;
function unwind(): void {
  unwinding = true;
  history.go(-settingsDepth());
}
// The entry last seen, to tell Back from Forward at a skipped entry.
let here = { href: location.href, depth: 0 };
const seen = () => (here = { href: location.href, depth: settingsDepth() });
/** The address Settings opened on; only entries there are its steps. */
let settingsHref = "";
export function pushSettingsEntry(depth: number): void {
  // Invariant: Back steps page -> list -> closed via same-URL entries marked
  // `settings` (1 list, 2 page); closing drops them. Marked entries reached
  // with Settings closed are skipped in the travel direction, so Back and
  // Forward never stall; another agent opened meanwhile is its own step.
  if (unwinding) return;
  settingsHref = location.href;
  for (let next = settingsDepth() + 1; next <= depth; next++)
    history.pushState({ ...history.state, settings: next }, "");
  seen();
}

/** A phone's Settings page goes back to the list through history. */
export function leaveSettingsPage(): boolean {
  if (settingsDepth() !== 2) return false;
  history.back();
  return true;
}

/** Closing Settings drops its entries. */
export function closeSettingsHistory(): void {
  if (settingsDepth() && !unwinding) unwind();
  else seen();
}

export function installSettingsHistory(view: SettingsView): void {
  if (settingsDepth()) unwind();
  here = { href: location.href, depth: 0 };
  window.addEventListener("popstate", () => {
    const from = here;
    seen();
    if (unwinding) {
      unwinding = false;
      if (view.open())
        pushSettingsEntry(view.drilled() && view.phone() ? 2 : 1);
      return;
    }
    if (!view.open()) {
      const depth = settingsDepth();
      if (depth && from.href === location.href && from.depth < depth)
        history.go(1);
      else if (depth) unwind();
      return;
    }
    if (location.href !== settingsHref) return;
    const depth = settingsDepth();
    if (depth === 1 && view.drilled()) view.showList();
    else if (depth === 0) view.close();
  });
}

/** Write only the calling plugin’s view into this entry or a new step. */
export function writePluginEntry(
  name: string,
  view: unknown,
  url: string,
  push = false,
): void {
  const entry = {
    ...history.state,
    [storedKeys(name)?.history ?? `plugin.${name}`]: view,
  };
  if (push) history.pushState(entry, "", url);
  else history.replaceState(entry, "", url);
}

/** Goes back past `steps` links to where the trail started. */
export function leavePluginTrail(steps: number): void {
  history.go(-steps);
}

/** Rewrites the address without changing the entry. */
export function replaceAddress(url: string): void {
  history.replaceState(history.state, "", url);
}
