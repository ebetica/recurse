// The version history button and menu share selection, expansion and keyboard focus.
import { html, nothing } from "lit";
import { unsafeHTML } from "lit/directives/unsafe-html.js";
import { lineIcon } from "recurse/ui";
import type { ArtifactEl } from "./artifact-state.js";
import { restoreSelected } from "./version-actions.js";
import { canEditDoc } from "./doc-mode.js";
import {
  versionGroups,
  versionLabel,
  type ArtifactInfo,
  type ArtifactVersion,
} from "./model.js";

const HISTORY_ICON = unsafeHTML(
  lineIcon("M3 3v5h5M3.05 13A9 9 0 106 5.3L3 8M12 7v5l3 2"),
);

export function versionMenu(
  pane: ArtifactEl,
  currentInfo: ArtifactInfo,
  versions: ArtifactVersion[],
  {
    title,
    powerbar,
    select,
    compare,
    close,
  }: {
    title: string;
    powerbar: () => HTMLElement;
    select: (version: string) => void;
    compare: (version: string) => void;
    close: () => void;
  },
) {
  const rs = pane._rs;
  const offCurrent =
    !!rs.selectedVersion && rs.selectedVersion !== currentInfo.version;
  const versionAction = (action: () => void) => {
    close();
    action();
  };
  const toggleVersionMenu = () => {
    rs.versionMenuOpen = !rs.versionMenuOpen;
    rs.expandedAutosaves = new Set();
    pane.renderShell();
    if (rs.versionMenuOpen)
      requestAnimationFrame(() => {
        const menu = powerbar().querySelector<HTMLElement>(
          ".artifact-version-menu",
        );
        (
          menu?.querySelector<HTMLElement>('[aria-checked="true"]') ||
          menu?.querySelector<HTMLElement>('[data-selected="true"]') ||
          menu?.querySelector<HTMLElement>('[role^="menuitem"]')
        )?.focus();
      });
  };
  const onMenuKeydown = (event: KeyboardEvent) => {
    const items = [
      ...(event.currentTarget as HTMLElement).querySelectorAll<HTMLElement>(
        '[role^="menuitem"]',
      ),
    ];
    const at = items.indexOf(document.activeElement as HTMLElement);
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
    } else if (event.key === "ArrowDown") {
      event.preventDefault();
      (items[at + 1] || items[0])?.focus();
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      (items[at - 1] || items[items.length - 1])?.focus();
    } else if (event.key === "Home") {
      event.preventDefault();
      items[0]?.focus();
    } else if (event.key === "End") {
      event.preventDefault();
      items[items.length - 1]?.focus();
    }
  };
  const button = html`<button
    type="button"
    class=${`artifact-icon-btn artifact-version-btn ${offCurrent ? "off-current" : ""}`}
    @click=${toggleVersionMenu}
    aria-haspopup="menu"
    aria-expanded=${rs.versionMenuOpen ? "true" : "false"}
    aria-label="Version history"
    title="Version history"
    ?disabled=${rs.restoring || rs.deleting}
  >
    ${HISTORY_ICON}${offCurrent
      ? html`<span class="artifact-version-dot"></span>`
      : nothing}
  </button>`;
  const menu = rs.versionMenuOpen
    ? html`<div
        class="menu artifact-version-menu"
        role="menu"
        aria-label="Version history"
        @keydown=${onMenuKeydown}
      >
        ${rs.versionsLoading
          ? html`<div class="menu-note artifact-version-note">
              Loading history…
            </div>`
          : nothing}
        ${rs.versionsError
          ? html`<div class="menu-note artifact-version-note error">
              Couldn’t load version history
            </div>`
          : nothing}
        ${versionGroups(versions).map((group) => {
          const first = group[0]!;
          const expanded = rs.expandedAutosaves?.has(first.version);
          const rows = () =>
            group.map(
              (item) =>
                html`<button
                  type="button"
                  role="menuitemradio"
                  class="menu-item artifact-version-item"
                  aria-checked=${item.version === rs.selectedVersion
                    ? "true"
                    : "false"}
                  @click=${() => versionAction(() => select(item.version))}
                >
                  ${versionLabel(item, currentInfo.version)}
                </button>`,
            );
          if (group.length === 1) return rows();
          const selected = group.some(
            (item) => item.version === rs.selectedVersion,
          );
          return html`<button
              type="button"
              class="menu-item artifact-version-group"
              role="menuitem"
              data-selected=${String(!expanded && selected)}
              aria-expanded=${String(!!expanded)}
              @click=${() => {
                if (expanded) rs.expandedAutosaves!.delete(first.version);
                else (rs.expandedAutosaves ??= new Set()).add(first.version);
                pane.renderShell();
              }}
            >
              <span aria-hidden="true">${expanded ? "▾" : "▸"}</span>
              ${group.length} autosaves ·
              ${new Date(first.created_at).toLocaleString()}
              ${first.version === currentInfo.version ? " · current" : ""}
              ${selected && rs.selectedVersion !== currentInfo.version
                ? " · selected"
                : ""}
            </button>
            ${expanded
              ? html`<div class="artifact-autosaves">${rows()}</div>`
              : nothing}`;
        })}
        ${(rs.editor || canEditDoc(pane, currentInfo)) &&
        !rs.selectedPage &&
        versions[1]
          ? html`<button
              type="button"
              role="menuitem"
              class="menu-item"
              @click=${() => versionAction(() => compare(versions[1]!.version))}
            >
              Show changes since previous version
            </button>`
          : nothing}
        ${offCurrent
          ? html`<button
              type="button"
              role="menuitem"
              class="menu-item artifact-version-restore"
              @click=${() => versionAction(() => void restoreSelected(pane))}
              ?disabled=${rs.restoring || rs.deleting}
              aria-label=${`Restore selected version ${rs.selectedVersion!.slice(0, 8)} of ${title}`}
            >
              ${rs.restoring ? "Restoring…" : "Restore this version"}
            </button>`
          : nothing}
      </div>`
    : nothing;
  return { button, menu };
}
