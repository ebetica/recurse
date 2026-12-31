// Owns pane visibility, selection and desktop/mobile layout.
// Desktop restores the saved window grid independently of pane data. Built-in
// panes can close once unavailable; file tabs keep their own loading and errors.
// Embedded apps never schedule discovery, including reads settling after parking.
import { sharedArtifact } from "./access.js";
import { currentUiOwnerId, DRAFT, embedded, state } from "./state.js";
import { phoneListEntry } from "./phone-nav.js";
import { pluginsStarting } from "./plugins.js";
import {
  dropLinkedPhonePane,
  openLinkedPhonePane,
  reconcilePhonePane,
} from "./browser-history.js";
import { PANE_ICON } from "./icons.js";
import {
  ARTIFACTS_PANE_ID,
  createPublishedPaneAttention,
  createPaneBodies,
  paneList,
  CHAT_PANE,
  createPaneRail,
  createPanePowerbar,
  FileTabs,
  focusWhenReady,
  installPaneChrome,
  paneFullscreenControl,
  recordPaneOpen,
  scrollPane,
  updateFullscreenControl,
  validPaneCacheDef,
  validPaneViewStateDef,
} from "./panes/index.js";
import { visibleFocusable } from "./focus_trap.js";
import { $, inputEl, scrollEl } from "./dom.js";
import { pendingCommentCount } from "./comments.js";
import { selectionCommentOwner } from "./comments/selection-draft/index.js";
import { storedPanesWidth, ensurePanesGrip } from "./resize.js";
import { DesktopDock } from "./dock/desktop.js";
import type { WindowCommand } from "./dock/commands.js";
import { restoreAgentFocus } from "./sidebar/focus.js";
import { backgroundWork } from "./background-work.js";
import { conversationUiState } from "./conversation-ui-state/store.js";
import type { PaneVisibility } from "./conversation-ui-state/schema.js";
import type { PaneContext, PaneDef, PaneNavigation } from "./types.js";

const registry: PaneDef[] = [];
const panes = paneList(registry);
const open = new Set<string>();
let mobileActive: string | null = null;
let fullId: string | null = null;
let coveredFullscreen: { viewer: string; opener: string } | null = null;
const focusOrigins = new Map<string, HTMLElement>();
const mq = matchMedia("(max-width: 700px)");
const isMobile = (): boolean => mq.matches;
const bodies = createPaneBodies({
  buildCtxFor,
  conversationUiState,
  isMobile,
});
const fileTabs = new FileTabs(open, bodies.retains, panes);
function paneDefinitions(): PaneDef[] {
  return [...panes(), ...bodies.held(), ...fileTabs.definitions()];
}
let paneVisitAgentId: string | null = null;
let paneVisitOwnerId: string | null = null;
let paneRenderedAgentId: string | null = null;
let paneConversationRead: "pending" | "requested" | "settled" = "pending";
let paneReadAttempt = 0;
let paneOpenAfterDispatch: (() => void) | null = null;
let paneVisitVisibility: PaneVisibility = { kind: "default" };
// A phone's restored pane covers the conversation; input cancels it.
let readerActedThisVisit = false;
for (const type of ["pointerdown", "keydown", "wheel", "touchstart"])
  document.addEventListener(
    type,
    (event) => {
      if (!event.isTrusted || readerActedThisVisit) return;
      readerActedThisVisit = true;
      if (isMobile() && paneVisitVisibility.kind === "open" && !open.size)
        reconcilePhonePane();
    },
    { capture: true, passive: true },
  );

const panesEl = $("#panes")!,
  railEl = $("#pane-rail")!,
  topbarEl = $("#topbar")!;
const fabEl = $("#pane-fab")!,
  menuEl = $("#pane-menu")!,
  backdropEl = $("#pane-backdrop")!;
// Optional across bundle generations; absence cannot abort core rendering.
const announcerEl = $("#pane-announcer");

installPaneChrome(panesEl);
panesEl.addEventListener("comments-submitting", (event) => {
  const pane = paneForTarget(event.target);
  const id = pane?.dataset.pane;
  // Invariant: Submitting Artifact comments never changes pane visibility or
  // the saved window layout, including while delivery is still pending.
  if (id === ARTIFACTS_PANE_ID) return;
  // Invariant: Other persisted comments retain their existing close behaviour
  // without discarding another pane's staged draft.
  if (!id || !closePane(id, true) || !fileTabs.has(id)) return;
  if (isMobile() && paneVisitVisibility.kind === "open")
    noteUserPaneAction(paneVisitVisibility.id, false);
  else desktopDock.showChat();
});

