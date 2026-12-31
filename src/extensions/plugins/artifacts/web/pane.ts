// Artifact pane shell, selection and versions. HTML uses an offline opaque
// sandbox; immutable originals remain downloadable. Linked documents reuse
// conversation history replay with revisions and reading positions; other
// entry points start a fresh trail.
import { exitPresentation } from "./slides/index.js";
import type { Pane } from "recurse/plugin";
import {
  report,
  page as host,
  sharedArtifact,
  DRAFT,
  state,
} from "./services.js";
import { themeGeneration } from "./content-view.js";
type PaneContext = Parameters<NonNullable<Pane["available"]>>[0];
type PaneNavigation = Parameters<NonNullable<Pane["navigate"]>>[1];
import { html, render, nothing } from "lit";
import { unsafeHTML } from "lit/directives/unsafe-html.js";
import { repeat } from "lit/directives/repeat.js";
import {
  DOCUMENT_ICON,
  FILE_DELETE_ICON,
  FILE_DOWNLOAD_ICON,
  BACK_ICON,
  REFRESH_ICON,
  SHARE_ICON,
  focusWhenReady,
  paneItem,
} from "recurse/ui";
import {
  documentEdit,
  changesHeader,
  renderReviewButton,
} from "recurse/document-view";
import { copyArtifactShareLink } from "./share-link.js";
import { readAgentLink, readDocumentLink } from "recurse/api";
import { setArtifactTarget } from "./urls.js";
import { artifactGeneration, artifactFileUrl, versionLabel } from "./model.js";
import {
  artifactOnlyView,
  openFullApp,
  syncArtifactOnlyView,
} from "./only-view.js";
import {
  canEditDoc,
  docMode,
  docNotice,
  editableSlides,
  editingDoc,
} from "./doc-mode.js";
import { artifactComments } from "./thread-actions.js";
import { deleteSelected } from "./version-actions.js";
import { isFullVersion } from "../protocol";
import {
  artifactRestoreListReady,
  parseArtifactPaneViewState,
  restoreArtifactSelection,
  artifactScroller,
  documentInset,
  readArtifactHistory,
  type ArtifactHistory,
} from "./pane-state.js";
import {
  ARTIFACTS_PANE_ID,
  artifactMount,
  contentCache,
  type ArtifactEl,
} from "./artifact-state.js";
import {
  entry,
  LIST_PAGE,
  listFor,
  loadOlder,
  refreshList,
  scheduleListRefresh,
  selectedInfo,
} from "./list-cache.js";
import { refreshArtifact, setNotice, showArtifact } from "./artifact-detail.js";
import { versionMenu } from "./version-menu.js";
import { otherMaker } from "./maker.js";

let linkedAgent: string | null = null;
const pointerQuery = matchMedia("(pointer: coarse)");
// A refresh can see the new pointer mode before the change event protects pending comments.
let coarsePointer = pointerQuery.matches;
export function watchPane(signal: AbortSignal) {
  pointerQuery.addEventListener(
    "change",
    ({ matches }) => {
      coarsePointer = matches;
      const pane = artifactMount.current;
      if (!pane) return;
      const rs = pane._rs;
      if (
        !coarsePointer &&
        (pane.notes.pending().count || rs.restoring || rs.deleting)
      )
        rs.browsing = false;
      renderShell(pane);
    },
    { signal },
  );
  document.addEventListener(
    "mousedown",
    (event) => {
      if (!artifactMount.current?._rs.versionMenuOpen) return;
      const bar = artifactMount.current.controls;
      const menu = bar.querySelector(".artifact-version-menu");
      const button = bar.querySelector(".artifact-version-btn");
      if (
        menu?.contains(event.target as Node) ||
        button?.contains(event.target as Node)
      )
        return;
      artifactMount.current._rs.versionMenuOpen = false;
      renderShell(artifactMount.current);
    },
    { signal },
  );
  document.addEventListener(
    "scroll",
    () => artifactMount.current && fillList(artifactMount.current),
    { signal, capture: true, passive: true },
  );
}

