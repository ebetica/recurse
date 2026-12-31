// Phones use the agent list as their root screen and one replaceable
// conversation entry above it; web/browser-history.ts writes those entries.
// Settings and full-screen panes keep their own steps above the conversation.
import { phoneScreenChanged } from "./navigation/index.js";
import { $ } from "./dom.js";
import { can } from "./access.js";
import { BACK_ICON, MENU_ICON, NEW_ICON } from "./icons.js";
import { embedded } from "./state.js";
import { sharedTrees } from "./shared-trees.js";

export const phoneQuery = matchMedia("(max-width: 700px)");
export const phoneNavigation = (): boolean => !embedded && phoneQuery.matches;
export const phoneListEntry = (): boolean =>
  phoneNavigation() && history.state?.phoneScreen === "list";
const sidebar = $("#sidebar")!;
const main = $("#main")!;
const settings = $("#settings-btn")!;
const menu = $("#menu-btn")!;
const listActions = $("#agent-list-actions")!;
/** Shows the phone list or the conversation, as the current entry says. */
export function syncPhoneScreen(): void {
  const active = phoneNavigation();
  const list = phoneListEntry();
  const leavingList =
    active && !list && sidebar.contains(document.activeElement);
  document.documentElement.classList.toggle("phone-list", list);
  sidebar.classList.toggle("open", list);
  sidebar.inert = active && !list;
  if (active) sidebar.setAttribute("aria-hidden", String(!list));
  else sidebar.removeAttribute("aria-hidden");
  main.inert = list;
  $("#panes")!.inert = list;
  menu.setAttribute(
    "aria-expanded",
    String(active ? list : !sidebar.classList.contains("desktop-hidden")),
  );
  if (list && !$("#settings-overlay")!.classList.contains("on"))
    sidebar.querySelector<HTMLElement>(".agent[tabindex='0']")?.focus();
  menu.innerHTML = active ? BACK_ICON : MENU_ICON;
  menu.setAttribute(
    "aria-label",
    active ? "Back to agents" : "Open agent list",
  );
  menu.title = active ? "Back to agents" : "Open agent list";
  if (leavingList) menu.focus({ preventScroll: true });
  settings.classList.toggle("icon-btn", active);
  settings.classList.toggle("lg", active);
  if (can("operate")) {
    const place = active ? listActions : $("#agent-list-foot")!;
    // Inserting it again, even in the same place, would drop its focus.
    if (settings.parentElement !== place) place.append(settings);
  }
  phoneScreenChanged.emit();
}
if (!can("operate")) $("#new-list")!.remove();
else {
  $("#new-list")!.innerHTML = NEW_ICON;
  $("#new-list")!.hidden = sharedTrees !== null;
  $("#new-list")!.onclick = () => $("#new-top")!.click();
}