const desktopDock = new DesktopDock(panesEl, {
  stageHidden: bodies.stageHidden,
  refresh: () => {
    layout();
    syncPanes();
  },
  known: (id, parameters) =>
    (parameters === undefined && panes().some((pane) => pane.id === id)) ||
    fileTabs.restore(id, parameters),
  hasTabs: (id) => panes().some((pane) => pane.id === id && pane.tabSource),
  hasSource: (source) => !!fileTabs.source(source),
  starting: pluginsStarting,
  prepare: (ids) => fileTabs.prepare(ids),
  restore: (ids, keepOpen) => {
    const extra = [...open].filter((id) => !ids.includes(id));
    if (!keepOpen && extra.length && selectionCommentOwner()) return null;
    const kept = extra.filter((id) => keepOpen || !closePane(id));
    const skipped: string[] = [];
    for (const id of ids) {
      if (fileTabs.has(id) && !fileTabs.canOpen(id)) {
        skipped.push(id);
        continue;
      }
      open.add(id);
      desktopDock.opening(id, true);
    }
    layout();
    return { kept, skipped };
  },
  closed: (id, restoreFocus = true) => closePane(id, true, restoreFocus),
  element: (id) => bodies.get(id)?.closest<HTMLElement>(".pane-col") ?? null,
  action: (id) => {
    const body = bodies.get(id);
    return body && !body.closest(".pane-col.fullscreen")
      ? paneFullscreenControl(body)
      : null;
  },
  focus: (id) => focusPaneContent(id),
  fullscreen: toggleFull,
  leaveFullscreen: () => {
    if (fullId) {
      fullId = null;
      syncFull();
    }
  },
  error: () => {
    const notice = $("#window-load-error");
    notice?.removeAttribute("hidden");
    if (announcerEl)
      announcerEl.textContent =
        notice?.querySelector('[role="status"]')?.textContent ||
        "Windows could not load.";
    window.dispatchEvent(new Event("recurse:check-for-update"));
  },
});

// A conversation switch restores only that conversation's explicit visibility
// choice. A first visit starts from the product default instead of inheriting a
// pane from the previous conversation. Artifacts require an explicit choice.
export function beginPaneVisit(
  agentId: string,
  ownerId = currentUiOwnerId(),
): void {
  published.beginVisit(agentId);
  if (agentId === state.selectedId)
    for (const def of paneDefinitions()) def.visit?.(agentId);
  published.clear();
  if (paneVisitAgentId === agentId && paneVisitOwnerId === ownerId) {
    if (!desktopDock.chatOpen()) desktopDock.showChat();
    return;
  }

  const held = !!paneForTarget(document.activeElement);
  const outgoingOwnerId = paneVisitOwnerId;
  desktopDock.beginVisit(ownerId);
  for (const id of Array.from(open)) detachPane(id);
  if (outgoingOwnerId) conversationUiState.flush(outgoingOwnerId);
  if (held) restoreAgentFocus();

  paneVisitAgentId = agentId;
  paneVisitOwnerId = ownerId;
  readerActedThisVisit = false;
  paneRenderedAgentId = null;
  paneConversationRead = "pending";
  paneReadAttempt++;
  paneOpenAfterDispatch = null;
  paneVisitVisibility = conversationUiState.pane(ownerId);
  if (paneVisitVisibility.kind !== "default") published.noteChoice(agentId);
}

/** Paint the saved grid until the tree confirms the selection or reports failure. */
export function previewDesktopPanes(id: string | null): void {
  if (embedded || isMobile() || state.selectedId) return;
  if (id && desktopDock.hasSavedLayout(id)) beginPaneVisit(id, id);
  else if (paneVisitAgentId) beginPaneVisit("");
  layout();
  desktopDock.restoreLayout();
}

function desktopPaneContentReady(agentId: string): boolean {
  return (
    embedded ||
    !agentId ||
    agentId === DRAFT ||
    paneConversationRead === "settled" ||
    (paneConversationRead === "requested" && paneRenderedAgentId === agentId)
  );
}

// Open/remembered-visible panes read immediately; closed probes queue behind
// focus. Probes record real errors without auto-opening; cancellation stays
// silent. Record invalidation before queueing, because capped queues can drop
// probes.
export function fetchPaneData(
  paneId: string,
  agentId: string,
  run: (signal?: AbortSignal) => Promise<unknown> | void,
): void {
  if (embedded) return;
  // Invariant: Priority promotion checks owner and agent together. Unlike
  // restoration, it may read unavailable panes; a wrong priority only warms
  // cache and cannot restore the wrong owner's selection.
  const restoring =
    paneVisitVisibility.kind === "open" &&
    paneVisitVisibility.id === paneId &&
    paneVisitAgentId === agentId &&
    paneVisitOwnerId === currentUiOwnerId();
  if (
    (open.has(paneId) &&
      paneVisitAgentId === agentId &&
      (isMobile() || desktopPaneContentReady(agentId))) ||
    (restoring && paneRenderedAgentId === agentId)
  ) {
    void run();
    return;
  }
  backgroundWork.enqueue(`pane:${paneId}:${agentId}`, (signal) =>
    Promise.resolve(run(signal)),
  );
}

function noteUserPaneAction(
  id: string,
  opening: boolean,
  preserveLastId = false,
): void {
  const ownerId = paneVisitOwnerId || currentUiOwnerId();
  desktopDock.userAction();
  if (!fileTabs.has(id)) {
    const prior = conversationUiState.pane(ownerId);
    const priorLast = prior.kind === "default" ? undefined : prior.lastId;
    paneVisitVisibility = opening
      ? {
          kind: "open",
          id,
          lastId: preserveLastId && priorLast ? priorLast : id,
        }
      : { kind: "closed", lastId: priorLast || id };
    conversationUiState.setPane(ownerId, paneVisitVisibility);
  }
  published.noteChoice(state.selectedId, opening ? id : undefined);
  published.clear();
}

