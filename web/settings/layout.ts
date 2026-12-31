// Settings layout: a category sidebar on wide screens and, on phones, a
// category list that opens one category's page with a back link. Sections
// are a small label above rounded rows. A row opens its controls in a
// sub-page over the category on desktop and in a sheet on phones.
import type { Points } from "../../src/shared/extension_points/index.js";
import {
  CHEVRON_RIGHT_ICON,
  SETTINGS_CATEGORY_ICONS,
  UP_ICON,
} from "../icons.js";

export type SettingsSection = ReturnType<Points["settings.sections"]>[number];

export function buildSection(
  body: HTMLElement,
  section: SettingsSection,
  standalone = false,
) {
  section.build(body, (label, value, row = body) =>
    settingsDetail(row, standalone ? section.title : label, value),
  );
  if (
    standalone &&
    body.hasChildNodes() &&
    !body.classList.contains("settings-detail")
  )
    settingsDetail(body, section.title);
}

/** A full-width setting or action with its current value and a chevron. */
export function settingsRow(
  label: string,
  value: string,
  onClick: () => void,
): HTMLButtonElement {
  const row = document.createElement("button");
  row.type = "button";
  row.className = "settings-row";
  row.dataset.theme = "button";
  row.append(
    span("settings-row-label", "", label),
    span("settings-row-value", "", value),
    span("settings-row-chevron", CHEVRON_RIGHT_ICON),
  );
  row.onclick = onClick;
  return row;
}

const openSheets: HTMLDialogElement[] = [];
const reopen = new WeakMap<HTMLDialogElement, (force: boolean) => boolean>();
const phoneDetails = matchMedia("(max-width: 700px)");

/** Switch open details between sub-page and sheet, keeping inputs and focus. */
export function relayoutSettingsDetails(): void {
  const moved: HTMLDialogElement[] = [];
  for (const sheet of openSheets.slice()) {
    if (!sheet.isConnected || !sheet.open) continue;
    const inside = moved.some((outer) => outer.contains(sheet));
    if (reopen.get(sheet)?.(inside)) moved.push(sheet);
  }
}

/**
 * Whether focus is in `entry`, or in its open detail before a control there
 * was disabled mid-request (the browser then moves focus to the page).
 */
export function holdsFocus(entry: HTMLElement): boolean {
  const active = document.activeElement;
  if (entry.contains(active)) return true;
  return (
    (!active || active === document.body) &&
    !!entry.querySelector(":scope > dialog[open]")
  );
}

/** Order rows without moving the one holding focus or an open detail. */
export function arrangeRows(list: HTMLElement, rows: HTMLElement[]): void {
  const held = rows.findIndex(
    (row) => row.parentElement === list && holdsFocus(row),
  );
  if (held < 0) return list.append(...rows);
  rows[held]!.before(...rows.slice(0, held));
  rows[held]!.after(...rows.slice(held + 1));
}

/** Dismiss editors before closing or rebuilding Settings. */
export function closeSettingsDetails(): void {
  for (const sheet of [...openSheets].reverse()) sheet.close();
  openSheets.length = 0;
}

window.addEventListener(
  "keydown",
  (event) => {
    // A lazy-loaded sheet must handle Escape before the document closes Settings.
    while (
      openSheets.length &&
      (!openSheets.at(-1)!.isConnected || !openSheets.at(-1)!.open)
    )
      openSheets.pop();
    if (event.key !== "Escape" || !openSheets.length) return;
    if (
      event.target instanceof Element &&
      event.target.closest('[role="combobox"][aria-expanded="true"]')
    )
      return;
    event.preventDefault();
    event.stopImmediatePropagation();
    const sheet = openSheets.at(-1)!;
    const modal =
      event.target instanceof Element
        ? event.target.closest<HTMLDialogElement>("dialog:modal")
        : null;
    (modal &&
    (sheet.contains(modal) || modal.classList.contains("confirm-dialog"))
      ? modal
      : sheet
    ).close();
  },
  true,
);

/**
 * A row opening its controls: a sub-page with a back link on desktop, or a
 * labelled sheet on phones and when `alwaysSheet` is set.
 */