let pendingArtifactOpen: (() => void) | null = null;
let artifactVisit = 0;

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
      rs.followCurrent && pane.notes.pending().count
        ? null
        : rs.selectedVersion,
    followCurrent: rs.followCurrent,
    scrollTop: Math.max(
      0,
      artifactScroller(pane).scrollTop - documentInset(pane),
    ),
  };
  host
    .history()
    .write(
      artifactView,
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
  const editor = artifactMount.current?._rs.editor;
  if (editor && !editor.guard(() => startArtifactTrail(open))) return;
  if (artifactMount.current) {
    if (!artifactMount.current.notes.guard(() => startArtifactTrail(open)))
      return;
    artifactMount.current.notes.stage();
  }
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
    host.history().leave(depth);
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
  const id = readDocumentLink(hash);
  if (id) {
    const saved = readArtifactHistory(state.selectedId);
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
  if (report.defer(() => openArtifact(id, section, returning, page, version)))
    return;
  const current = artifactMount.current;
  if (
    current?._rs.editor &&
    !current._rs.editor.guard(() =>
      openArtifact(id, section, returning, page, version),
    )
  )
    return;
  if (
    current &&
    !current.notes.guard(() =>
      openArtifact(id, section, returning, page, version),
    )
  )
    return;
  if (current) current.notes.stage();
  linkedAgent = state.selectedId;
  const sameArtifact =
    current?._rs.agentId === state.selectedId && current._rs.selId === id;
  const cache = entry(state.selectedId);
  if (!sameArtifact) cache.invalidated = true;
  const visible =
    sameArtifact &&
    current?.getClientRects().length &&
    getComputedStyle(current).visibility === "visible";
  if (!visible && !report.open()) return;
  const pane = artifactMount.current;
  if (!pane) return;
  if (!returning)
    host.history().write(
      {
        agent: state.selectedId,
        id,
        depth: 0,
        visit: nextArtifactVisit(),
        version,
        followCurrent: version === null,
        scrollTop: null,
      } satisfies ArtifactHistory,
      readDocumentLink(location.hash)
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
    pane.notes.draw();
  }
  pane._rs.failedKey = null;
  if (cache.invalidated && !cache.fetching)
    void refreshList(state.selectedId, true);
  renderShell(pane);
  showSelected(pane, sameArtifact);
  syncArtifactOnlyView();
}

export function followArtifactLink(
  link: HTMLAnchorElement,
  event: Pick<MouseEvent, "preventDefault">,
) {
  const href = link.getAttribute("href")!;
  const id = readDocumentLink(href);
  if (!id || (sharedArtifact && id !== sharedArtifact)) return;
  const { page, section, version } = artifactAddress(href);
  const pane = artifactMount.current;
  const fromDocument =
    pane?.contains(link) &&
    !!link.closest(".report-doc, .artifact-page-nav") &&
    !!pane._rs.selId;
  const agent = readAgentLink(href);
  if (agent.present && !(fromDocument && agent.id === state.selectedId)) return;
  event.preventDefault();
  if (pane && (pane._rs.restoring || pane._rs.deleting)) return;
  const retry = () =>
    link.dispatchEvent(
      new MouseEvent("click", { bubbles: true, cancelable: true }),
    );
  const viewer = link.closest<HTMLDialogElement>("dialog.mermaid-viewer");
  if (viewer) {
    // Let the viewer restore the SVG and unwind phone history before navigating.
    viewer.addEventListener("close", retry, { once: true });
    viewer.dispatchEvent(new Event("cancel", { cancelable: true }));
    return;
  }
  if (pane && !pane.notes.guard(retry)) return;
  if (pane) pane.notes.stage();
  if (pane && fromDocument) {
    const rs = pane._rs;
    const depth = readArtifactHistory(state.selectedId)?.depth || 0;
    const sameArtifact = rs.selId === id;
    const samePage =
      sameArtifact &&
      rs.selectedPage === page &&
      (version === null || version === rs.selectedVersion);
    if (!samePage && rs.editor && !rs.editor.guard(retry)) return;
    if (!samePage) rememberArtifact(pane, depth);
    const artifactView: ArtifactHistory = {
      agent: state.selectedId!,
      id,
      depth: samePage ? depth : depth + 1,
      visit: samePage
        ? (rs.linkedVisit ?? nextArtifactVisit())
        : nextArtifactVisit(),
      version:
        version ??
        (sameArtifact && !rs.followCurrent ? rs.selectedVersion : null),
      followCurrent: version === null && (!sameArtifact || rs.followCurrent),
      scrollTop:
        samePage && section === null ? artifactScroller(pane).scrollTop : null,
    };
    if (!samePage)
      host
        .history()
        .write(artifactView, artifactUrl(id, page, section, version), true);
    openArtifact(id, section, artifactView, page);
  } else
    startArtifactTrail(() =>
      openArtifact(id, section, undefined, page, version),
    );
}

const DOWNLOAD_ICON = unsafeHTML(FILE_DOWNLOAD_ICON);
const TRASH_ICON = unsafeHTML(FILE_DELETE_ICON);
function openArtifactVersionMenuPane(): ArtifactEl | null {
  const menu = document.querySelector<HTMLElement>(".artifact-version-menu");
  const pane = menu ? artifactMount.current : null;
  return pane?._rs.versionMenuOpen ? pane : null;
}

function closeArtifactVersionMenuKeyboardLayer(): boolean {
  const pane = openArtifactVersionMenuPane();
  if (!pane) return false;
  pane._rs.versionMenuOpen = false;
  renderShell(pane);
  pane.controls.querySelector<HTMLElement>(".artifact-version-btn")?.focus();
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
  const wanted = rs.linkedArtifactId || rs.restoredArtifactId;
  if (
    wanted &&
    cache.asked !== wanted &&
    !cache.list.some((item) => item.id === wanted)
  ) {
    void refreshList(rs.agentId, true);
    return false;
  }
  const nextId =
    rs.linkedArtifactId ||
    restoreArtifactSelection(
      { artifactId: rs.restoredArtifactId },
      cache.list.map((item) => item.id),
    );
  rs.restoredArtifactId = undefined;
  const saved = readArtifactHistory(rs.agentId);
  let returning = rs.returningVersion;
  if (!returning && saved?.id === nextId && !saved.followCurrent) {
    returning = saved;
    rs.linkedVisit = saved.visit;
  }
  rs.returningVersion = undefined;
  const changed = nextId !== rs.selId;
  rs.selId = nextId;
  const next = selectedInfo(pane);
  // Restore a reviewed revision only on entry, never over an explicit version choice.
  const version =
    returning?.version ?? pane.notes.pending().version ?? next?.version ?? null;
  if (!changed && !returning && rs.contentInfo) return true;
  rs.followCurrent = returning?.followCurrent ?? true;
  if (!changed && rs.selectedVersion === version) return true;
  rs.compareFrom = undefined;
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
      if (doc && !doc.contains(document.activeElement))
        focusWhenReady(pane, doc, !rs.loadingKey && !!rs.shownKey);
    }
  });
}

