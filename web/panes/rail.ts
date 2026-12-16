// Render the desktop pane rail and share its controls with the phone More menu.
import { can } from "../access.js";
import { $ } from "../dom.js";
import {
  DELETE_ICON,
  SHARE_ICON,
  TAKE_CONTROL_ICON,
  UP_ICON,
  NEW_ICON,
  MORE_ICON,
  MESSAGE_ICON,
} from "../icons.js";
import { DRAFT, state } from "../state.js";
import type { PaneContext, PaneDef } from "../types.js";
import { createPaneMenu } from "./menu.js";

export const CHAT_PANE: PaneDef = {
  id: "chat",
  title: "Chat",
  icon: MESSAGE_ICON,
};

function paneBadge(pane: PaneDef, ctx: PaneContext): string {
  try {
    const value = pane.badge?.(ctx);
    if (Number(/^(\d+)\+?$/.exec(String(value))?.[1]) > 999) return "999+";
    return value === null || value === undefined || value === ""
      ? ""
      : String(value).slice(0, 6);
  } catch {
    return "";
  }
}

export function createPaneRail(
  options: Parameters<typeof createPaneMenu>[0] & {
    rail: HTMLElement;
    open: ReadonlySet<string>;
    paneOpen: (id: string) => boolean;
    paneAttention: (pane: PaneDef) => boolean;
    togglePane: (id: string) => void;
    pick: (id: string) => void;
    phoneListEntry: () => boolean;
  },
) {
  const {
    rail: railEl,
    fab: fabEl,
    menu: menuEl,
    open,
    paneOpen,
    paneAttention,
    togglePane,
    pick,
    phoneListEntry,
  } = options;
  for (const [id, icon] of [
    ["trash-btn", DELETE_ICON],
    ["takeover-btn", TAKE_CONTROL_ICON],
    ["share-link-btn", SHARE_ICON],
    ["up-top", UP_ICON],
    ["new-top", NEW_ICON],
    ["pane-fab", MORE_ICON],
  ])
    $("#" + id)!.insertAdjacentHTML("afterbegin", icon);

  let railHash = "";
  const paneMenu = createPaneMenu(options);
  addEventListener("popstate", () => {
    if (phoneListEntry()) paneMenu.close();
  });

  // Spec: Desktop starts the rail with New, above Share link; phones and
  // fullscreen Chat (which covers the rail) keep New in the Chat header.
  function placeNew(mobile: boolean, chatFullscreen: boolean): void {
    const newTop = $("#new-top");
    if (!newTop) return;
    if (mobile || chatFullscreen) {
      if (newTop.parentElement !== fabEl.parentElement) fabEl.before(newTop);
    } else if (railEl.firstElementChild !== newTop) railEl.prepend(newTop);
  }

  function render(
    avail: PaneDef[],
    ctx: PaneContext,
    mobile: boolean,
    chatFullscreen: boolean,
  ): void {
    // Invariant: Reparent shared controls, retaining their owners and handlers.
    // Guests have none of these controls (web/access.ts).
    if (!can("operate")) $("#pane-menu-divider")?.remove();
    const actions = can("operate")
      ? [$("#trash-btn")!, $("#takeover-btn")!, $("#share-link-btn")!]
      : [];
    // Spec: Delete sits last, apart from routine actions: after a line in
    // the phone More menu, at the foot of the desktop rail.
    if (actions[0] && actions[0].parentElement !== (mobile ? menuEl : railEl)) {
      if (mobile) {
        $("#pane-menu-divider")!.before(actions[2]!, actions[1]!);
        $("#pane-menu-divider")!.after(actions[0]);
      } else {
        railEl.prepend(actions[2]!, actions[1]!);
        railEl.append(actions[0]);
      }
      for (const action of actions) {
        if (mobile) action.setAttribute("role", "menuitem");
        else action.removeAttribute("role");
      }
    }
    placeNew(mobile, chatFullscreen);
    const badges = new Map(avail.map((p) => [p.id, paneBadge(p, ctx)]));
    const attentive = avail.filter(paneAttention);
    const hash =
      avail.map((p) => `${p.id}:${badges.get(p.id) || ""}`).join(",") +
      "|" +
      [...open].join(",") +
      "|" +
      attentive.map((p) => p.id).join(",") +
      "|" +
      (mobile ? "m" : paneOpen("chat") ? "d" : "dc") +
      "|" +
      state.selectedId;
    if (hash === railHash) return;
    railHash = hash;
    const any = avail.length > 0;
    railEl.classList.toggle(
      "on",
      !mobile &&
        (any ||
          $("#new-top")?.hidden === false ||
          (!!state.selectedId && state.selectedId !== DRAFT)),
    );
    fabEl.classList.toggle("on", mobile);
    fabEl.classList.toggle("attention", attentive.length > 0);
    // Spec: Pane counts appear in the menu, not on More.
    const fabLabel =
      "More actions" +
      (attentive.length
        ? ` — ${attentive.map((p) => p.title || p.id).join(", ")} available`
        : "");
    fabEl.title = fabLabel;
    fabEl.setAttribute("aria-label", fabLabel);

    const railPanels = $("#pane-rail-panels")!;
    const focusedPane =
      railPanels.querySelector<HTMLButtonElement>(".rail-btn:focus")?.dataset
        .pane;
    railPanels.innerHTML = "";
    for (const [index, p] of (mobile
      ? avail
      : [CHAT_PANE, ...avail]
    ).entries()) {
      const b = document.createElement("button");
      const attention = attentive.includes(p);
      b.className =
        "rail-btn" +
        (paneOpen(p.id) ? " active" : "") +
        (attention ? " attention" : "");
      b.dataset.pane = p.id;
      const badge = badges.get(p.id) || "";
      const baseLabel = p.title || p.id;
      const counted = badge ? `${baseLabel} (${badge})` : baseLabel;
      const label = attention ? `${counted} available` : counted;
      b.title = index < 9 ? `${baseLabel} (g${index + 1})` : label;
      b.setAttribute("aria-label", label);
      b.setAttribute("aria-expanded", paneOpen(p.id) ? "true" : "false");
      b.innerHTML = p.icon || `<span>${(p.title || "?").slice(0, 1)}</span>`;
      if (badge) {
        const count = document.createElement("span");
        count.className = "badge rail-count";
        count.textContent = badge;
        count.setAttribute("aria-hidden", "true");
        b.appendChild(count);
      }
      b.onclick = () => togglePane(p.id);
      railPanels.appendChild(b);
      if (p.id === focusedPane) b.focus({ preventScroll: true });
    }

    paneMenu.renderItems(avail, badges, attentive, open, pick);
  }

  return {
    render,
    placeNew,
    menu: paneMenu,
    invalidate() {
      railHash = "";
    },
  };
}