export function registerPane(def: PaneDef): void {
  if (!def || !def.id || registry.some((p) => p.id === def.id)) return;
  if (paneVisitAgentId !== null) def.visit?.(paneVisitAgentId);
  // Invariant: Invalid or colliding plugin state must not block the pane itself
  // or let one pane read/write another pane's bounded namespace.
  const viewState = def.viewState;
  if (
    viewState &&
    (!validPaneViewStateDef(viewState) ||
      registry.some((p) => p.viewState?.key === viewState.key) ||
      registry.some(
        (p) =>
          p.viewState?.storageSlot === viewState.storageSlot &&
          (p.viewState.retention || "session") ===
            (viewState.retention || "session"),
      ))
  )
    def = { ...def, viewState: undefined };
  if (def.cache && !validPaneCacheDef(def.cache))
    def = { ...def, cache: undefined };
  registry.push(def);
  panesChanged();
}

export function panesChanged(): void {
  rail.invalidate();
  desktopDock.panesChanged();
  syncPanes();
}

export function openFileTab(
  source: string,
  key: string,
  initial: unknown,
  options: OpenPaneOptions = {},
): boolean {
  const id = fileTabs.create(source, key, initial, currentUiOwnerId());
  return (
    !!id &&
    openLinkedPhonePane(
      id,
      mobileActive,
      () => openPane(id, options),
      (key) => fileTabs.descriptor(key),
    )
  );
}

/** Activate the destination tab if open, otherwise replace this tab in place. */
export function replaceFileTab(
  body: HTMLElement,
  key: string,
  initial: unknown,
): HTMLElement | null {
  const id = body.dataset.pane;
  const column = body.closest<HTMLElement>(".pane-col");
  if (!id || !column || bodies.get(id) !== body) return null;
  const focused = column.contains(document.activeElement);
  const next = fileTabs.replace(id, key, initial, () => bodies.unmount(id));
  if (!next) return null;
  if (next.pane.id !== id)
    return openPane(next.pane.id) ? (bodies.get(next.pane.id) ?? null) : null;
  column.replaceChildren();
  const replacement = ensureColumn(id, buildCtx(), column);
  noteUserPaneAction(id, true);
  desktopDock.panelChanged(id, next.pane.title || id, next.descriptor);
  layout();
  if (focused) focusPaneContent(id);
  return replacement ?? null;
}

function buildCtxFor(id: string): PaneContext {
  // Invariant: Selection changes before a cold conversation fetch completes.
  // Never hand an old agent's conversation to panels already being retargeted
  // to the new id; the next cache/fetch repaint supplies the matching record.
  const conv = state.currentConv?.id === id ? state.currentConv : null;
  return {
    agentId: id,
    node: state.nodes[id] || null,
    conv,
    nodes: state.nodes,
  };
}

function buildCtx(): PaneContext {
  return buildCtxFor(state.selectedId);
}

function availableFor(ctx: PaneContext, discovering?: Set<string>): PaneDef[] {
  const list: PaneDef[] = [];
  const ordered: PaneDef[] = [];
  for (const pane of paneDefinitions()) {
    const order = pane.order;
    if (order && order > 0 && Number.isSafeInteger(order)) ordered.push(pane);
    else list.push(pane);
  }
  let next = 0;
  for (const pane of ordered.sort((a, b) => a.order! - b.order!)) {
    const index = Math.max(next, pane.order! - 1);
    list.splice(index, 0, pane);
    next = index + 1;
  }
  return list.filter((p) => {
    if (fileTabs.has(p.id) && !open.has(p.id)) return false;
    try {
      const available = p.available ? p.available(ctx) : true;
      if (available === undefined) discovering?.add(p.id);
      return !!available;
    } catch {
      return false;
    }
  });
}

interface OpenPaneOptions {
  fullscreen?: boolean;
  focusHeading?: boolean;
  userInitiated?: boolean;
  // Temporary p fallback preserves the remembered pane until explicit choice.
  preserveLastId?: boolean;
  // Keyboard opens focus the body; mobile modal opens focus the heading.
  focusTarget?: "heading" | "body";
  focusEntry?: boolean; // Desktop: new opens focus [data-pane-entry].
  // Keep the replaced phone pane mounted for Back.
  cacheForBack?: boolean;
}

function usableFocusOrigin(
  element: HTMLElement | null | undefined,
): element is HTMLElement {
  if (
    !element?.isConnected ||
    element === document.body ||
    element === document.documentElement
  )
    return false;
  const style = getComputedStyle(element);
  if (style.display === "none" || style.visibility === "hidden") return false;
  const rect = element.getBoundingClientRect();
  return (
    rect.width > 0 &&
    rect.height > 0 &&
    rect.bottom > 0 &&
    rect.right > 0 &&
    rect.top < window.innerHeight &&
    rect.left < window.innerWidth
  );
}