function resetContent(pane: ArtifactEl): void {
  const rs = pane._rs;
  rs.compareFrom = undefined;
  rs.contentAbort?.abort();
  rs.contentAbort = null;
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
  if (rs.restoring || rs.deleting) return false;
  if (
    !fresh &&
    rs.editor &&
    !rs.editor.guard(() => selectArtifact(pane, id, focus, false))
  )
    return false;
  if (!pane.notes.guard(() => selectArtifact(pane, id, focus, false)))
    return false;
  pane.notes.stage();
  if (fresh) {
    startArtifactTrail(() => selectArtifact(pane, id, focus, false));
    return true;
  }
  rs.browsing = false;
  rs.restoredArtifactId = undefined;
  rs.returningVersion = undefined;
  rs.linkedArtifactId = undefined;
  rs.linkedSection = undefined;
  rs.linkedScrollTop = undefined;
  rs.linkedDepth = 0;
  if (rs.selId === id && rs.followCurrent && !rs.selectedPage) {
    rememberArtifact(pane, 0, !!readDocumentLink(location.hash));
    renderShell(pane);
    showSelected(pane, focus);
    pane.notes.draw();
    return true;
  }
  resetContent(pane);
  rs.selectedPage = null;
  rs.selId = id;
  const next = selectedInfo(pane);
  rs.selectedVersion = pane.notes.pending().version ?? next?.version ?? null;
  rs.followCurrent = true;
  rs.headVersion = next?.version || null;
  rs.versionsId = null;
  rs.versions = [];
  rs.versionMenuOpen = false;
  rememberArtifact(pane, 0, !!readDocumentLink(location.hash));
  renderShell(pane);
  showSelected(pane, focus);
  return true;
}

