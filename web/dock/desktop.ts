// The shell preloads desktop windows; phones load them lazily when widened.
// Phone overlays remain; focus waits for visible, enabled targets until input.
// Only user arrangements save; unsaved fresh grids are not rebuilt.
// Saved windows restore before pane data; pane reads follow the focused read.
import { onShowChat } from "../navigation/index.js";
import type { DockHost, DockPanelSpec, DockPlace } from "./host.js";
import type { WindowCommand } from "./commands.js";
import type { FileTabDescriptor } from "../panes/file-tabs.js";
import { MESSAGE_ICON } from "../icons.js";
import {
  createFullscreenControl,
  updateFullscreenControl,
} from "../panes/powerbar.js";
import { placeFinder } from "../finder-placement.js";
import { conversationUiState } from "../conversation-ui-state/store.js";
import { WINDOW_LAYOUT_STATE_KEY } from "../conversation-ui-state/schema.js";
import { keepHidden, validWindowLayout } from "./layout.js";

type HostModule = typeof import("./host.js");
const CHAT_PANEL = { id: "chat", title: "Chat", icon: MESSAGE_ICON };
/** Most closed windows whose place is remembered, newest kept. */
const MAX_PLACES = 64;

const loadHost = (): Promise<HostModule> =>
  import("./host.js").then(async (module) => {
    await module.loadDockStyles();
    return module;
  });

export class DesktopDock {
  private host: DockHost | null = null;
  private module: HostModule | null = null;
  private loading: Promise<void> | null = null;
  private container: HTMLElement | null = null;
  private parking: HTMLElement | null = null;
  private enabled = false;
  private preview = false;
  private failed = false;
  private ownerId: string | null = null;
  private hostOwnerId: string | null = null;
  private pendingLayout: {
    stored: boolean;
    interacted?: boolean;
    preferredPane?: string;
  } | null = null;
  private saved: ReturnType<typeof validWindowLayout> = null;
  private hidden = new Set<string>();
  private ownLayout = false;
  private saveRequested = false;
  private applyingLayout = false;
  private background = new Set<string>();
  private places = new Map<string, DockPlace>();
  private chat: HTMLElement;
  private chatFullscreen: HTMLButtonElement | null = null;
  private chatFocus: (() => void) | null = null;
  private controlFocus: {
    id: string;
    resolve: () => HTMLElement | null;
    origin: Element | null;
  } | null = null;
  private controlObserver: MutationObserver | null = null;

  constructor(
    private panes: HTMLElement,
    private callbacks: {
      refresh(): void;
      stageHidden(): void;
      known(id: string, parameters?: unknown): boolean;
      hasTabs(id: string): boolean;
      hasSource(source: string): boolean;
      /** Whether an unknown pane may still become known. */
      starting(): boolean;
      prepare(ids: string[]): void;
      restore(
        ids: string[],
        keepOpen?: boolean,
      ): { kept: string[]; skipped: string[] } | null;
      closed(id: string, restoreFocus?: boolean): boolean;
      element(id: string): HTMLElement | null;
      action(id: string): HTMLElement | null;
      focus(id: string): void;
      fullscreen(id: string): void;
      leaveFullscreen(): void;
      error(): void;
    },
  ) {
    this.chat = document.getElementById("main")!;
    document.addEventListener("focusin", () => {
      this.finishControlFocus();
      this.syncFocus();
    });
    document.addEventListener(
      "keydown",
      (event) => {
        if (event.key === "Escape") this.host?.command("cancel");
      },
      true,
    );
    for (const type of ["keydown", "pointerdown", "input"])
      window.addEventListener(type, () => this.clearControlFocus(), true);
    onShowChat({
      handles: () => !!this.host && !this.preview,
      show: (requested) => {
        const prior = document.activeElement;
        this.chatFocus =
          typeof requested === "function"
            ? () => {
                if (
                  document.activeElement === prior ||
                  document.activeElement === document.body
                )
                  requested();
              }
            : null;
        this.showChat(true);
        requestAnimationFrame(() => {
          const focus = this.chatFocus;
          this.chatFocus = null;
          focus?.();
        });
      },
    });
  }