export function openPane(id: string, options: OpenPaneOptions = {}): boolean {
  if (sharedArtifact) {
    if (id !== ARTIFACTS_PANE_ID) return false;
    open.add(id);
    fullId = id;
    ensureColumn(id, buildCtx());
    layout();
    return true;
  }
  if (!state.selectedId && paneVisitAgentId) return false;
  if (id === "chat") {
    if (isMobile())
      for (const paneId of Array.from(open)) closePane(paneId, true);
    desktopDock.showChat(true);
    scrollEl.tabIndex = -1;
    desktopDock.focusControl("chat", scrollEl);
    if (!isMobile()) recordPaneOpen(id);
    return true;
  }
  if (
    !paneDefinitions().some((p) => p.id === id) ||
    (fileTabs.has(id) && !fileTabs.canOpen(id))
  )
    return false;
  const focusHeading = options.focusHeading !== false;
  const userInitiated = options.userInitiated !== false;
  if (isMobile() && open.has(id)) {
    mobileActive = id;
    layout();
    if (focusHeading && focusedPaneId() !== id) focusPaneContent(id);
    return true;
  }
  // Phones replace the open pane, so it may refuse as it would a close.
  if (isMobile())
    for (const openId of open)
      if (
        openId !== id &&
        !bodies.canClose(openId, () => openPane(id, options))
      )
        return false;
  for (const openId of open) if (openId !== id) bodies.capture(openId);
  const active = document.activeElement;
  if (isMobile()) focusOrigins.clear();
  // Invariant: A keyboard menu choice is hidden immediately before openPane
  // runs. Restore to the persistent Panels button rather than that
  // now-invisible menu item.
  const origin =
    active instanceof HTMLElement
      ? menuEl.contains(active)
        ? fabEl
        : active
      : null;
  if (usableFocusOrigin(origin)) focusOrigins.set(id, origin);
  // Invariant: Phones replace their one overlay; desktop opens a tab without
  // discarding other windows. Automatic opens never take DOM focus.
  desktopDock.opening(id, !focusHeading);
  if (isMobile()) {
    open.clear();
    for (const paneId of Array.from(bodies.keys()))
      bodies.unmount(paneId, options.cacheForBack && paneId !== id);
    panesEl.innerHTML = "";
    mobileActive = id;
  }
  const entry = options.focusEntry && !isMobile() && !open.has(id);
  open.add(id);
  if (userInitiated) {
    noteUserPaneAction(id, true, options.preserveLastId);
    if (!isMobile() && !fileTabs.has(id)) recordPaneOpen(id);
  }
  layout(userInitiated ? id : undefined);
  syncPanes();
  if (options.fullscreen && !isMobile()) {
    if (fullId && fullId !== id)
      coveredFullscreen = { viewer: id, opener: fullId };
    setPaneFullscreen(id, true);
  }
  if (focusHeading) {
    desktopDock.show(id);
    focusPaneContent(id, options.focusTarget !== "body", entry);
  }
  return true;
}
function closePane(
  id: string,
  userInitiated = false,
  restoreFocus = userInitiated,
): boolean {
  if (!open.has(id)) return false;
  if (
    !bodies.canClose(
      id,
      userInitiated ? () => closePane(id, true, restoreFocus) : syncPanes,
    )
  )
    return false;
  return detachPane(id, userInitiated, restoreFocus);
}

function detachPane(
  id: string,
  userInitiated = false,
  restoreFocus = false,
): boolean {
  bodies.capture(id);
  if (userInitiated) noteUserPaneAction(id, false);
  else dropLinkedPhonePane(id);
  const origin = focusOrigins.get(id);
  open.delete(id);
  bodies.unmount(id);
  fileTabs.closed(id);
  desktopDock.remove(id);
  focusOrigins.delete(id);
  if (mobileActive === id) mobileActive = null;
  const opener =
    coveredFullscreen?.viewer === id ? coveredFullscreen.opener : null;
  if (fullId === id) fullId = opener;
  layout();
  if (paneVisitAgentId === state.selectedId)
    renderRail(availableFor(buildCtx()));
  if (opener && fullId === opener) {
    if (opener === "chat") {
      scrollEl.tabIndex = -1;
      desktopDock.focusControl(opener, scrollEl);
    } else focusPaneContent(opener);
  } else if (restoreFocus) {
    // The opener's own tab comes back to the front, as Back would show it.
    const owner = origin?.closest<HTMLElement>(".pane-col")?.dataset.pane;
    if (!isMobile() && owner && open.has(owner)) desktopDock.show(owner);
    const prior = document.activeElement;
    // Closing the last tab beside Chat leaves Chat in the dock's hidden
    // parking until Dockview's next layout re-adopts it; wait up to 3 frames
    // so focus returns to the opener inside Chat, not the rail.
    const restore = (frames: number): void => {
      const now = document.activeElement;
      // Focus inside the closed pane falls to body when the pane hides.
      if (now !== prior && now !== document.body) return;
      if (frames && origin?.closest(".dock-parking")) {
        requestAnimationFrame(() => restore(frames - 1));
        return;
      }
      if (origin && usableFocusOrigin(origin.closest<HTMLElement>(".pane-col")))
        origin.scrollIntoView({ block: "nearest", inline: "nearest" });
      const fallback = isMobile()
        ? fabEl
        : railEl.querySelector<HTMLElement>(
            `.rail-btn[data-pane="${CSS.escape(id)}"]`,
          );
      // Invariant: The opener can remain connected while a breakpoint moves it
      // offscreen; body is likewise connected but is not a meaningful restored
      // target.
      const target = usableFocusOrigin(origin) ? origin : fallback;
      target?.focus();
    };
    requestAnimationFrame(() => restore(3));
  }
  return true;
}
/** Close pane `id` as the user, leaving focus to the caller. */
export function closeOpenPane(id: string): boolean {
  return closePane(id, true, false);
}

