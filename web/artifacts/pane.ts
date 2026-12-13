// Artifact pane shell, selection and versions. HTML uses an offline opaque
// sandbox; immutable originals remain downloadable. Linked documents reuse
// conversation history replay with revisions and reading positions; other
// entry points start a fresh trail.
import { html, render, nothing } from "lit";
import { unsafeHTML } from "lit/directives/unsafe-html.js";
import { repeat } from "lit/directives/repeat.js";
import {
  ARTIFACT_DELETE_ICON,
  ARTIFACT_DOWNLOAD_ICON,
  ARTIFACT_HISTORY_ICON,
  ARTIFACTS_ICON,
  BACK_ICON,
  REFRESH_ICON,
  SHARE_ICON,
} from "../icons.js";
import {
  deferPaneOpenUntilRead,
  focusWhenReady,
  openPane,
  registerPane,
  setPaneLoading,
} from "../panes.js";
import { panePowerbar, renderPowerbarControls } from "../panes/powerbar.js";
import { paneItem } from "../panes/navigation.js";
import { copyText } from "../tool_details.js";
import { copyArtifactShareLink } from "./share-link.js";
import {
  readAgentLink,
  readArtifactLink,
  setArtifactTarget,
} from "../deep-link.js";
import { artifactGeneration } from "../panes/autoopen.js";
import {
  artifactOnlyView,
  openFullApp,
  syncArtifactOnlyView,
} from "./only-view.js";
import { DRAFT, state } from "../state.js";
import { registerCommentSource } from "../comments.js";
import { installBoxComments } from "../comments/box/index.js";
import { changesHeader, renderReviewButton } from "../document-review.js";
import { artifactFileUrl, isFullVersion, versionLabel } from "./model.js";
import type { PaneContext, PaneNavigation } from "../types.js";
import {
  artifactRestoreListReady,
  parseArtifactPaneViewState,
  restoreArtifactSelection,
  artifactScroller,
  readArtifactHistory,
  type ArtifactHistory,
  type ArtifactPaneViewState,
} from "./pane-state.js";
import { commentMount } from "../comments/selection-draft/index.js";
import {
  ARTIFACTS_PANE_ID,
  artifactMount,
  contentCache,
  type ArtifactEl,
} from "./artifact-state.js";
import {
  entry,
  listFor,
  refreshList,
  scheduleListRefresh,
  selectedInfo,
} from "./list-cache.js";
import { refreshArtifact, setNotice, showArtifact } from "./artifact-detail.js";
import {
  commentRendering,
  deleteSelected,
  discardCurrent,
  renderBar,
  renderComments,
  restoreSelected,
} from "./comment-bar.js";
import {
  cancelSelectionComment,
  claimComments,
  dropAllComments,
  stagedNotes,
  editorHasChanges,
  pendingFor,
  pendingCommentVersion,
  currentCommentKey,
} from "./selection-comments.js";

let linkedAgent: string | null = null;
const coarsePointer = matchMedia("(pointer: coarse)");
coarsePointer.addEventListener("change", () => {
  const pane = artifactMount.current;
  if (!pane) return;
  const rs = pane._rs;
  if (
    !coarsePointer.matches &&
    (pendingFor(currentCommentKey(pane)) ||
      rs.sending ||
      rs.restoring ||
      rs.deleting)
  )
    rs.browsing = false;
  renderShell(pane);
});

let pendingArtifactOpen: (() => void) | null = null;
let artifactVisit = 0;
let refusedArtifactVisit: number | undefined;

function nextArtifactVisit(): number {
  const saved = history.state?.artifactView?.visit;
  artifactVisit =
    Math.max(artifactVisit, Number.isSafeInteger(saved) ? saved : 0) + 1;
  return artifactVisit;
}

function artifactUrl(
  id: string,
  page: string | null,
  section: string | null,
  version: string | null,
): string {
  const url = new URL(location.href);
  const params = new URLSearchParams(url.hash.slice(1));
  setArtifactTarget(params, id, page, section, version);
  url.hash = params.toString();
  return url.href;
}

function rememberArtifact(
  pane: ArtifactEl,
  depth: number,
  address = true,
): void {
  const rs = pane._rs;
  if (!rs.selId || !rs.agentId) return;
  const artifactView: ArtifactHistory = {
    agent: rs.agentId,
    id: rs.selId,
    depth,
    visit: nextArtifactVisit(),
    // The staged notes pin their own revision until submission. A history
    // entry must not keep pinning it after the review has finished.
    version:
      rs.followCurrent && pendingFor(currentCommentKey(pane))
        ? null
        : rs.selectedVersion,
    followCurrent: rs.followCurrent,
    scrollTop: artifactScroller(pane).scrollTop,
  };
  history.replaceState(
    { ...history.state, artifactView },
    "",
    address
      ? artifactUrl(
          rs.selId,
          rs.selectedPage,
          artifactSection(rs.selId, rs.selectedPage),
          rs.followCurrent ? null : rs.selectedVersion,
        )
      : location.href,
  );
  rs.linkedVisit = artifactView.visit;
}

function artifactSection(id: string, page: string | null): string | null {
  const params = new URLSearchParams(location.hash.slice(1));
  return params.get("artifact") === id && params.get("page") === page
    ? params.get("section")
    : null;
}