  beginVisit(ownerId: string): void {
    if (ownerId === this.ownerId) return;
    this.saveLayout();
    this.host?.reset();
    // Fullscreen chosen before the first conversation is selected (owner
    // "" at boot) is kept; switching conversations leaves it.
    if (this.ownerId) this.callbacks.leaveFullscreen();
    this.clearControlFocus();
    this.chatFocus = null;
    this.background.clear();
    this.ownerId = ownerId;
    this.readLayout();
    this.host?.show(CHAT_PANEL, true);
  }

  hasSavedLayout(ownerId: string): boolean {
    return !!conversationUiState.snapshot(ownerId).localPanes[
      WINDOW_LAYOUT_STATE_KEY
    ];
  }

  private readLayout(): void {
    const state = this.ownerId
      ? conversationUiState.snapshot(this.ownerId)
      : undefined;
    const entry = state?.localPanes[WINDOW_LAYOUT_STATE_KEY];
    this.saved = validWindowLayout(
      entry?.version === 1 ? entry.value : undefined,
    );
    this.hidden = this.classify().hidden;
    this.ownLayout = false;
    this.saveRequested = false;
    this.callbacks.prepare([]);
    this.pendingLayout = {
      stored: !!entry,
      preferredPane: state?.pane.kind === "open" ? state.pane.id : undefined,
    };
  }

  private classify(restore = false) {
    const live: string[] = [];
    const hidden = new Set<string>();
    const invalid: string[] = [];
    for (const [id, panel] of Object.entries(this.saved?.panels ?? {})) {
      if (id === "chat") continue;
      const file = panel.params?.file as FileTabDescriptor | undefined;
      if (
        file
          ? !this.callbacks.hasSource(file.source)
          : !this.callbacks.known(id)
      )
        hidden.add(id);
      else if (file && restore && !this.callbacks.known(id, panel.params))
        invalid.push(id);
      else live.push(id);
    }
    return { live, hidden, invalid };
  }

  panesChanged(): void {
    const saved = this.saved;
    if (!saved || this.pendingLayout || !this.host || this.applyingLayout)
      return;
    const { live, hidden } = this.classify();
    for (const id of hidden) this.hidden.add(id);
    if (
      live.some((id) => this.hidden.has(id)) &&
      Object.keys(this.host.save().panels).every(
        (key) => key === "chat" || Object.hasOwn(saved.panels, key),
      )
    )
      this.pendingLayout = { stored: true };
  }

  userAction(): void {
    if (!this.enabled || this.preview) return;
    if (this.pendingLayout && this.saved) {
      this.pendingLayout.interacted = true;
      this.restoreLayout();
    } else this.pendingLayout = null;
    if (!this.pendingLayout) this.callbacks.prepare([]);
    this.ownLayout = true;
    this.saveRequested = true;
    this.hostOwnerId = this.ownerId;
  }

  saveLayout(): void {
    if (
      !this.ownLayout ||
      !this.saveRequested ||
      !this.enabled ||
      !this.host ||
      !this.ownerId ||
      this.pendingLayout ||
      this.applyingLayout
    )
      return;
    this.saveRequested = !this.writeLayout();
  }

  private writeLayout(): boolean {
    if (!this.host || !this.ownerId) return false;
    let layout = validWindowLayout(this.host.save());
    if (!layout) return false;
    if (this.saved && this.hidden.size) {
      const merged = structuredClone(layout);
      keepHidden(merged, this.saved, this.hidden);
      layout = validWindowLayout(merged) ?? layout;
    }
    this.saved = layout;
    for (const id of this.hidden)
      if (!Object.hasOwn(layout.panels, id)) this.hidden.delete(id);
    conversationUiState.setPaneState(
      this.ownerId,
      WINDOW_LAYOUT_STATE_KEY,
      1,
      "local",
      layout,
    );
    return true;
  }