/** Restore phone files; distinguish missing panes from guard refusals. */
export function restorePhonePane(id: string, file?: unknown): boolean | null {
  if (file && !fileTabs.has(id) && !fileTabs.restore(id, { file })) return null;
  if (!paneDefinitions().some((pane) => pane.id === id)) return null;
  return openPane(id, { cacheForBack: true });
}

/** Whether pane `id` is offered for the open agent. */
export function paneAvailable(id: string): boolean {
  return availableFor(buildCtx()).some((p) => p.id === id);
}

function togglePane(id: string): void {
  if (isMobile() && open.has(id)) closePane(id, true, true);
  else openPane(id, { userInitiated: true, focusEntry: true });
}

// ---- temporary fullscreen -------------------------------------------------
// A panel can expand to cover the whole viewport; toggling fullscreen or
// closing the panel drops back to the normal column layout.
function toggleFull(id: string): void {
  fullId = fullId === id ? null : id;
  syncFull();
}
export const hasCoveredFullscreenPane = () => !!coveredFullscreen;

function syncFull(): void {
  const mobile = isMobile();
  if (
    coveredFullscreen &&
    (mobile ||
      fullId !== coveredFullscreen.viewer ||
      !paneOpen(coveredFullscreen.opener))
  )
    coveredFullscreen = null;
  const chat = document.getElementById("main");
  chat?.classList.toggle("fullscreen", fullId === "chat");
  rail.placeNew(mobile, fullId === "chat");
  for (const col of panesEl.querySelectorAll<HTMLElement>(".pane-col")) {
    const on = col.dataset.pane === fullId;
    const modal = mobile && (on || col.dataset.pane === mobileActive);
    col.classList.toggle("fullscreen", on);
    col.setAttribute("role", modal ? "dialog" : "region");
    if (modal) col.setAttribute("aria-modal", "true");
    else col.removeAttribute("aria-modal");
    const body = bodies.get(col.dataset.pane || "");
    const fs = body ? paneFullscreenControl(body) : null;
    if (fs) updateFullscreenControl(fs, on);
  }
  desktopDock.refreshActions();
  bodies.stageHidden();
}

addEventListener("keydown", (event: KeyboardEvent) => {
  if (phoneListEntry()) return;
  if (paneMenu.isOpen()) {
    paneMenu.handleKey(event);
    return;
  }
  const activeId = fullId || (isMobile() ? mobileActive : null);
  const modal =
    activeId === "chat"
      ? document.getElementById("main")
      : activeId
        ? panesEl.querySelector<HTMLElement>(
            `.pane-col[data-pane="${CSS.escape(activeId)}"]`,
          )
        : null;
  if (event.key === "Tab" && modal) {
    const items = visibleFocusable(modal);
    if (!items.length) {
      event.preventDefault();
      modal.querySelector<HTMLElement>(".pane-title")?.focus();
      return;
    }
    const first = items[0],
      last = items[items.length - 1];
    const index = items.indexOf(document.activeElement as HTMLElement);
    // Invariant: Heading focus is scheduled after a programmatic mobile open.
    // Pull an earlier Tab (or focus restored unexpectedly outside) into the
    // visible fullscreen pane before it can reach covered chrome, then keep
    // focus within that pane.
    if (!modal.contains(document.activeElement)) {
      event.preventDefault();
      (event.shiftKey ? last : first).focus();
    } else if (event.shiftKey && index <= 0) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && index === items.length - 1) {
      event.preventDefault();
      first.focus();
    }
  }
});

export function closePaneKeyboardLayer(): boolean {
  if (fullId) {
    const id = fullId;
    fullId = null;
    syncFull();
    const body = bodies.get(id);
    if (body) paneFullscreenControl(body).focus();
    return true;
  }
  if (paneMenu.isOpen()) {
    paneMenu.close();
    fabEl.focus();
    return true;
  }
  const id = (isMobile() ? mobileActive : focusedPaneId()) || null;
  if (!id || !open.has(id)) return false;
  const before = open.has(id);
  closePane(id, true);
  return before && !open.has(id);
}
// Only phone overlays and menus are modal. Desktop fullscreen is a layout;
// Pane mode/native editor keys depend on focus, not the layout's size.
export function paneKeyboardLayerOpen(): boolean {
  return paneMenu.isOpen() || (isMobile() && open.size > 0);
}

export const hasFullscreenPane = () => !!fullId;

/** Resolve the pane owning content or a native window control. */
export function paneForTarget(target: EventTarget | null): HTMLElement | null {
  if (!(target instanceof Element)) return null;
  const column = target.closest<HTMLElement>(".pane-col");
  if (column) return column;
  const id =
    target.closest<HTMLElement>("[data-dock-panel]")?.dataset.dockPanel;
  return id
    ? (bodies.get(id)?.closest<HTMLElement>(".pane-col") ?? null)
    : null;
}

function focusedPaneId(): string | undefined {
  return paneForTarget(document.activeElement)?.dataset.pane;
}

