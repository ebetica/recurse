// Settings navigation and focus work even while the screen is loading.
import { can } from "./access.js";
import {
  closeSettingsHistory,
  installSettingsHistory,
  pushSettingsEntry,
} from "./browser-history.js";
import { $ } from "./dom.js";
import { installFocusTrap, restoreFocus } from "./focus_trap.js";
import { loadSettingsPlugins } from "./plugins.js";
import { phoneQuery } from "./phone-nav.js";
import type { Category } from "./settings/layout.js";

const overlay = $("#settings-overlay")!;
const modal = $("#settings-modal")!;
const close = $("#settings-close")!;
const nav = $("#settings-nav")!;
let returnFocus: HTMLElement | null = null;
let screen: typeof import("./settings.js") | undefined;

async function load() {
  const [settings] = await Promise.all([
    import("./settings.js"),
    loadSettingsPlugins(),
  ]);
  return (screen ??= settings);
}

export function prefetchSettings(): void {
  if (!screen) void load().catch(() => {});
}

export function settingsOpen(): boolean {
  return overlay.classList.contains("on");
}

function openSettings(cat?: Category) {
  if (!settingsOpen()) {
    const active = document.activeElement;
    returnFocus = active?.closest("#pane-menu")
      ? $("#pane-fab")
      : active instanceof HTMLElement
        ? active
        : null;
    pushSettingsEntry(1);
    overlay.classList.add("on");
  }
  if (screen) return screen.openSettings(cat);
  const status = document.createElement("p");
  status.setAttribute("role", "status");
  status.textContent = "Loading Settings…";
  nav.replaceChildren(status);
  close.focus();
  void load().then(
    (loaded) => {
      if (status.isConnected) loaded.openSettings(cat);
    },
    () => {
      status.setAttribute("role", "alert");
      status.textContent =
        "Settings could not load. Save your work, then reload the page.";
    },
  );
}

export function closeSettings(): boolean {
  if (!settingsOpen()) return false;
  screen?.clearSettings();
  nav.replaceChildren();
  closeSettingsHistory();
  overlay.classList.remove("on");
  modal.classList.remove("drilled");
  restoreFocus(returnFocus);
  returnFocus = null;
  return true;
}

installFocusTrap(modal, () => !modal.querySelector("dialog:modal"));
installSettingsHistory({
  open: settingsOpen,
  drilled: () => modal.classList.contains("drilled"),
  phone: () => phoneQuery.matches,
  showList: () => screen?.showSettingsList(),
  close: closeSettings,
});
if (can("operate")) {
  $("#settings-btn")!.onclick = () => openSettings();
  window.addEventListener("recurse:open-settings", (event) =>
    openSettings((event as CustomEvent<Category>).detail),
  );
} else $("#settings-btn")!.remove();
close.onclick = closeSettings;
overlay.addEventListener("click", (event) => {
  if (event.target === overlay) closeSettings();
});