  // An early user action combines the pending grid with the panes already open.
  restoreLayout(available?: ReadonlySet<string>): boolean {
    const pending = this.pendingLayout;
    const host = this.host;
    if (!pending || !host || !this.enabled || this.applyingLayout)
      return this.ownLayout;
    const layout = this.saved;
    const { live: ids, hidden, invalid } = this.classify(true);
    this.hidden = hidden;
    if (!pending.interacted && hidden.size && this.callbacks.starting())
      return true;
    const replaceInvalid = pending.stored && layout === null;
    if (replaceInvalid && !available) return false;
    this.ownLayout = layout !== null;
    this.callbacks.prepare(ids);
    const rememberDefault = (): void => {
      if (pending.preferredPane && available?.has(pending.preferredPane))
        this.callbacks.restore([pending.preferredPane]);
      host.layout();
      this.writeLayout();
    };
    this.applyingLayout = true;
    try {
      if (layout) {
        const restored = this.callbacks.restore(ids, pending.interacted);
        if (!restored) return this.ownLayout;
        invalid.push(...restored.skipped);
        if (restored.kept.length) this.saveRequested = true;
      }
      if (layout) host.show(CHAT_PANEL, true);
      if (layout || this.hostOwnerId !== this.ownerId || replaceInvalid)
        host.restore(layout, layout ? undefined : CHAT_PANEL);
      for (const id of hidden) host.remove(id);
      for (const id of invalid) host.remove(id);
      this.hostOwnerId = this.ownerId;
      host.show(CHAT_PANEL, true, this.takePlace("chat"));
      this.pendingLayout = null;
      if (replaceInvalid) rememberDefault();
      this.callbacks.refresh();
      if (invalid.length || this.saveRequested)
        this.saveRequested = !this.writeLayout();
      this.syncFocus();
    } catch (error) {
      const unusable = this.pendingLayout !== null;
      this.pendingLayout = null;
      this.ownLayout = false;
      host.restore(null, CHAT_PANEL);
      this.hostOwnerId = this.ownerId;
      if (unusable) rememberDefault();
      this.callbacks.refresh();
      console.warn("Saved windows could not be restored", error);
    } finally {
      this.applyingLayout = false;
      if (this.preview) this.syncPreviewControls();
    }
    return this.ownLayout;
  }

  // Before the tree confirms a restored agent, its saved controls stay inactive.
  private syncPreviewControls(): void {
    for (const control of this.container?.querySelectorAll<HTMLElement>(
      ".dv-tabs-and-actions-container, .dv-sash",
    ) ?? [])
      control.inert = this.preview;
  }

  finishPreview(): void {
    if (!this.preview) return;
    this.preview = false;
    this.syncPreviewControls();
  }

  opening(id: string, background: boolean): void {
    if (background) this.background.add(id);
    else this.background.delete(id);
  }

  sync(enabled: boolean, specs: DockPanelSpec[], preview = false): boolean {
    if (!enabled && this.enabled) {
      this.saveLayout();
      this.readLayout();
    }
    this.enabled = enabled;
    const previewChanged = this.preview !== preview;
    this.preview = preview;
    if (!enabled) {
      if (this.host) {
        this.module!.adopt(this.panes.parentElement!, this.chat, this.panes);
        for (const finder of document.querySelectorAll<HTMLElement>(
          ".dock-finder",
        ))
          placeFinder(finder, false);
        for (const column of this.panes.querySelectorAll<HTMLElement>(
          ".pane-col",
        ))
          this.module!.adopt(this.panes, column);
        this.host.dispose();
        this.host = null;
        this.hostOwnerId = null;
        this.container?.remove();
        this.parking?.remove();
        this.panes.classList.remove("docked");
      }
      this.chatFullscreen?.remove();
      this.finishControlFocus();
      return false;
    }
    if (!this.host) {
      if (this.failed) return false;
      if (!this.module) {
        this.loading ??= loadHost()
          .then((module) => {
            this.module = module;
            if (!this.enabled || this.host) return;
            this.mount(module);
            this.callbacks.refresh();
            (this.host as DockHost | null)?.layout();
            this.syncFocus();
          })
          .catch((error: unknown) => {
            this.failed = true;
            console.warn("Windows could not load", error);
            this.callbacks.error();
          })
          .finally(() => {
            this.loading = null;
          });
        return false;
      }
      this.mount(this.module);
    }
    const host = this.host!;
    if (previewChanged) this.syncPreviewControls();
    const ids = new Set(specs.map((spec) => spec.id));
    for (const column of this.panes.querySelectorAll<HTMLElement>(
      ".pane-col",
    )) {
      const id = column.dataset.pane!;
      if (!ids.has(id)) this.closeWindow(id);
    }
    for (const spec of specs) {
      const background = this.background.has(spec.id);
      if (!host.has(spec.id))
        host.show(spec, background, this.takePlace(spec.id));
      this.background.delete(spec.id);
    }
    this.finishControlFocus();
    this.saveLayout();
    return true;
  }