function artifactAddress(hash: string) {
  const params = new URLSearchParams(hash.replace(/^#/, ""));
  const version = params.get("version");
  return {
    page: params.get("page"),
    section: params.get("section"),
    // Empty distinguishes an invalid explicit pin from following latest.
    version: isFullVersion(version)
      ? version.toLowerCase()
      : version === null
        ? null
        : "",
  };
}

function startArtifactTrail(open: () => void): void {
  if (
    artifactMount.current &&
    !discardCurrent(artifactMount.current, () => startArtifactTrail(open))
  )
    return;
  const depth = readArtifactHistory(state.selectedId)?.depth || 0;
  if (depth) {
    const rs = artifactMount.current?._rs;
    if (rs) {
      rs.awaitingHistory = true;
      rs.contentAbort?.abort();
      rs.shownKey = null;
      rs.loadingKey = null;
      rs.requestSeq++;
    }
    pendingArtifactOpen = open;
    history.go(-depth);
  } else open();
}

export function openArtifactLink(hash = location.hash): void {
  if (pendingArtifactOpen) {
    const open = pendingArtifactOpen;
    pendingArtifactOpen = null;
    if (artifactMount.current)
      artifactMount.current._rs.awaitingHistory = false;
    open();
    return;
  }
  const id = readArtifactLink(hash);
  if (id) {
    const saved = readArtifactHistory(state.selectedId);
    if (refusedArtifactVisit !== undefined) {
      const refused = refusedArtifactVisit;
      refusedArtifactVisit = undefined;
      if (saved?.visit === refused) return;
    }
    const pane = artifactMount.current;
    const wentForward =
      saved && pane && saved.depth >= (pane._rs.linkedDepth || 0);
    if (
      saved &&
      pane &&
      !discardCurrent(pane, () => history.go(wentForward ? 1 : -1))
    ) {
      refusedArtifactVisit = pane._rs.linkedVisit;
      history.go(wentForward ? -1 : 1);
      return;
    }
    const { page, section, version } = artifactAddress(hash);
    openArtifact(
      id,
      section,
      saved?.id === id
        ? {
            ...saved,
            followCurrent: saved.version === null && saved.followCurrent,
          }
        : undefined,
      page,
      version,
    );
  }
}

function openArtifact(
  id: string,
  section: string | null = null,
  returning?: ArtifactHistory,
  page: string | null = null,
  version: string | null = null,
): void {
  if (!state.selectedId || state.draft) return;
  if (
    deferPaneOpenUntilRead(() =>
      openArtifact(id, section, returning, page, version),
    )
  )
    return;
  const current = artifactMount.current;
  if (
    current &&
    !discardCurrent(current, () =>
      openArtifact(id, section, returning, page, version),
    )
  )
    return;
  linkedAgent = state.selectedId;
  const sameArtifact =
    current?._rs.agentId === state.selectedId && current._rs.selId === id;
  const cache = entry(state.selectedId);
  if (!sameArtifact) cache.invalidated = true;
  const visible =
    sameArtifact &&
    current?.getClientRects().length &&
    getComputedStyle(current).visibility === "visible";
  if (!visible && !openPane(ARTIFACTS_PANE_ID)) return;
  const pane = artifactMount.current;
  if (!pane) return;
  if (!returning)
    history.replaceState(
      {
        ...history.state,
        artifactView: {
          agent: state.selectedId,
          id,
          depth: 0,
          visit: nextArtifactVisit(),
          version,
          followCurrent: version === null,
          scrollTop: null,
        } satisfies ArtifactHistory,
      },
      "",
      readArtifactLink(location.hash)
        ? artifactUrl(id, page, section, version)
        : location.href,
    );
  pane._rs.browsing = false;
  pane._rs.returningVersion =
    version !== null ? { version, followCurrent: false } : returning;
  pane._rs.linkedScrollTop =
    returning?.scrollTop ?? (section === null ? 0 : undefined);
  pane._rs.linkedDepth = returning?.depth || 0;
  pane._rs.linkedVisit = readArtifactHistory(state.selectedId)?.visit;
  pane._rs.linkedArtifactId = id;
  pane._rs.linkedSection =
    section === null
      ? undefined
      : { artifact: id, fragment: `#${encodeURIComponent(section)}` };
  pane._rs.restoredArtifactId = id;
  const requestedVersion = version ?? returning?.version;
  if (
    pane._rs.selId !== id ||
    (requestedVersion != null
      ? requestedVersion !== pane._rs.selectedVersion
      : !pane._rs.followCurrent)
  ) {
    pane._rs.contentAbort?.abort();
    pane._rs.contentInfo = null;
    pane._rs.selectedVersion = null;
    pane._rs.followCurrent = true;
    pane._rs.shownKey = null;
    pane._rs.loadingKey = null;
    pane._rs.requestSeq++;
  }
  if (pane._rs.selectedPage !== page) {
    resetContent(pane);
    pane._rs.requestSeq++;
    pane._rs.selectedPage = page;
    pane.querySelector<HTMLElement>(".report-doc")!.replaceChildren();
    renderComments(pane);
  }
  pane._rs.failedKey = null;
  if (cache.invalidated && !cache.fetching)
    void refreshList(state.selectedId, true);
  renderShell(pane);
  showSelected(pane, sameArtifact);
  syncArtifactOnlyView();
}

document.addEventListener("click", (event) => {
  const link = (event.target as Element).closest<HTMLAnchorElement>("a[href]");
  const href = link?.getAttribute("href");
  if (
    event.defaultPrevented ||
    event.button !== 0 ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey ||
    !href?.startsWith("#")
  )
    return;
  const id = readArtifactLink(href);
  if (!id) return;
  const { page, section, version } = artifactAddress(href);
  const pane = artifactMount.current;
  const fromDocument =
    pane?.contains(link!) &&
    !!link!.closest(".report-doc, .artifact-page-nav") &&
    !!pane._rs.selId;
  const agent = readAgentLink(href);
  if (agent.present && !(fromDocument && agent.id === state.selectedId)) return;
  event.preventDefault();
  if (
    pane &&
    (pane._rs.sending ||
      pane._rs.restoring ||
      pane._rs.deleting ||
      !discardCurrent(pane, () => link!.isConnected && link!.click()))
  )
    return;
  if (pane && fromDocument) {
    const rs = pane._rs;
    const depth = readArtifactHistory(state.selectedId)?.depth || 0;
    const sameArtifact = rs.selId === id;
    const samePage =
      sameArtifact &&
      rs.selectedPage === page &&
      (version === null || version === rs.selectedVersion);
    if (!samePage) rememberArtifact(pane, depth);
    const artifactView: ArtifactHistory = {
      agent: state.selectedId!,
      id,
      depth: samePage ? depth : depth + 1,
      visit: samePage
        ? (rs.linkedVisit ?? nextArtifactVisit())
        : nextArtifactVisit(),
      version: version ?? (sameArtifact ? rs.selectedVersion : null),
      followCurrent: version === null && (!sameArtifact || rs.followCurrent),
      scrollTop:
        samePage && section === null ? artifactScroller(pane).scrollTop : null,
    };
    if (!samePage)
      history.pushState(
        { ...history.state, artifactView },
        "",
        artifactUrl(id, page, section, version),
      );
    openArtifact(id, section, artifactView, page);
  } else
    startArtifactTrail(() =>
      openArtifact(id, section, undefined, page, version),
    );
});

const HISTORY_ICON = unsafeHTML(ARTIFACT_HISTORY_ICON);
const DOWNLOAD_ICON = unsafeHTML(ARTIFACT_DOWNLOAD_ICON);
const TRASH_ICON = unsafeHTML(ARTIFACT_DELETE_ICON);
document.addEventListener("mousedown", (event) => {
  if (!artifactMount.current?._rs.versionMenuOpen) return;
  const bar = panePowerbar(artifactMount.current);
  const menu = bar.querySelector(".artifact-version-menu");
  const button = bar.querySelector(".artifact-version-btn");
  if (
    menu?.contains(event.target as Node) ||
    button?.contains(event.target as Node)
  )
    return;
  artifactMount.current._rs.versionMenuOpen = false;
  renderShell(artifactMount.current);
});
function openArtifactVersionMenuPane(): ArtifactEl | null {
  const menu = document.querySelector<HTMLElement>(".artifact-version-menu");
  const pane = menu ? artifactMount.current : null;
  return pane?._rs.versionMenuOpen ? pane : null;
}

export function artifactVersionMenuOpen(): boolean {
  return openArtifactVersionMenuPane() !== null;
}

export function closeArtifactVersionMenuKeyboardLayer(): boolean {
  const pane = openArtifactVersionMenuPane();
  if (!pane) return false;
  pane._rs.versionMenuOpen = false;
  renderShell(pane);
  panePowerbar(pane)
    .querySelector<HTMLElement>(".artifact-version-btn")
    ?.focus();
  return true;
}

function applyRestoredArtifactSelection(pane: ArtifactEl): boolean {
  const rs = pane._rs;
  if (rs.restoredArtifactId === undefined || !rs.agentId) return true;
  const cache = entry(rs.agentId);
  // Invariant: A cached list is not authoritative while an invalidation/fetch
  // is pending, and an error must retain the wanted id for the next explicit
  // retry.
  if (
    !artifactRestoreListReady(
      cache.loaded,
      cache.fetching,
      cache.invalidated,
      cache.error,
    )
  )
    return false;
  const nextId =
    rs.linkedArtifactId ||
    restoreArtifactSelection(
      { artifactId: rs.restoredArtifactId },
      cache.list.map((item) => item.id),
    );
  rs.restoredArtifactId = undefined;
  const returning = rs.returningVersion;
  rs.returningVersion = undefined;
  const changed = nextId !== rs.selId;
  rs.selId = nextId;
  const next = selectedInfo(pane);
  // Restore a reviewed revision only on entry, never over an explicit version choice.
  const version =
    returning?.version ?? pendingCommentVersion(pane) ?? next?.version ?? null;
  if (!changed && !returning && rs.contentInfo) return true;
  rs.followCurrent = returning?.followCurrent ?? true;
  if (!changed && rs.selectedVersion === version) return true;
  rs.contentAbort?.abort();
  rs.selectedVersion = version;
  rs.headVersion = next?.version || null;
  rs.contentInfo = null;
  rs.shownKey = null;
  rs.loadingKey = null;
  rs.failedKey = null;
  rs.versionsId = null;
  rs.versions = [];
  rs.versionMenuOpen = false;
  return true;
}

function showSelected(pane: ArtifactEl, focus: boolean): void {
  const { agentId, selId, selectedVersion, selectedPage } = pane._rs;
  const previousFocus = document.activeElement;
  void showArtifact(pane).then(() => {
    const rs = pane._rs;
    if (
      focus &&
      artifactMount.current === pane &&
      rs.agentId === agentId &&
      rs.selId === selId &&
      rs.selectedVersion === selectedVersion &&
      rs.selectedPage === selectedPage &&
      !rs.browsing &&
      (document.activeElement === previousFocus ||
        document.activeElement === document.body ||
        document.activeElement ===
          pane.closest(".pane-col")?.querySelector(".pane-title"))
    ) {
      const doc = pane.querySelector<HTMLElement>(".report-doc");
      // Invariant: showArtifact also returns early when another load or a
      // pending restore owns the content, so wait until it is shown.
      if (doc) focusWhenReady(pane, doc, !rs.loadingKey && !!rs.shownKey);
    }
  });
}

function resetContent(pane: ArtifactEl): void {
  const rs = pane._rs;
  rs.contentAbort?.abort();
  rs.contentAbort = null;
  rs.sendSeq++;
  rs.restoreSeq++;
  rs.deleteSeq++;
  rs.contentInfo = null;
  rs.shownKey = null;
  rs.loadingKey = null;
  rs.failedKey = null;
}

function selectArtifact(
  pane: ArtifactEl,
  id: string,
  focus = false,
  fresh = true,
): boolean {
  const rs = pane._rs;
  if (
    rs.sending ||
    rs.restoring ||
    rs.deleting ||
    !discardCurrent(pane, () => selectArtifact(pane, id, focus, fresh))
  )
    return false;
  if (fresh) {
    startArtifactTrail(() => selectArtifact(pane, id, focus, false));
    return true;
  }
  rs.browsing = false;
  rs.linkedArtifactId = undefined;
  rs.linkedSection = undefined;
  rs.linkedScrollTop = undefined;
  rs.linkedDepth = 0;
  if (rs.selId === id && rs.followCurrent && !rs.selectedPage) {
    rememberArtifact(pane, 0, !!readArtifactLink(location.hash));
    renderShell(pane);
    showSelected(pane, focus);
    renderComments(pane);
    return true;
  }
  resetContent(pane);
  rs.selectedPage = null;
  rs.selId = id;
  const next = selectedInfo(pane);
  rs.selectedVersion = pendingCommentVersion(pane) ?? next?.version ?? null;
  rs.followCurrent = true;
  rs.headVersion = next?.version || null;
  rs.versionsId = null;
  rs.versions = [];
  rs.versionMenuOpen = false;
  rememberArtifact(pane, 0, !!readArtifactLink(location.hash));
  renderShell(pane);
  showSelected(pane, focus);
  return true;
}

function selectVersion(pane: ArtifactEl, version: string, focus = false): void {
  const rs = pane._rs;
  if (
    version === rs.selectedVersion ||
    rs.sending ||
    rs.restoring ||
    rs.deleting ||
    !discardCurrent(pane, () => selectVersion(pane, version, focus))
  )
    return;
  resetContent(pane);
  rs.selectedVersion = version;
  rs.followCurrent = version === selectedInfo(pane)?.version;
  const saved = readArtifactHistory(rs.agentId);
  if (saved?.id === rs.selId && readArtifactLink(location.hash) === rs.selId)
    rememberArtifact(pane, saved?.depth ?? 0);
  renderShell(pane);
  showSelected(pane, focus);
}

function browseArtifacts(pane: ArtifactEl, filter = false): void {
  const rs = pane._rs;
  if (coarsePointer.matches || rs.sending || rs.restoring || rs.deleting)
    return;
  if (
    !rs.browsing &&
    !discardCurrent(pane, () => browseArtifacts(pane, filter))
  )
    return;
  rs.browsing = true;
  rs.versionMenuOpen = false;
  renderComments(pane);
  renderShell(pane);
  const current = pane.querySelector<HTMLElement>(
    `.artifact-list-item[data-artifact-id="${CSS.escape(rs.selId || "")}"]`,
  );
  const field = pane.querySelector<HTMLInputElement>(".artifact-filter");
  if (filter) field?.focus();
  else {
    current?.focus({ preventScroll: true });
    if (!paneItem(pane, ".artifact-list-item", "open")) field?.focus();
  }
}

function navigateArtifact(pane: ArtifactEl, command: PaneNavigation): boolean {
  const rs = pane._rs;
  if (command === "back" || command === "filter") {
    browseArtifacts(pane, command === "filter");
    return true;
  }
  const browsing = rs.browsing && !coarsePointer.matches;
  if (
    !browsing &&
    (command === "previous-section" || command === "next-section")
  ) {
    const at = rs.versions.findIndex(
      (item) => item.version === rs.selectedVersion,
    );
    const next =
      at < 0
        ? null
        : rs.versions[at + (command === "previous-section" ? 1 : -1)];
    if (next) selectVersion(pane, next.version, true);
    return true;
  }
  if (command === "half-down" || command === "half-up") return false;
  if (!browsing && command !== "copy") return false;
  const item = browsing ? paneItem(pane, ".artifact-list-item", command) : null;
  if (command === "open") item?.click();
  if (command === "copy") {
    const info = browsing
      ? listFor(rs.agentId).find(
          (entry) => entry.id === item?.dataset.artifactId,
        )
      : selectedInfo(pane);
    if (
      !info ||
      !rs.agentId ||
      !info.entry ||
      (!browsing && rs.selectedVersion === "")
    )
      return true;
    const agentId = rs.agentId;
    const href = artifactFileUrl(
      agentId,
      info.id,
      browsing ? info.entry : rs.selectedPage || info.entry,
      browsing ? info.version : rs.selectedVersion,
      true,
    );
    const focus = document.activeElement as HTMLElement | null;
    void copyText(new URL(href, location.href).href).then((copied) => {
      if (artifactMount.current !== pane || rs.agentId !== agentId) return;
      setNotice(
        pane,
        copied ? "Link copied." : "Could not copy. Use the download link.",
        !copied,
      );
      if (focus?.isConnected && document.activeElement === document.body)
        focus.focus({ preventScroll: true });
    });
    return true;
  }
  return browsing && command !== "top" && command !== "bottom";
}

async function copyArtifactLink(
  pane: ArtifactEl,
  button: HTMLButtonElement,
): Promise<void> {
  const { agentId, selId, selectedPage } = pane._rs;
  if (!agentId || !selId) return;
  const notice = panePowerbar(pane).querySelector<HTMLElement>(
    ".artifact-copy-status",
  )!;
  await copyArtifactShareLink(notice, {
    agent: agentId,
    artifact: selId,
    title: listFor(agentId).find((item) => item.id === selId)?.title ?? "",
    page: selectedPage,
    section: artifactSection(selId, selectedPage),
  });
  if (button.isConnected && document.activeElement === document.body)
    button.focus({ preventScroll: true });
}

function renderShell(pane: ArtifactEl): void {
  const rs = pane._rs,
    cache = rs.agentId ? entry(rs.agentId) : null;
  const list = listFor(rs.agentId);
  const browsing = rs.browsing && !coarsePointer.matches;
  pane.classList.toggle("artifact-browsing", browsing);
  const filtered = list.filter((item) =>
    item.title.toLowerCase().includes(rs.filter.trim().toLowerCase()),
  );
  const selectionReady = applyRestoredArtifactSelection(pane);
  const holding = pendingFor(currentCommentKey(pane)) > 0;
  if (
    selectionReady &&
    !rs.linkedArtifactId &&
    !holding &&
    !list.some((item) => item.id === rs.selId)
  ) {
    rs.contentAbort?.abort();
    rs.selId = list[0]?.id || null;
    rs.selectedPage = null;
    rs.selectedVersion = list[0]?.version || null;
    rs.contentInfo = null;
    rs.shownKey = null;
  }
  const currentInfo = selectedInfo(pane);
  if (currentInfo?.entry === rs.selectedPage) rs.selectedPage = null;
  if (currentInfo && rs.headVersion !== currentInfo.version) {
    rs.headVersion = currentInfo.version;
    rs.versionsId = null;
    rs.versions = [];
    rs.versionsError = false;
  }
  if (
    currentInfo &&
    rs.followCurrent &&
    !holding &&
    rs.selectedVersion !== currentInfo.version
  ) {
    rs.contentAbort?.abort();
    rs.selectedVersion = currentInfo.version;
    rs.contentInfo = null;
    rs.shownKey = null;
    rs.loadingKey = null;
  }
  const info =
    rs.contentInfo &&
    rs.contentInfo.id === currentInfo?.id &&
    rs.contentInfo.version === rs.selectedVersion
      ? rs.contentInfo
      : currentInfo;
  const versions = rs.versionsId === currentInfo?.id ? rs.versions : [];
  const changes =
    !browsing && rs.changes && rs.contentInfo?.version === rs.changes.version
      ? rs.changes
      : null;
  const onArtifact = (event: Event) => {
    const picker = event.target as HTMLSelectElement;
    if (!selectArtifact(pane, picker.value)) picker.value = rs.selId || "";
  };
  const versionAction = (action: () => void) => {
    closeArtifactVersionMenuKeyboardLayer();
    action();
  };
  const toggleVersionMenu = () => {
    rs.versionMenuOpen = !rs.versionMenuOpen;
    renderShell(pane);
    if (rs.versionMenuOpen)
      requestAnimationFrame(() => {
        const menu = panePowerbar(pane).querySelector<HTMLElement>(
          ".artifact-version-menu",
        );
        (
          menu?.querySelector<HTMLElement>('[aria-checked="true"]') ||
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
      closeArtifactVersionMenuKeyboardLayer();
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
  const hasVersions = !!currentInfo?.version;
  const offCurrent =
    !!rs.selectedVersion && rs.selectedVersion !== currentInfo?.version;
  const canRestore = offCurrent && hasVersions;
  const download =
    currentInfo && rs.agentId && currentInfo.entry && rs.selectedVersion !== ""
      ? artifactFileUrl(
          rs.agentId,
          currentInfo.id,
          rs.selectedPage || currentInfo.entry,
          rs.selectedVersion,
          true,
        )
      : "";
  const downloadLabel = info
    ? `Download original ${rs.selectedPage || info.filename}${rs.selectedVersion ? `, version ${rs.selectedVersion.slice(0, 8)}` : ""}`
    : "Download original";
  const coldList = !!cache?.fetching && !cache.loaded;
  const missingSelection =
    (rs.linkedArtifactId || holding) && selectionReady && !currentInfo;
  const noticeText = coldList
    ? "Loading artifacts…"
    : cache?.error ||
      (missingSelection
        ? holding
          ? "Artifact not found. Your unsent comments are still here."
          : "Artifact not found. Check the link or ask for a new one."
        : holding &&
            rs.followCurrent &&
            rs.selectedVersion !== currentInfo?.version
          ? "Newer content is available. It loads after comments are sent or discarded."
          : rs.notice);
  setPaneLoading(pane, coldList || !!rs.loadingKey || rs.revalidating);
  renderPowerbarControls(
    pane,
    html`${currentInfo && !browsing
      ? html`<div class="artifact-header">
          <button
            class="artifact-icon-btn artifact-browse-btn"
            type="button"
            aria-label="All artifacts"
            title="All artifacts"
            ?disabled=${rs.sending || rs.restoring || rs.deleting}
            @click=${() => browseArtifacts(pane)}
          >
            ${unsafeHTML(BACK_ICON)}
          </button>
          <label class="sr-only" for="artifact-picker">Select artifact</label>
          <select
            id="artifact-picker"
            class="artifact-title-select"
            @change=${onArtifact}
            aria-label="Select artifact"
            ?disabled=${list.length < 2 ||
            rs.sending ||
            rs.restoring ||
            rs.deleting}
          >
            ${list.map(
              (item) =>
                html`<option value=${item.id} .selected=${item.id === rs.selId}>
                  ${item.title}
                </option>`,
            )}
          </select>
          ${info && info.status !== "ready"
            ? html`<span class=${`artifact-flag ${info.status}`} role="status"
                >${info.status === "draft" ? "Draft" : "Error"}</span
              >`
            : nothing}
          <div class="artifact-actions">
            <button
              type="button"
              class="artifact-icon-btn artifact-refresh-btn"
              aria-label="Refresh artifact"
              title="Refresh artifact"
              ?disabled=${!!rs.loadingKey ||
              rs.sending ||
              rs.restoring ||
              rs.deleting}
              @click=${() => {
                const refresh = () => void refreshArtifact(pane);
                if (discardCurrent(pane, refresh)) refresh();
              }}
            >
              ${unsafeHTML(REFRESH_ICON)}
            </button>
            ${isFullVersion(currentInfo.version)
              ? html`<button
                  type="button"
                  class="artifact-icon-btn artifact-delete-btn"
                  @click=${() => void deleteSelected(pane)}
                  ?disabled=${rs.sending || rs.restoring || rs.deleting}
                  aria-label="Delete artifact"
                  title="Delete artifact"
                >
                  ${TRASH_ICON}
                </button>`
              : nothing}
            ${hasVersions
              ? html`<button
                  type="button"
                  class=${`artifact-icon-btn artifact-version-btn ${offCurrent ? "off-current" : ""}`}
                  @click=${toggleVersionMenu}
                  aria-haspopup="menu"
                  aria-expanded=${rs.versionMenuOpen ? "true" : "false"}
                  aria-label="Version history"
                  title="Version history"
                  ?disabled=${rs.sending || rs.restoring || rs.deleting}
                >
                  ${HISTORY_ICON}${offCurrent
                    ? html`<span class="artifact-version-dot"></span>`
                    : nothing}
                </button>`
              : nothing}
            <button
              type="button"
              class="artifact-icon-btn artifact-copy-btn"
              aria-label="Copy link"
              title="Copy link"
              @click=${(event: MouseEvent) =>
                void copyArtifactLink(
                  pane,
                  event.currentTarget as HTMLButtonElement,
                )}
            >
              ${unsafeHTML(SHARE_ICON)}
            </button>
            ${download
              ? html`<a
                  class="artifact-icon-btn artifact-download"
                  href=${download}
                  download
                  aria-label=${downloadLabel}
                  title="Download original"
                  >${DOWNLOAD_ICON}</a
                >`
              : nothing}
            ${artifactOnlyView()
              ? html`<button
                  type="button"
                  class="btn sm artifact-open-app"
                  @click=${() => {
                    openFullApp();
                    renderShell(pane);
                  }}
                >
                  Open app
                </button>`
              : nothing}
          </div>
          <div
            class="menu menu-note artifact-copy-status"
            role="status"
            hidden
          ></div>
          ${rs.versionMenuOpen && hasVersions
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
                ${versions.map(
                  (item) =>
                    html`<button
                      type="button"
                      role="menuitemradio"
                      class="menu-item artifact-version-item"
                      aria-checked=${item.version === rs.selectedVersion
                        ? "true"
                        : "false"}
                      @click=${() =>
                        versionAction(() => selectVersion(pane, item.version))}
                    >
                      ${versionLabel(item, currentInfo.version)}
                    </button>`,
                )}
                ${canRestore
                  ? html`<button
                      type="button"
                      role="menuitem"
                      class="menu-item artifact-version-restore"
                      @click=${() =>
                        versionAction(() => void restoreSelected(pane))}
                      ?disabled=${rs.restoring || rs.deleting}
                      aria-label=${`Restore selected version ${rs.selectedVersion!.slice(0, 8)} of ${info!.title}`}
                    >
                      ${rs.restoring ? "Restoring…" : "Restore this version"}
                    </button>`
                  : nothing}
              </div>`
            : nothing}
        </div>`
      : nothing}`,
    !!currentInfo && !browsing,
  );
  render(
    html`<h2 id="artifact-heading" class="sr-only">
        ${info ? info.title : "Artifacts"}
      </h2>
      ${!browsing && rs.selectedPage && currentInfo && rs.agentId
        ? html`<nav class="artifact-page-nav" aria-label="Document pages">
            <a
              href=${new URL(
                artifactUrl(
                  currentInfo.id,
                  null,
                  null,
                  rs.followCurrent ? null : rs.selectedVersion,
                ),
              ).hash}
              >${unsafeHTML(BACK_ICON)} Overview</a
            >
            <span aria-current="page">${rs.selectedPage}</span>
          </nav>`
        : nothing}
      <div
        class=${`artifact-notice ${noticeText ? "on" : ""} ${cache?.error || missingSelection || rs.noticeError ? "error" : ""}`}
        role="status"
        aria-live="polite"
      >
        ${noticeText}
      </div>
      ${changes
        ? changesHeader(
            changes,
            versions
              .filter((item) => item.version !== changes.version)
              .map((item) => ({
                value: item.version,
                label: versionLabel(item, changes.version),
              })),
          )
        : nothing}
      ${browsing
        ? html`<div class="artifact-list">
            <input
              class="artifact-filter"
              type="search"
              aria-label="Filter artifacts"
              placeholder="Filter artifacts"
              .value=${rs.filter}
              @input=${(event: Event) => {
                rs.filter = (event.currentTarget as HTMLInputElement).value;
                renderShell(pane);
              }}
            />
            <div role="list">
              ${repeat(
                filtered,
                (item) => item.id,
                (item) =>
                  html`<div role="listitem">
                    <button
                      class="artifact-list-item"
                      type="button"
                      data-artifact-id=${item.id}
                      aria-label=${item.title}
                      @click=${() => selectArtifact(pane, item.id, true)}
                    >
                      ${item.title}
                    </button>
                  </div>`,
              )}
            </div>
            ${cache?.loaded && !filtered.length
              ? html`<p role="status">
                  ${rs.filter.trim()
                    ? "No matching artifacts."
                    : "No artifacts."}
                </p>`
              : nothing}
          </div>`
        : nothing}`,
    pane.querySelector<HTMLElement>(".artifact-shell")!,
  );
  renderReviewButton(pane, changes ? pane.querySelector(".report-doc") : null);
}

function retarget(pane: ArtifactEl, agentId: string): boolean {
  const rs = pane._rs;
  if (rs.agentId === agentId) return false;
  cancelSelectionComment(pane);
  rs.agentId = agentId;
  rs.awaitingHistory = false;
  rs.browsing = false;
  rs.filter = "";
  rs.selId = null;
  rs.selectedPage = null;
  rs.restoredArtifactId = undefined;
  rs.linkedArtifactId = undefined;
  rs.linkedSection = undefined;
  rs.linkedScrollTop = undefined;
  rs.linkedDepth = 0;
  rs.linkedVisit = undefined;
  rs.returningVersion = undefined;
  rs.selectedVersion = null;
  rs.shownKey = null;
  rs.loadingKey = null;
  rs.failedKey = null;
  rs.requestSeq++;
  rs.versionsSeq++;
  rs.versionsId = null;
  rs.versions = [];
  rs.versionsLoading = false;
  rs.versionsError = false;
  rs.sending = false;
  rs.sendFailed = false;
  rs.sendSeq++;
  rs.restoring = false;
  rs.restoreSeq++;
  rs.deleting = false;
  rs.deleteSeq++;
  rs.followCurrent = true;
  rs.headVersion = null;
  rs.justRestored = false;
  rs.notice = "";
  rs.noticeError = false;
  rs.contentInfo = null;
  rs.versionMenuOpen = false;
  rs.contentAbort?.abort();
  rs.contentAbort = null;
  const documentBody = pane.querySelector<HTMLElement>(".report-doc")!;
  documentBody.innerHTML = "";
  setPaneLoading(pane, false);
  return true;
}

registerCommentSource({
  count: () => stagedNotes(state.selectedId).length,
  preview: () =>
    stagedNotes(state.selectedId)
      .map((note) =>
        [note.title, note.page, note.quote, note.text]
          .filter(Boolean)
          .join("\n"),
      )
      .join("\n\n"),
  editing: editorHasChanges,
  cancel: cancelSelectionComment,
  discard: () => dropAllComments(state.selectedId),
});

registerPane({
  id: ARTIFACTS_PANE_ID,
  title: "Artifacts",
  icon: ARTIFACTS_ICON,
  finder: {
    kind: "artifact",
    items: () =>
      state.selectedId && state.selectedId !== DRAFT
        ? entry(state.selectedId).list.map((artifact) => ({
            key: artifact.id,
            name: artifact.title || artifact.filename,
            open: () => startArtifactTrail(() => openArtifact(artifact.id)),
          }))
        : [],
  },
  navigate: (element, command) =>
    navigateArtifact(element as ArtifactEl, command),
  available(ctx: PaneContext) {
    if (!ctx.agentId || ctx.agentId === DRAFT) return false;
    const cache = entry(ctx.agentId);
    // Invariant: First view loads the list. Later visits are pure cache hits
    // until a turn, steer, restore, or another explicit mutation invalidates
    // this agent.
    scheduleListRefresh(ctx.agentId);
    if (
      linkedAgent === ctx.agentId ||
      !cache.loaded ||
      !!cache.error ||
      cache.list.length > 0
    )
      return true;
    return cache.invalidated || cache.fetching || cache.pending
      ? undefined
      : false;
  },
  autoOpenGeneration(ctx: PaneContext) {
    if (!ctx.agentId || ctx.agentId === DRAFT) return null;
    const cache = entry(ctx.agentId);
    // Invariant: Never default-open a loading or failed list. The normal pane
    // availability still exposes those states when the operator opens Artifacts
    // explicitly.
    if (!cache.loaded || cache.error) return undefined;
    return artifactGeneration(cache.list);
  },
  leave(element: HTMLElement) {
    const pane = element as ArtifactEl;
    const saved = readArtifactHistory(pane._rs.agentId);
    if (saved?.id === pane._rs.selId && saved?.visit === pane._rs.linkedVisit)
      rememberArtifact(pane, saved.depth, !!readArtifactLink(location.hash));
    pane._rs.revalidationSeq++;
    pane._rs.revalidating = false;
    if (artifactMount.current === pane) {
      cancelSelectionComment(pane);
      artifactMount.current = null;
    }
    if (commentMount.current === pane) commentMount.current = null;
  },
  cache: {
    version: 1,
    key: (ctx) => ctx.agentId,
    keepConnected: true,
    resume(element: HTMLElement, ctx: PaneContext) {
      const pane = element as ArtifactEl;
      if (pane._rs.agentId !== ctx.agentId) return;
      const rs = pane._rs;
      const cache = entry(ctx.agentId);
      if (cache.error) cache.invalidated = true;
      if (rs.failedKey) rs.failedKey = null;
      if (rs.selectedVersion === null) {
        contentCache.invalidateMutable(ctx.agentId);
        rs.shownKey = null;
      }
      if (
        pane.querySelector(".artifact-failed-image") ||
        (!pane.isConnected && pane.querySelector("iframe.artifact-embed-page"))
      )
        rs.shownKey = null;
      if (rs.versionsError) {
        rs.versionsId = null;
        rs.versions = [];
        rs.versionsError = false;
      }
      const sequence = ++rs.revalidationSeq;
      rs.revalidating = true;
      rs.requestSeq++;
      rs.loadingKey = null;
      pane.style.visibility = "hidden";
      setPaneLoading(pane, true);
      void refreshList(ctx.agentId, true).then(() => {
        if (rs.revalidationSeq !== sequence || artifactMount.current !== pane)
          return;
        rs.revalidating = false;
        renderShell(pane);
        if (
          cache.error ||
          rs.contentInfo?.id !== rs.selId ||
          rs.contentInfo?.version !== rs.selectedVersion ||
          !rs.shownKey
        ) {
          rs.contentAbort?.abort();
          rs.contentAbort = null;
          pane.querySelector<HTMLElement>(".report-doc")!.innerHTML = "";
          rs.contentInfo = null;
          rs.shownKey = null;
        }
        pane.style.visibility = "";
        if (!cache.error) void showArtifact(pane);
        setPaneLoading(pane, !!rs.loadingKey);
      });
    },
    dispose(element: HTMLElement) {
      const pane = element as ArtifactEl;
      pane._rs.requestSeq++;
      pane._rs.versionsSeq++;
      pane._rs.contentAbort?.abort();
      pane._rs.contentAbort = null;
      if (artifactMount.current === pane) {
        cancelSelectionComment(pane);
        artifactMount.current = null;
      }
      if (commentMount.current === pane) commentMount.current = null;
    },
  },
  viewState: {
    key: "artifacts.selection",
    storageSlot: 0,
    version: 1,
    retention: "local",
    defaultValue: (): ArtifactPaneViewState => ({ artifactId: null }),
    parse: parseArtifactPaneViewState,
    serialize: parseArtifactPaneViewState,
    capture(element: HTMLElement): ArtifactPaneViewState {
      const rs = (element as ArtifactEl)._rs;
      return {
        artifactId:
          rs.restoredArtifactId === undefined
            ? rs.selId
            : rs.restoredArtifactId,
      };
    },
    restore(element: HTMLElement, _ctx: PaneContext, value: unknown): void {
      const pane = element as ArtifactEl;
      const rs = pane._rs;
      const id = parseArtifactPaneViewState(value).artifactId;
      if (id && id !== rs.selId) {
        rs.contentAbort?.abort();
        rs.shownKey = null;
      }
      rs.restoredArtifactId = id;
      renderShell(pane);
      void showArtifact(pane);
    },
  },
  render(element: HTMLElement, ctx: PaneContext) {
    const pane = element as ArtifactEl;
    pane.renderShell = () => renderShell(pane);
    pane.showArtifact = () => showArtifact(pane);
    pane.innerHTML = `<article class="artifact-view" aria-labelledby="artifact-heading"><div class="artifact-shell"></div><div class="report-doc artifact-doc" tabindex="-1"></div></article><div class="report-comments"></div><div class="doc-review-actions"><div class="report-bar"></div><div class="doc-review-foot"></div></div>`;
    installBoxComments(pane.querySelector<HTMLElement>(".report-doc")!);
    pane._rs = {
      agentId: null,
      browsing: false,
      filter: "",
      selId: null,
      selectedPage: null,
      selectedVersion: null,
      shownKey: null,
      loadingKey: null,
      failedKey: null,
      requestSeq: 0,
      revalidationSeq: 0,
      revalidating: false,
      versionsSeq: 0,
      versionsId: null,
      versions: [],
      versionsLoading: false,
      versionsError: false,
      sending: false,
      sendFailed: false,
      sendSeq: 0,
      restoring: false,
      restoreSeq: 0,
      deleting: false,
      deleteSeq: 0,
      followCurrent: true,
      headVersion: null,
      justRestored: false,
      notice: "",
      noticeError: false,
      contentInfo: null,
      versionMenuOpen: false,
      contentAbort: null,
    };
    artifactMount.current = pane;
    claimComments(pane, commentRendering);
    const changedAgent = retarget(pane, ctx.agentId);
    entry(ctx.agentId).invalidated = true;
    renderShell(pane);
    renderBar(pane);
    // Invariant: A cached success stays request-free across visits. A cached
    // failure gets one retry only on this explicit pane/agent view, never on
    // steady refresh.
    void refreshList(
      ctx.agentId,
      changedAgent && ctx.agentId !== DRAFT && !!entry(ctx.agentId).error,
    );
    // Invariant: The framework immediately applies the pane-declared selection
    // after render. That restore owns the first content request, avoiding a
    // transient request for list[0] when another artifact was remembered.
  },
  refresh(element: HTMLElement, ctx: PaneContext) {
    const pane = element as ArtifactEl;
    artifactMount.current = pane;
    claimComments(pane, commentRendering);
    const changedAgent = retarget(pane, ctx.agentId);
    void refreshList(
      ctx.agentId,
      changedAgent && ctx.agentId !== DRAFT && !!entry(ctx.agentId).error,
    );
    renderShell(pane);
    void showArtifact(pane);
    renderBar(pane);
  },
});