function activePaneId(fallback = false): string | null {
  if (fullId && open.has(fullId)) return fullId;
  const focused = focusedPaneId();
  if (focused && open.has(focused)) return focused;
  if (mobileActive && open.has(mobileActive)) return mobileActive;
  return fallback ? [...open][0] || null : null;
}

// Chat is always offered outside embedded views, including a new draft.
export function paneActionable(): boolean {
  return !embedded || open.size > 0 || availableFor(buildCtx()).length > 0;
}

const paneOpen = (id: string): boolean =>
  id !== "chat"
    ? open.has(id)
    : isMobile()
      ? !mobileActive
      : desktopDock.chatOpen();

/** Offered panes in rail order; the finder also offers Chat, last. */
export function offeredPanes({ includeChat = false } = {}) {
  const panes = availableFor(buildCtx()).filter((p) => !fileTabs.has(p.id));
  return (includeChat ? [...panes, CHAT_PANE] : panes).map((pane) => ({
    id: pane.id,
    title: pane.title || pane.id,
    icon: pane.icon || PANE_ICON,
    open: paneOpen(pane.id),
    finder: pane.finder,
  }));
}

/** Open the pane at a one-based rail position; desktop Chat is first. */
export function openPaneByIndex(index: number): boolean {
  const panes = offeredPanes();
  const pane = (isMobile() ? panes : [CHAT_PANE, ...panes])[index - 1];
  return !!pane && openPane(pane.id, { focusTarget: "body" });
}

/** Handle focused-pane items, falling back to content scrolling. */
export function navigateFocusedPane(command: PaneNavigation): void {
  const id = activePaneId();
  const body = id ? bodies.get(id) : null;
  if (
    !body ||
    paneDefinitions()
      .find((pane) => pane.id === id)
      ?.navigate?.(body, command)
  )
    return;
  scrollPane(body, command);
}

/** Scroll or move the item cursor to an edge of the focused pane. */
export function scrollFocusedPane(edge: "top" | "bottom"): void {
  navigateFocusedPane(edge);
}

function focusPaneContent(id: string, heading = false, entry = false): boolean {
  const column = panesEl.querySelector<HTMLElement>(
    `.pane-col[data-pane="${CSS.escape(id)}"]`,
  );
  const body = column?.querySelector<HTMLElement>(".pane-body");
  const input = entry && body?.querySelector<HTMLElement>("[data-pane-entry]");
  const title = column?.querySelector<HTMLElement>(".pane-title");
  const target = input || (heading || body?.inert ? title : body);
  if (!target) {
    if (isMobile() || !open.has(id)) return false;
    desktopDock.focusControl(id, () => bodies.get(id) ?? null);
    return true;
  }
  if (body?.inert && !heading) focusWhenReady(body, body, false);
  desktopDock.focusControl(id, target);
  return true;
}

/** Reveal a pane and focus its native control once its window is visible. */
export function focusPaneControl(id: string, target: HTMLElement): void {
  desktopDock.focusControl(id, target);
}

export function closeFocusedPaneFromKeyboard(
  preferredId?: string,
  restoreVisibleOrigin = false,
): boolean {
  const id = preferredId || activePaneId(true);
  if (!id) return false;
  if (restoreVisibleOrigin) return closePane(id, true);
  return desktopDock.closeTab(id, (fallback) => {
    const closed = closePane(id, true, false);
    if (closed && fallback) restoreAgentFocus();
    return closed;
  });
}

// Tracks pane focus rings through focusin, clearing them on tree/composer
// focus.
function syncPaneFocusIndicator(): void {
  const focused = focusedPaneId();
  const focusedId = focused && open.has(focused) ? focused : null;
  for (const col of panesEl.querySelectorAll<HTMLElement>(".pane-col"))
    col.classList.toggle("kb-focused", col.dataset.pane === focusedId);
}
document.addEventListener("focusin", syncPaneFocusIndicator);

/** Run desktop window commands without loading the dock on phones. */
export function runWindowCommand(command: WindowCommand): boolean {
  return desktopDock.command(command);
}

/** Expand or restore one open pane (the Artifact-only view uses this). */
export function setPaneFullscreen(id: string, on = fullId !== id): void {
  if ((fullId === id) === on || (on && !open.has(id))) return;
  fullId = on ? id : null;
  syncFull();
}

export function toggleFocusedPaneFullscreen(): boolean {
  if (!state.selectedId && paneVisitAgentId) return false;
  const id = activePaneId(true);
  if (!id) return false;
  toggleFull(id);
  return true;
}

// ---- column layout --------------------------------------------------------
function ensureColumn(
  id: string,
  ctx: PaneContext,
  column?: HTMLElement,
): HTMLElement | undefined {
  const existing = bodies.get(id);
  if (existing) return existing;
  const p = paneDefinitions().find((x) => x.id === id);
  if (!p) return undefined;
  const ownerId = paneVisitOwnerId || currentUiOwnerId();
  const col = column ?? document.createElement("div");
  if (!column) {
    col.className = fileTabs.has(id) ? "pane-col file-tab" : "pane-col";
    col.dataset.pane = id;
    col.dataset.theme = "pane";
  }
  if (column) desktopDock.panelChanged(id, p.title || id);
  const head = createPanePowerbar(
    id,
    p.title || id,
    () => toggleFull(id),
    () => closePane(id, true, true),
  );
  col.setAttribute("aria-labelledby", `pane-title-${id}`);
  return bodies.mount(p, ctx, ownerId, col, head, column ? undefined : panesEl);
}