  private mount(module: HostModule): void {
    this.chatFullscreen ??= createFullscreenControl("chat", () =>
      this.callbacks.fullscreen("chat"),
    );
    document.getElementById("top-actions")!.append(this.chatFullscreen);
    this.container = document.createElement("div");
    this.container.id = "dock";
    this.parking = document.createElement("div");
    this.parking.className = "dock-parking";
    this.parking.inert = true;
    this.panes.append(this.container, this.parking);
    this.observeControlFocus(this.container);
    this.panes.classList.add("docked", "on");
    this.host = module.createDockHost(this.container, {
      element: (id) => (id === "chat" ? this.chat : this.callbacks.element(id)),
      hasTabs: this.callbacks.hasTabs,
      action: (id) =>
        id === "chat"
          ? this.chat.classList.contains("fullscreen")
            ? null
            : this.chatFullscreen
          : this.callbacks.action(id),
      fullscreen: (id) => this.callbacks.fullscreen(id),
      leaveFullscreen: () => this.callbacks.leaveFullscreen(),
      moved: () => this.syncFocus(),
      changed: () => {
        this.callbacks.stageHidden();
        this.saveLayout();
      },
      arranged: () => {
        this.userAction();
        this.saveLayout();
      },
      keyboardFocus: (id) => {
        if (id === "chat") {
          const thread = document.getElementById("scroll");
          if (thread) {
            thread.tabIndex = -1;
            this.focusControl(id, thread);
          }
        } else this.callbacks.focus(id);
      },
      closed: (id, restoreFocus) => {
        if (id !== "chat") return this.callbacks.closed(id, restoreFocus);
        this.userAction();
        module.adopt(this.parking!, this.chat);
        this.closeWindow(id);
        this.saveLayout();
        this.callbacks.refresh();
        return true;
      },
      shown: (id) => {
        this.finishControlFocus(id);
        if (id === "chat") {
          const focus = this.chatFocus;
          this.chatFocus = null;
          focus?.();
        }
      },
      focus: (id) => {
        if (this.controlFocus?.id === id) {
          this.finishControlFocus(id);
          return;
        }
        if (id === "chat") {
          if (document.activeElement instanceof HTMLElement)
            document.activeElement.blur();
        } else this.callbacks.focus(id);
        this.host?.focus(id);
      },
    });
    this.hostOwnerId = this.ownerId;
    // Invariant: Size the grid without Chat in the row, so its first frame is
    // final. Focused Chat moves directly, keeping its focus and selection.
    if (!this.chat.contains(document.activeElement))
      module.adopt(this.parking, this.chat);
    this.panes.style.flex = "1";
    this.host.layout();
    this.host.show(CHAT_PANEL);
    this.refreshActions();
    if (this.preview) this.syncPreviewControls();
  }

  closeTab(id: string, close: (restoreFocus: boolean) => boolean): boolean {
    return this.host?.closeTab(id, close) ?? close(true);
  }