function selectVersion(pane: ArtifactEl, version: string, focus = false): void {
  const rs = pane._rs;
  if (version === rs.selectedVersion || rs.restoring || rs.deleting) return;
  if (rs.editor && !rs.editor.guard(() => selectVersion(pane, version, focus)))
    return;
  if (!pane.notes.guard(() => selectVersion(pane, version, focus))) return;
  pane.notes.stage();
  resetContent(pane);
  rs.selectedVersion = version;
  rs.followCurrent = version === selectedInfo(pane)?.version;
  const saved = readArtifactHistory(rs.agentId);
  if (saved?.id === rs.selId && readDocumentLink(location.hash) === rs.selId)
    rememberArtifact(pane, saved?.depth ?? 0);
  renderShell(pane);
  showSelected(pane, focus);
}

function browseArtifacts(pane: ArtifactEl, filter = false): void {
  const rs = pane._rs;
  if (coarsePointer || rs.restoring || rs.deleting) return;
  if (!rs.browsing) {
    if (!pane.notes.guard(() => browseArtifacts(pane, filter))) return;
    pane.notes.stage();
  }
  rs.browsing = true;
  rs.versionMenuOpen = false;
  pane.notes.draw();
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
  const browsing = rs.browsing && !coarsePointer;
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
    void host.copyText(new URL(href, location.href).href).then((copied) => {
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

function displayedVersion({ _rs: rs }: ArtifactEl): string | null {
  return rs.shownKey &&
    !rs.loadingKey &&
    !rs.failedKey &&
    !rs.editor?.dirty &&
    rs.contentInfo?.id === rs.selId &&
    rs.contentInfo?.version === rs.selectedVersion &&
    isFullVersion(rs.selectedVersion)
    ? rs.selectedVersion
    : null;
}

async function copyArtifactLink(
  pane: ArtifactEl,
  button: HTMLButtonElement,
): Promise<void> {
  const { agentId, selId, selectedPage } = pane._rs;
  const version = displayedVersion(pane);
  if (!agentId || !selId || !version) return;
  const notice = pane.controls.querySelector<HTMLElement>(
    ".artifact-copy-status",
  )!;
  const info = listFor(agentId).find((item) => item.id === selId);
  const maker = otherMaker(agentId, info);
  await copyArtifactShareLink(notice, {
    agent: maker && !maker.deleted ? maker.id : agentId,
    shareable: !maker?.deleted,
    artifact: selId,
    version,
    title: info?.title ?? "",
    page: selectedPage,
    section: artifactSection(selId, selectedPage),
  });
  if (button.isConnected && document.activeElement === document.body)
    button.focus({ preventScroll: true });
}

function makerText(
  maker: NonNullable<ReturnType<typeof otherMaker>>,
  app: boolean,
  agentId: string,
): string {
  if (!maker.deleted)
    return `From ${maker.title}. ${app ? "Messages" : "Comments"} go to that agent.`;
  return app
    ? "From a deleted agent. This App can’t send messages."
    : `From a deleted agent. Comments go to ${host.agent(agentId)?.title || "this agent"}.`;
}

function renderShell(pane: ArtifactEl): void {
  const rs = pane._rs,
    cache = rs.agentId ? entry(rs.agentId) : null;
  const list = listFor(rs.agentId);
  const browsing = rs.browsing && !coarsePointer;
  pane.classList.toggle("artifact-browsing", browsing);
  const filtered = list.filter((item) =>
    item.title.toLowerCase().includes(rs.filter.trim().toLowerCase()),
  );
  const selectionReady = applyRestoredArtifactSelection(pane);
  const holding = pane.notes.pending().count > 0;
  if (
    selectionReady &&
    !rs.linkedArtifactId &&
    !holding &&
    !list.some((item) => item.id === rs.selId)
  ) {
    rs.contentAbort?.abort();
    rs.compareFrom = undefined;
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
    const keepContent = rs.editor
      ? editingDoc(pane, currentInfo) || editableSlides(pane, currentInfo)
      : rs.switchDoc && canEditDoc(pane, currentInfo);
    if (!keepContent) {
      rs.contentAbort?.abort();
      rs.contentInfo = null;
    }
    rs.selectedVersion = currentInfo.version;
    rs.shownKey = null;
    rs.loadingKey = null;
  }
  const info =
    rs.contentInfo &&
    rs.contentInfo.id === currentInfo?.id &&
    rs.contentInfo.version === rs.selectedVersion
      ? rs.contentInfo
      : currentInfo;
  const maker = otherMaker(rs.agentId, currentInfo);
  const versions = rs.versionsId === currentInfo?.id ? rs.versions : [];
  const changes =
    !browsing && rs.changes && rs.contentInfo?.version === rs.changes.version
      ? rs.changes
      : null;
  const onArtifact = (event: Event) => {
    const picker = event.target as HTMLSelectElement;
    const { value } = picker;
    if (!value || !selectArtifact(pane, value)) picker.value = rs.selId || "";
    if (!value) browseArtifacts(pane);
  };
  const compare = (since?: string) => {
    if (rs.editor && !rs.editor.guard(() => compare(since))) return;
    if (!pane.notes.guard(() => compare(since))) return;
    pane.notes.stage();
    resetContent(pane);
    rs.compareFrom = since;
    renderShell(pane);
    showSelected(pane, true);
  };
  const history =
    !sharedArtifact && currentInfo?.version
      ? versionMenu(pane, currentInfo, versions, {
          title: info!.title,
          powerbar: () => pane.controls,
          select: (version) => selectVersion(pane, version),
          compare,
          close: closeArtifactVersionMenuKeyboardLayer,
        })
      : null;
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
  const unsaved =
    missingSelection && !!cache?.unsaved && cache.asked === rs.linkedArtifactId;
  const noticeText = coldList
    ? "Loading artifacts…"
    : cache?.error ||
      (missingSelection
        ? holding
          ? "Artifact not found. Your unsent comments are still here."
          : unsaved
            ? "Nothing here yet. It appears once the agent saves it."
            : "Artifact not found. Check the link or ask for a new one."
        : holding &&
            rs.followCurrent &&
            rs.selectedVersion !== currentInfo?.version
          ? "Newer content is available. It loads after comments are sent or discarded."
          : rs.notice);
  const loading = !!rs.loadingKey && !rs.editor;
  pane.querySelector<HTMLElement>(".report-doc")!.inert =
    loading && !!rs.switchDoc;
  pane.draw.loading(coldList || (loading && !rs.switchDoc) || rs.revalidating);
  pane.controls = pane.draw.controls(
    html`${currentInfo && !browsing
      ? html`<div class="artifact-header">
          <button
            class="artifact-icon-btn artifact-browse-btn"
            type="button"
            aria-label="All artifacts"
            title="All artifacts"
            ?disabled=${rs.restoring || rs.deleting}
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
            ?disabled=${list.length < 2 || rs.restoring || rs.deleting}
          >
            ${list.map(
              (item) =>
                html`<option value=${item.id} .selected=${item.id === rs.selId}>
                  ${item.title}
                </option>`,
            )}
            ${cache?.more && !coarsePointer
              ? html`<option value="">All artifacts</option>`
              : nothing}
          </select>
          ${info?.status === "error"
            ? html`<span class="artifact-flag error" role="status">Error</span>`
            : nothing}
          ${rs.slideControls ?? nothing}
          <div class="artifact-actions">
            <button
              type="button"
              class="artifact-icon-btn artifact-refresh-btn"
              aria-label="Refresh artifact"
              title="Refresh artifact"
              ?disabled=${!!rs.loadingKey || rs.restoring || rs.deleting}
              @click=${function refresh() {
                if (!pane.notes.guard(refresh)) return;
                pane.notes.stage();
                void refreshArtifact(pane);
              }}
            >
              ${unsafeHTML(REFRESH_ICON)}
            </button>
            ${!sharedArtifact && isFullVersion(currentInfo.version)
              ? html`<button
                  type="button"
                  class="artifact-icon-btn artifact-delete-btn"
                  @click=${() => void deleteSelected(pane)}
                  ?disabled=${rs.restoring || rs.deleting}
                  aria-label="Delete artifact"
                  title="Delete artifact"
                >
                  ${TRASH_ICON}
                </button>`
              : nothing}
            ${history?.button}
            <button
              type="button"
              class="artifact-icon-btn artifact-copy-btn"
              aria-label="Copy link"
              ?disabled=${!displayedVersion(pane)}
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
            ${artifactOnlyView() && !sharedArtifact
              ? html`<button
                  type="button"
                  class="btn sm artifact-open-app"
                  @click=${() => {
                    openFullApp();
                    renderShell(pane);
                    void showArtifact(pane);
                  }}
                >
                  Show conversation
                </button>`
              : nothing}
          </div>
          <div
            class="menu menu-note artifact-copy-status"
            role="status"
            hidden
          ></div>
          ${history?.menu}
        </div>`
      : nothing}`,
    !!currentInfo && !browsing,
  );
  render(
    html`<h2 id="artifact-heading" class="sr-only">
        ${info ? info.title : "Artifacts"}
      </h2>
      ${!browsing && rs.selectedPage && currentInfo && rs.agentId
        ? html`<nav class="artifact-page-nav" aria-label="Doc pages">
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
        class=${`artifact-notice ${noticeText ? "on" : ""} ${cache?.error || (missingSelection && !unsaved) || rs.noticeError ? "error" : ""}`}
        role="status"
        aria-live="polite"
      >
        ${noticeText}
      </div>
      ${sharedArtifact && currentInfo?.version
        ? html`<div class="artifact-notice on">
            Shared version from
            ${new Date(currentInfo.updated_at).toLocaleString()} ·
            ${currentInfo.version.slice(0, 8)}
          </div>`
        : nothing}
      ${maker && !browsing
        ? html`<div class="artifact-notice on artifact-maker">
            ${makerText(maker, currentInfo!.format === "html", rs.agentId!)}
          </div>`
        : nothing}
      ${!browsing
        ? rs.compareFrom
          ? html`<div class="doc-mode">
              <span role="status">Read-only comparison</span
              ><button class="btn sm" @click=${() => compare()}>
                Back to reading
              </button>
            </div>`
          : docNotice(pane, currentInfo)
        : nothing}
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
            ${cache?.loaded && !filtered.length && !cache.more
              ? html`<p role="status">
                  ${rs.filter.trim()
                    ? "No matching Artifacts."
                    : "No Artifacts. Ask an agent to create a Doc, Slides or an App."}
                </p>`
              : nothing}
          </div>`
        : nothing}`,
    pane.querySelector<HTMLElement>(".artifact-shell")!,
  );
  // A reused pane can lose its document before the next list read completes.
  if (!rs.contentInfo) pane.notes.loading();
  renderReviewButton(pane, changes ? pane.querySelector(".report-doc") : null);
  render(
    !browsing &&
      currentInfo &&
      rs.switchDoc &&
      canEditDoc(pane, currentInfo) &&
      !changes
      ? documentEdit(
          !!rs.editor,
          rs.switchDoc,
          rs.switchingDoc || rs.editRequested,
          docMode(pane),
        )
      : nothing,
    pane.querySelector<HTMLElement>(".doc-edit-action")!,
  );
  fillList(pane);
}

/** Load older Artifacts near the end of the list, or at once on a touch screen, whose menu can't grow while open. */
function fillList(pane: ArtifactEl): void {
  const { agentId, browsing } = pane._rs;
  const cache = agentId && entry(agentId);
  if (!cache || !cache.more) return;
  const nearEnd = () => {
    const { scrollHeight, scrollTop, clientHeight } = artifactScroller(pane);
    return scrollHeight - scrollTop < clientHeight * 2;
  };
  if (coarsePointer || cache.olderStale || (browsing && nearEnd()))
    void loadOlder(agentId);
}

function retarget(pane: ArtifactEl, agentId: string): boolean {
  const rs = pane._rs;
  if (rs.agentId === agentId) return false;
  pane.notes.stage();
  rs.agentId = agentId;
  rs.compareFrom = undefined;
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
  pane.draw.loading(false);
  return true;
}

const livePreview = (pane: ArtifactEl) =>
  pane.querySelector<HTMLIFrameElement>("iframe.artifact-embed-page")
    ?.contentWindow;
const keptFrames = new WeakMap<ArtifactEl, Window | null | undefined>();
function resume(element: HTMLElement, ctx: PaneContext) {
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
    livePreview(pane) !== keptFrames.get(pane)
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
  pane.draw.loading(true);
  void refreshList(ctx.agentId, true).then(() => {
    if (rs.revalidationSeq !== sequence || artifactMount.current !== pane)
      return;
    rs.revalidating = false;
    renderShell(pane);
    if (
      !rs.editor?.dirty &&
      (cache.error ||
        rs.contentInfo?.id !== rs.selId ||
        rs.contentInfo?.version !== rs.selectedVersion ||
        !rs.shownKey)
    ) {
      rs.contentAbort?.abort();
      rs.contentAbort = null;
      pane.querySelector<HTMLElement>(".report-doc")!.innerHTML = "";
      rs.contentInfo = null;
      rs.shownKey = null;
      pane.notes.draw();
    }
    pane.style.visibility = "";
    if (!cache.error) void showArtifact(pane);
    pane.draw.loading(!!rs.loadingKey && !rs.editor);
  });
}
function dispose(element: HTMLElement) {
  const pane = element as ArtifactEl;
  pane._rs.requestSeq++;
  pane._rs.versionsSeq++;
  pane._rs.contentAbort?.abort();
  pane._rs.contentAbort = null;
  if (artifactMount.current === pane) artifactMount.current = null;
  pane.notes.detach();
}
export const artifactsPane: Pane = {
  id: ARTIFACTS_PANE_ID,
  order: 1,
  title: "Artifacts",
  icon: DOCUMENT_ICON,
  kind: "artifact",
  find: () =>
    state.selectedId && state.selectedId !== DRAFT
      ? entry(state.selectedId).list.map((artifact) => ({
          key: artifact.id,
          name: artifact.title || artifact.filename,
          open: () => startArtifactTrail(() => openArtifact(artifact.id)),
        }))
      : [],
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
      (!cache.loaded &&
        (!host.history().phone || !!host.agent(ctx.agentId)?.revision)) ||
      !!cache.error ||
      cache.list.length > 0
    )
      return true;
    return cache.invalidated || cache.fetching || cache.pending
      ? undefined
      : false;
  },
  notifyOnly: true,
  newest(ctx) {
    if (!ctx.agentId || ctx.agentId === DRAFT) return null;
    const cache = entry(ctx.agentId);
    // Invariant: Never default-open a loading or failed list. The normal pane
    // availability still exposes those states when the user opens Artifacts
    // explicitly.
    if (!cache.loaded || cache.error) return undefined;
    return artifactGeneration(
      // Loading older ones is not news.
      cache.list
        .filter((item) => !otherMaker(ctx.agentId, item))
        .slice(0, LIST_PAGE),
    );
  },
  guardClose(element, retry, updating) {
    return (element as ArtifactEl)._rs.editor?.guard(retry, updating) ?? true;
  },
  leave(element: HTMLElement) {
    exitPresentation(element);
    const pane = element as ArtifactEl;
    keptFrames.set(pane, livePreview(pane));
    pane._rs.editor?.flush();
    pane._rs.linkedLayout?.disconnect();
    const saved = readArtifactHistory(pane._rs.agentId);
    if (
      saved?.id === pane._rs.selId &&
      saved?.visit === pane._rs.linkedVisit &&
      artifactScroller(pane).clientHeight
    )
      rememberArtifact(pane, saved.depth, !!readDocumentLink(location.hash));
    pane._rs.revalidationSeq++;
    pane._rs.revalidating = false;
    if (artifactMount.current === pane) artifactMount.current = null;
    pane.notes.detach();
  },
  keep: (ctx) => ctx.agentId + ":" + themeGeneration,
  remember: {
    version: 1,
    persist: true,
    save(element: HTMLElement) {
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
  render(element, ctx) {
    const pane = element as ArtifactEl;
    pane.draw = ctx;
    ctx.signal.addEventListener("abort", () => dispose(pane), { once: true });
    pane.renderShell = () => renderShell(pane);
    pane.showArtifact = () => showArtifact(pane);
    pane.innerHTML = `<article class="artifact-view" aria-labelledby="artifact-heading"><div class="artifact-shell"></div><div class="report-doc artifact-doc" tabindex="-1"></div></article><div class="report-comments"></div><div class="doc-review-actions"><div class="report-bar"></div><div class="doc-review-foot"></div><div class="doc-edit-action"></div></div>`;
    pane.addEventListener("doc-view-change", () => {
      pane.renderShell();
      pane.notes.draw({ anchor: pane._rs.selId, pruneStale: true });
    });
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
    pane.notes = artifactComments(pane);
    const changedAgent = retarget(pane, ctx.agentId);
    entry(ctx.agentId).invalidated = true;
    renderShell(pane);
    pane.notes.bar();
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
  refresh(element, ctx) {
    const pane = element as ArtifactEl;
    pane.draw = ctx;
    if (ctx.resumed) resume(element, ctx);
    artifactMount.current = pane;
    pane.notes.attach();
    const changedAgent = retarget(pane, ctx.agentId);
    void refreshList(
      ctx.agentId,
      changedAgent && ctx.agentId !== DRAFT && !!entry(ctx.agentId).error,
    );
    renderShell(pane);
    void showArtifact(pane);
    pane.notes.bar();
  },
};