function layout(explicitPane?: string): void {
  if (sharedArtifact) {
    panesEl.classList.add("on");
    panesEl.classList.toggle("overlay", isMobile());
    panesEl.querySelector(".pane-col")?.classList.add("mobile-active");
    syncFull();
    return;
  }
  const ctx = buildCtx();
  if (isMobile() || embedded) {
    if (fullId === "chat") {
      fullId = null;
      syncFull();
    }
    desktopDock.sync(false, []);
  }
  ensurePanesGrip();
  if (fullId && fullId !== "chat" && !open.has(fullId)) fullId = null;
  for (const col of panesEl.querySelectorAll<HTMLElement>(".pane-col")) {
    const pid = col.dataset.pane;
    if (!pid || !open.has(pid)) {
      if (pid) bodies.unmount(pid);
      col.remove();
    }
  }
  const mobile = isMobile();
  const visitMatches = paneVisitAgentId === ctx.agentId;
  if (visitMatches) {
    if (mobile || desktopPaneContentReady(ctx.agentId)) {
      for (const p of paneDefinitions())
        if (open.has(p.id)) ensureColumn(p.id, ctx);
    } else if (explicitPane && paneConversationRead !== "pending") {
      // Explicit links initialize their target immediately after the focused
      // read dispatches, without unlocking the other saved panes.
      ensureColumn(explicitPane, ctx);
    }
  }

  const docked =
    !mobile &&
    !embedded &&
    desktopDock.sync(
      true,
      paneDefinitions()
        .filter((pane) => open.has(pane.id))
        .map((pane) => ({
          id: pane.id,
          title: pane.title || pane.id,
          icon: pane.icon || PANE_ICON,
          file: fileTabs.descriptor(pane.id),
        })),
      !ctx.agentId && !visitMatches,
    );
  panesEl.classList.toggle("on", docked || open.size > 0);
  const w = mobile || docked ? null : storedPanesWidth();
  if (w != null) {
    panesEl.style.flex = "none";
    panesEl.style.width = w + "px";
  } else {
    panesEl.style.flex = mobile ? "" : docked ? "1" : String(open.size);
    panesEl.style.width = "";
  }

  if (mobile) {
    if (mobileActive && !open.has(mobileActive)) mobileActive = null;
    if (!mobileActive && open.size) mobileActive = [...open][0];
    for (const col of panesEl.querySelectorAll<HTMLElement>(".pane-col"))
      col.classList.toggle("mobile-active", col.dataset.pane === mobileActive);
    const overlay = open.size > 0 && !!mobileActive;
    panesEl.classList.toggle("overlay", overlay);
    backdropEl.classList.toggle("on", overlay || paneMenu.isOpen());
  } else {
    panesEl.classList.remove("overlay");
    backdropEl.classList.remove("on");
    for (const col of panesEl.querySelectorAll<HTMLElement>(".pane-col"))
      col.classList.remove("mobile-active");
  }
  topbarEl.classList.toggle(
    "pane-overlay",
    panesEl.classList.contains("overlay"),
  );
  syncFull();
  bodies.restoreScroll(mobile);
}

const published = createPublishedPaneAttention({
  state,
  inputEl,
  pendingCommentCount,
  isMobile,
  announcerEl,
  invalidate: () => rail.invalidate(),
});

const rail = createPaneRail({
  rail: railEl,
  open,
  paneOpen,
  paneAttention: published.paneAttention,
  togglePane,
  phoneListEntry,
  pick: (id) => openPane(id, { focusEntry: true }),
  fab: fabEl,
  menu: menuEl,
  backdrop: backdropEl,
  overlayOpen: () => isMobile() && !!mobileActive && open.size > 0,
  onBackdrop: () => {
    if (isMobile() && mobileActive) closePane(mobileActive, true, true);
  },
});

const paneMenu = rail.menu;
function renderRail(avail: PaneDef[], ctx = buildCtx()): void {
  rail.render(
    avail.filter((pane) => !fileTabs.has(pane.id)),
    ctx,
    isMobile(),
    fullId === "chat",
  );
}

mq.addEventListener("change", () => {
  if (sharedArtifact) return layout();
  paneMenu.close();
  rail.invalidate();
  if (isMobile()) {
    desktopDock.sync(false, []);
    if (paneVisitAgentId !== state.selectedId) beginPaneVisit(state.selectedId);
    const commentPane =
      selectionCommentOwner()?.closest<HTMLElement>(".pane-col")?.dataset.pane;
    mobileActive =
      commentPane && open.has(commentPane) ? commentPane : activePaneId(true);
    for (const id of Array.from(open)) if (id !== mobileActive) closePane(id);
  }
  layout();
  syncPanes();
  reconcilePhonePane(mobileActive);
  const editingComment =
    document.activeElement instanceof Element &&
    !!document.activeElement.closest(".report-comment-popover");
  if (
    isMobile() &&
    mobileActive &&
    !panesEl.contains(document.activeElement) &&
    !editingComment
  ) {
    const id = mobileActive;
    requestAnimationFrame(() =>
      panesEl
        .querySelector<HTMLElement>(
          `.pane-col[data-pane="${CSS.escape(id)}"] .pane-title`,
        )
        ?.focus({ preventScroll: true }),
    );
  }
});
addEventListener("panes-relayout", () => layout());

