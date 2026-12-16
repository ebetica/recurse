// Retained bodies must stay scoped to the pane, owner and plugin key.
import type { ConversationUiStateStore } from "../conversation-ui-state/store.js";
import type { PaneContext, PaneDef } from "../types.js";
import { PaneInstanceCache } from "./cache.js";
import { forgetFocusWhenReady } from "./loading.js";
import { retainPanePowerbar } from "./powerbar.js";
import { capturePaneViewState, PaneViewStateLifecycle } from "./view-state.js";

export function createPaneBodies({
  paneDefinitions,
  buildCtxFor,
  conversationUiState,
  stageOpenComment,
  isMobile,
}: {
  paneDefinitions: () => PaneDef[];
  buildCtxFor: (id: string) => PaneContext;
  conversationUiState: ConversationUiStateStore;
  stageOpenComment: (body: HTMLElement) => void;
  isMobile: () => boolean;
}) {
  const bodies = new Map<string, HTMLElement>();
  const cachedPaneScroll = new WeakMap<HTMLElement, number>();
  const paneOwners = new Map<string, string>();
  const paneAgents = new Map<string, string>();
  const paneViewState = new PaneViewStateLifecycle();
  const paneInstances = new PaneInstanceCache();
  let paneParking: HTMLElement | null = null;

  function capture(id: string): void {
    const body = bodies.get(id),
      definition = paneDefinitions().find((p) => p.id === id);
    const ownerId = paneOwners.get(id),
      agentId = paneAgents.get(id);
    if (!body || !definition || !ownerId || !agentId) return;
    capturePaneViewState(
      conversationUiState,
      ownerId,
      definition.viewState,
      body,
      buildCtxFor(agentId),
    );
  }

  let heldForBack: string | null = null;

  function paneCacheScope(
    id: string,
    ownerId: string,
    context: PaneContext,
    definition: PaneDef,
  ) {
    if (!definition.cache) return null;
    try {
      const instanceKey =
        definition.cache.key(context) ??
        (heldForBack === id ? `back:${context.agentId}` : null);
      return typeof instanceKey === "string" &&
        instanceKey.length > 0 &&
        instanceKey.length <= 256
        ? { paneId: id, ownerId, instanceKey }
        : null;
    } catch {
      return null;
    }
  }

  function parkPaneBody(body: HTMLElement): void {
    if (!("moveBefore" in Element.prototype)) return;
    if (!paneParking) {
      const host = document.createElement("div");
      host.hidden = true;
      paneParking = document.createElement("div");
      host.attachShadow({ mode: "closed" }).append(paneParking);
      document.body.append(host);
    }
    try {
      (
        paneParking as HTMLElement & {
          moveBefore(node: Node, child: Node | null): void;
        }
      ).moveBefore(body, null);
      body.dataset.paneParked = "true";
    } catch {}
  }

  function unmount(id: string, holdForBack = false): void {
    const body = bodies.get(id),
      ownerId = paneOwners.get(id),
      agentId = paneAgents.get(id);
    const definition = paneDefinitions().find((p) => p.id === id);
    if (holdForBack && definition?.cache) heldForBack = id;
    if (body) stageOpenComment(body);
    bodies.delete(id);
    paneOwners.delete(id);
    paneAgents.delete(id);
    if (body)
      try {
        definition?.leave?.(body);
      } catch {}
    if (!body || !ownerId || !agentId || !definition?.cache) return;
    forgetFocusWhenReady(body);
    cachedPaneScroll.set(
      body,
      isMobile() ? (body.parentElement?.scrollTop ?? 0) : body.scrollTop,
    );
    const context = buildCtxFor(agentId);
    const scope = paneCacheScope(id, ownerId, context, definition);
    if (scope) {
      if (definition.cache.keepConnected) parkPaneBody(body);
      paneInstances.put(scope, body, context, definition.cache);
    } else
      try {
        definition.cache.dispose?.(body, context);
      } catch {}
  }

  function mount(
    p: PaneDef,
    ctx: PaneContext,
    ownerId: string,
    col: HTMLElement,
    head: HTMLElement,
    parent?: HTMLElement,
  ): HTMLElement {
    const id = p.id;
    const scope = paneCacheScope(id, ownerId, ctx, p);
    if (heldForBack === id) heldForBack = null;
    const cached =
      scope && p.cache ? paneInstances.take(scope, ctx, p.cache) : null;
    const body = cached || document.createElement("div");
    if (!cached) {
      body.className = "pane-body";
      body.tabIndex = -1;
    }
    body.dataset.pane = id;
    col.append(retainPanePowerbar(body, head));
    parent?.appendChild(col);
    if (body.dataset.paneParked === "true") {
      try {
        const move = (
          col as { moveBefore?: (node: Node, child: Node | null) => void }
        ).moveBefore;
        if (move) move.call(col, body, null);
        else col.appendChild(body);
      } catch {
        col.appendChild(body);
      }
      delete body.dataset.paneParked;
    } else col.appendChild(body);
    bodies.set(id, body);
    paneOwners.set(id, ownerId);
    paneAgents.set(id, ctx.agentId);
    if (!cached) {
      try {
        p.render?.(body, ctx);
      } catch {}
      paneViewState.restoreOnce(
        conversationUiState,
        ownerId,
        p.viewState,
        body,
        ctx,
      );
    }
    return body;
  }

  function restoreScroll(mobile: boolean): void {
    for (const body of bodies.values()) {
      const top = cachedPaneScroll.get(body);
      if (top === undefined) continue;
      (mobile ? body.parentElement! : body).scrollTop = top;
      cachedPaneScroll.delete(body);
    }
  }

  return {
    get: (id: string) => bodies.get(id),
    keys: () => bodies.keys(),
    capture,
    unmount,
    mount,
    restoreScroll,
    retains: (id: string, ownerId?: string) =>
      paneInstances.retains(id, ownerId),
    invalidate: (id: string, instanceKey?: string) =>
      paneInstances.invalidate(id, instanceKey),
  };
}
