// Retained bodies must stay scoped to the pane, owner and plugin key.
import { phoneScreenChanged } from "../navigation/index.js";
import { stageOpenComment } from "../comments.js";
import { selectionCommentOwner } from "../comments/selection-draft/index.js";
import type { ConversationUiStateStore } from "../conversation-ui-state/store.js";
import type { PaneContext, PaneDef } from "../types.js";
import { isSkipped } from "../../src/shared/extension_points/index.js";
import { tabOwners } from "./file-tabs.js";
import { PaneInstanceCache } from "./cache.js";
import { forgetFocusWhenReady } from "./loading.js";
import { retainPanePowerbar } from "./powerbar.js";
import { capturePaneViewState, PaneViewStateLifecycle } from "./view-state.js";

export function createPaneBodies({
  buildCtxFor,
  conversationUiState,
  isMobile,
}: {
  buildCtxFor: (id: string) => PaneContext;
  conversationUiState: ConversationUiStateStore;
  isMobile: () => boolean;
}) {
  const mounted = new Map<string, PaneDef>();
  const bodies = new Map<string, HTMLElement>();
  const cachedPaneScroll = new WeakMap<HTMLElement, number>();
  const paneOwners = new Map<string, string>();
  const paneAgents = new Map<string, string>();
  const paneViewState = new PaneViewStateLifecycle();
  const paneInstances = new PaneInstanceCache();
  let paneParking: HTMLElement | null = null;

  function capture(id: string): void {
    const body = bodies.get(id),
      definition = mounted.get(id);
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
      const declared = definition.cache.key(context);
      const instanceKey =
        declared ?? (heldForBack === id ? `back:${context.agentId}` : null);
      return typeof instanceKey === "string" &&
        instanceKey.length > 0 &&
        instanceKey.length <= 256
        ? { paneId: id, ownerId, instanceKey, forBack: declared == null }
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
    const definition = mounted.get(id);
    if (holdForBack && definition?.cache) heldForBack = id;
    if (body) stageOpenComment(body);
    mounted.delete(id);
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
    if (scope && !definition.plugin?.aborted) {
      if (definition.cache.keepConnected) parkPaneBody(body);
      paneInstances.put(
        scope,
        body,
        context,
        definition.cache,
        definition.plugin,
      );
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
    mounted.set(id, p);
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

  function stageHidden() {
    const owner = selectionCommentOwner();
    if (
      owner?.closest(".pane-col") &&
      (owner.closest("#panes[inert]") ||
        !owner.checkVisibility({ checkVisibilityCSS: true }))
    )
      stageOpenComment(owner);
  }
  phoneScreenChanged.on(stageHidden);
  addEventListener("pagehide", () => {
    const owner = selectionCommentOwner();
    if (owner) stageOpenComment(owner);
  });
  return {
    stageHidden,
    get: (id: string) => bodies.get(id),
    canClose(id: string, retry: () => void) {
      const body = bodies.get(id);
      const guard = mounted.get(id)?.guardClose;
      return (
        !body ||
        !guard ||
        guard(body, () => {
          if (bodies.get(id) === body) retry();
        })
      );
    },
    keys: () => bodies.keys(),
    // Keep the mounted editor and its close guard, not the skipped plugin's refresh callbacks.
    held() {
      const held: PaneDef[] = [];
      for (const { plugin, id, title, guardClose } of mounted.values())
        if (
          plugin &&
          !plugin.aborted &&
          guardClose &&
          isSkipped(tabOwners.get(plugin)!)
        )
          held.push({ id, title, guardClose, plugin });
      return held;
    },
    capture,
    discardStopped(
      remount: (id: string, column: HTMLElement) => HTMLElement | undefined,
    ) {
      paneInstances.discardStopped();
      for (const [id, def] of mounted) {
        if (!def.plugin?.aborted) continue;
        const previous = bodies.get(id)!;
        const column = previous.closest<HTMLElement>(".pane-col");
        capture(id);
        unmount(id);
        if (column) {
          column.replaceChildren();
          const next = remount(id, column);
          if (next) {
            cachedPaneScroll.set(next, cachedPaneScroll.get(previous) ?? 0);
            restoreScroll(isMobile());
          }
        }
      }
    },
    unmount,
    mount,
    restoreScroll,
    retains: (id: string, ownerId?: string) =>
      paneInstances.retains(id, ownerId),
  };
}