  remove(id: string): void {
    if (this.controlFocus?.id === id) this.clearControlFocus();
    this.closeWindow(id);
    this.background.delete(id);
    this.saveLayout();
  }

  private closeWindow(id: string): void {
    const place = this.host?.remove(id);
    // Invariant: Only closes in the conversation's own shown layout are noted,
    // never the previous conversation's teardown or a restore.
    if (!place || this.pendingLayout || this.applyingLayout) return;
    const key = `${this.ownerId}\n${id}`;
    this.places.delete(key);
    this.places.set(key, place);
    for (const old of this.places.keys())
      if (this.places.size > MAX_PLACES) this.places.delete(old);
  }

  private takePlace(id: string): DockPlace | undefined {
    const key = `${this.ownerId}\n${id}`;
    const place = this.places.get(key);
    this.places.delete(key);
    return place;
  }

  panelChanged(id: string, title: string, file?: FileTabDescriptor): void {
    this.host?.updatePanel(id, title, file);
  }

  show(id: string): void {
    if (!this.host?.has(id)) return;
    this.host.show({ id, title: id, icon: "" });
  }

  chatOpen(): boolean {
    return this.host?.has("chat") ?? true;
  }

  showChat(reveal = false): void {
    if (this.preview) return;
    if (!this.host) return;
    const closed = !this.host.has("chat");
    if (reveal || closed) this.userAction();
    if (reveal) this.host.restoreWindows();
    this.host.show(CHAT_PANEL, false, this.takePlace("chat"));
    this.saveLayout();
    if (closed) this.callbacks.refresh();
  }

  focusControl(
    id: string,
    target: HTMLElement | (() => HTMLElement | null),
  ): void {
    this.clearControlFocus();
    const resolve = typeof target === "function" ? target : () => target;
    this.controlFocus = { id, resolve, origin: document.activeElement };
    this.controlObserver = new MutationObserver(() =>
      this.finishControlFocus(),
    );
    this.observeControlFocus(resolve()?.closest(".pane-col") ?? null);
    this.observeControlFocus(this.container);
    this.background.delete(id);
    this.show(id);
    this.finishControlFocus(id);
  }

  private observeControlFocus(root: Element | null): void {
    if (root)
      this.controlObserver?.observe(root, {
        attributes: true,
        subtree: true,
        attributeFilter: ["disabled", "inert", "style"],
      });
  }

  private clearControlFocus(): void {
    this.controlFocus = null;
    this.controlObserver?.disconnect();
    this.controlObserver = null;
  }

  private finishControlFocus(id?: string): void {
    const request = this.controlFocus;
    if (!request || (id && request.id !== id)) return;
    const { resolve, origin } = request;
    const target = resolve();
    const active = document.activeElement;
    if (
      target?.isConnected === false ||
      (active !== origin && active !== document.body && active !== target)
    ) {
      this.clearControlFocus();
      return;
    }
    if (
      !target ||
      target.matches(":disabled") ||
      target.closest("[inert]") ||
      !target.checkVisibility({ checkVisibilityCSS: true })
    )
      return;
    // A pane can synchronously redirect focus to a control inside it.
    this.clearControlFocus();
    if (active !== target) target.focus({ preventScroll: true });
  }

  command(command: WindowCommand): boolean {
    if (this.preview) return false;
    this.syncFocus();
    if (command === "close-all") this.showChat();
    return this.host?.command(command) ?? false;
  }

  refreshActions(): void {
    if (this.chatFullscreen)
      updateFullscreenControl(
        this.chatFullscreen,
        this.chat.classList.contains("fullscreen"),
      );
    this.host?.refreshActions();
  }

  private syncFocus(): void {
    const active = document.activeElement;
    const column =
      active instanceof Element
        ? active.closest<HTMLElement>(".pane-col")
        : null;
    const windowId =
      active instanceof Element
        ? active.closest<HTMLElement>("[data-dock-panel]")?.dataset.dockPanel
        : null;
    this.host?.focus(
      column?.dataset.pane ||
        (this.chat.contains(active) ? "chat" : windowId || null),
    );
  }
}