// ---- the per-poll sync (called from the conversation refresh) -------------
let syncFailureAnnounced = false;

// Login recovery can restore the link before the poll dispatches its read.
export function deferPaneOpenUntilRead(open: () => void): boolean {
  const defer =
    !sharedArtifact &&
    !isMobile() &&
    !embedded &&
    paneConversationRead === "pending";
  paneOpenAfterDispatch = defer ? open : null;
  return defer;
}

/** Window contents follow the focused read; the saved grid can paint earlier. */
export function notePaneConversationRequested(
  agentId: string,
): ((failed: boolean) => void) | undefined {
  if (paneVisitAgentId !== agentId || paneConversationRead === "settled")
    return;
  paneConversationRead = "requested";
  const attempt = ++paneReadAttempt;
  const afterDispatch = paneOpenAfterDispatch;
  if (afterDispatch)
    queueMicrotask(() => {
      if (paneOpenAfterDispatch !== afterDispatch) return;
      paneOpenAfterDispatch = null;
      afterDispatch();
    });
  return (failed) => {
    if (paneReadAttempt !== attempt) return;
    paneConversationRead = "settled";
    if (failed && !isMobile()) syncPanes();
  };
}

export function notePaneConversationRendered(agentId: string): void {
  if (paneVisitAgentId === agentId) paneRenderedAgentId = agentId;
}

function restorePanePreference(availableIds: ReadonlySet<string>): boolean {
  if (
    paneVisitAgentId !== state.selectedId ||
    paneRenderedAgentId !== state.selectedId ||
    paneVisitOwnerId !== currentUiOwnerId() ||
    paneVisitVisibility.kind !== "open" ||
    open.size > 0 ||
    !availableIds.has(paneVisitVisibility.id) ||
    (isMobile() && readerActedThisVisit)
  )
    return false;
  return openPane(paneVisitVisibility.id, {
    // Invariant: A restored desktop column must not steal conversation/tree
    // focus. On a phone it covers the conversation as a modal, so focus enters
    // its heading.
    focusHeading: isMobile(),
    userInitiated: false,
  });
}

function syncPanesNow(): void {
  const ctx = buildCtx();
  const mobile = isMobile();
  bodies.discardStopped((id, column) => {
    const body = ensureColumn(id, ctx, column);
    if (body) syncFull();
    return body;
  });
  let ownLayout = !mobile && desktopDock.restoreLayout();
  if (paneVisitAgentId !== ctx.agentId) return;
  desktopDock.finishPreview();
  if (!mobile && !desktopPaneContentReady(ctx.agentId)) return;
  const rendered =
    paneRenderedAgentId === ctx.agentId &&
    paneVisitOwnerId === currentUiOwnerId();
  if ([...open].some((id) => !bodies.get(id))) layout();
  const discovering = new Set<string>();
  const avail = availableFor(ctx, discovering);
  const availIds = new Set(avail.map((p) => p.id));
  for (const id of Array.from(open))
    if (
      !availIds.has(id) &&
      (mobile || (!fileTabs.has(id) && rendered && !discovering.has(id)))
    ) {
      // Invariant: If the pane being auto-closed currently holds keyboard
      // focus, hand focus back to the canonical tree/menu target so a Pane-mode
      // user is never dropped onto <body>.
      const held = paneForTarget(document.activeElement)?.dataset.pane === id;
      if (closePane(id) && held) restoreAgentFocus();
    }

  // Invariant: Explicit state wins over per-visit defaults and asynchronous
  // Artifact discovery. openPane() re-enters sync with the pane present, so
  // return after a successful restore rather than refreshing the same body
  // twice.
  if (!ownLayout && !mobile && rendered)
    ownLayout = desktopDock.restoreLayout(availIds);
  if (!ownLayout && restorePanePreference(availIds)) return;

  const autoOpen = published.observe(ctx, panes(), open, availIds);
  if (autoOpen) {
    openPane(autoOpen, { focusHeading: false, userInitiated: false });
    return;
  }

  renderRail(avail);
  for (const id of open) {
    const p = paneDefinitions().find((x) => x.id === id);
    const body = bodies.get(id);
    if (p && body && p.refresh) {
      try {
        p.refresh(body, ctx);
      } catch {}
    }
  }
}

// Optional pane failures cannot block successful tree/thread rendering. Keep
// failures local, announce once, retry on ordinary sync, and allow generation
// recovery to replace stale shells.
export function syncPanes(): void {
  if (embedded) return;
  try {
    syncPanesNow();
    if (syncFailureAnnounced) {
      syncFailureAnnounced = false;
      if (announcerEl) announcerEl.textContent = "Panels available again.";
    }
  } catch {
    if (syncFailureAnnounced) return;
    syncFailureAnnounced = true;
    console.warn(
      "Panels could not update; the conversation remains available.",
    );
    if (announcerEl)
      announcerEl.textContent =
        "Panels could not update. The conversation remains available.";
  }
}

addEventListener("pagehide", () => {
  desktopDock.saveLayout();
  for (const id of open) bodies.capture(id);
  conversationUiState.flush();
});

beginPaneVisit(state.selectedId);