export function settingsDetail(
  body: HTMLElement,
  label: string,
  value: () => string = () => "",
  { alwaysSheet = false } = {},
): { refresh(): void; open(): void; close(focus?: HTMLElement | null): void } {
  const sheet = document.createElement("dialog");
  sheet.className = "settings-sheet";
  sheet.dataset.theme = "dialog";
  sheet.setAttribute("aria-label", label);
  const head = document.createElement("header");
  head.className = "settings-sheet-head";
  const back = document.createElement("button");
  back.type = "button";
  back.className = "settings-sub-back";
  back.onclick = () => sheet.close();
  const heading = document.createElement("h2");
  heading.textContent = label;
  const close = document.createElement("button");
  close.type = "button";
  close.className = "settings-sheet-close";
  close.textContent = "Done";
  close.setAttribute("aria-label", `Close ${label}`);
  close.onclick = () => sheet.close();
  head.append(back, heading, close);
  const content = document.createElement("div");
  content.className = "settings-detail-content";
  content.setAttribute("role", "region");
  content.setAttribute("aria-label", label);
  content.append(...body.childNodes);
  sheet.append(head, content);
  const refresh = () => {
    row.querySelector(".settings-row-value")!.textContent = value();
  };
  const open = () => {
    if (sheet.open || !sheet.isConnected) return;
    const page = !alwaysSheet && !phoneDetails.matches;
    sheet.classList.toggle("settings-subpage", page);
    back.hidden = !page;
    close.hidden = page;
    if (page) {
      const under =
        body.parentElement?.closest<HTMLElement>(".settings-sheet[open]") ??
        body.closest<HTMLElement>(".settings-cat");
      const name =
        under?.querySelector(":scope > header h2")?.textContent ?? "Settings";
      back.innerHTML = UP_ICON;
      back.append(name);
      back.setAttribute("aria-label", `Back to ${name}`);
      sheet.show();
      back.focus();
    } else sheet.showModal();
    if (openSheets.includes(sheet))
      openSheets.splice(openSheets.indexOf(sheet), 1);
    openSheets.push(sheet);
  };
  const row = settingsRow(label, value(), open);
  row.setAttribute("aria-haspopup", "dialog");
  let returnFocus: HTMLElement | null = null;
  let lastFocused: Element | null = null;
  sheet.addEventListener("focusin", (event) => {
    lastFocused = event.target as Element;
  });
  reopen.set(sheet, (force) => {
    const page = !alwaysSheet && !phoneDetails.matches;
    if (!force && page === sheet.classList.contains("settings-subpage"))
      return false;
    // Invariant: a width change can hide this detail and drop its focus to
    // the page before this runs, so focus on the page restores the last one.
    const active = document.activeElement;
    const focused = !active || active === document.body ? lastFocused : active;
    sheet.close();
    open();
    if (focused instanceof HTMLElement && sheet.contains(focused))
      focused.focus();
    return true;
  });
  sheet.addEventListener("close", () => {
    if (sheet.open) return;
    const index = openSheets.indexOf(sheet);
    if (index >= 0) openSheets.splice(index, 1);
    refresh();
    if (row.isConnected) (returnFocus?.isConnected ? returnFocus : row).focus();
    returnFocus = null;
  });
  sheet.addEventListener("click", (event) => {
    if (event.target !== sheet || !sheet.matches(":modal")) return;
    const box = sheet.getBoundingClientRect();
    if (
      event.clientX < box.left ||
      event.clientX > box.right ||
      event.clientY < box.top ||
      event.clientY > box.bottom
    )
      sheet.close();
  });
  body.classList.add("settings-detail");
  body.append(row, sheet);
  return {
    refresh,
    open,
    close(focus = null) {
      returnFocus = focus;
      sheet.close();
    },
  };
}

export type Category = keyof typeof SETTINGS_CATEGORY_ICONS;
export const isSettingsPage = (cat: string) =>
  Object.hasOwn(CATEGORY_LABELS, cat);
/** Category names in navigation order. */
export const CATEGORY_LABELS: Record<Category, string> = {
  models: "Models",
  agents: "Agents",
  plugins: "Plugins",
  appearance: "Appearance",
  access: "Access",
};

const span = (className: string, html = "", text = "") => {
  const el = document.createElement("span");
  el.className = className;
  if (html) el.innerHTML = html;
  else el.textContent = text;
  return el;
};

/** A category button: coloured icon tile, name, and a chevron on phones. */
export function categoryButton(cat: Category): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.dataset.cat = cat;
  button.append(
    span("settings-tile", SETTINGS_CATEGORY_ICONS[cat]),
    span("settings-nav-label", "", CATEGORY_LABELS[cat]),
    span("settings-chevron", CHEVRON_RIGHT_ICON),
  );
  return button;
}

/** One category's page: its title, and the phone link back to the list. */
export function categoryPage(cat: Category, back: () => void): HTMLElement {
  const page = document.createElement("div");
  page.className = "settings-cat";
  page.dataset.cat = cat;
  if (cat === "access") page.dataset.themeProtected = "access";
  page.hidden = true;
  const head = document.createElement("header");
  head.className = "settings-page-head";
  const link = document.createElement("button");
  link.type = "button";
  link.className = "settings-back";
  link.setAttribute("aria-label", "Back to all settings");
  link.innerHTML = UP_ICON;
  link.append("Settings");
  link.onclick = back;
  const title = document.createElement("h2");
  title.textContent = CATEGORY_LABELS[cat];
  head.append(link, title);
  page.append(head);
  return page;
}

export function settingsSectionShell(title: string): {
  section: HTMLElement;
  body: HTMLElement;
} {
  const section = document.createElement("section");
  section.className = "settings-section";
  const head = document.createElement("div");
  head.className = "sec-head";
  const heading = document.createElement("h3");
  heading.textContent = title;
  head.append(heading);
  const body = document.createElement("div");
  section.append(head, body);
  return { section, body };
}
