// Restoring and deleting the version selected in the Artifact pane.
import { page as viewer, backendFor } from "./services.js";
import { parseConversationId } from "recurse/api";
import { artifactDeleteUrl, artifactRestoreUrl } from "./model.js";
import {
  entry,
  errorText,
  failureText,
  refreshList,
  selectedInfo,
} from "./list-cache.js";
import { isFullVersion } from "../protocol";
import { contentCache, setNotice, type ArtifactEl } from "./artifact-state.js";

export async function restoreSelected(pane: ArtifactEl): Promise<void> {
  const rs = pane._rs,
    info = selectedInfo(pane),
    version = rs.selectedVersion;
  if (
    !info ||
    !version ||
    !info.version ||
    version === info.version ||
    rs.restoring ||
    !rs.agentId
  )
    return;
  if (
    !(await viewer.confirm({
      title: `Restore ${version.slice(0, 8)} as a new version of “${info.title}”?`,
      keep: "Cancel",
      confirm: "Restore",
    })) ||
    // List refreshes replace info objects while the dialog is open; compare
    // the selection by id and version, never by object identity.
    selectedInfo(pane)?.id !== info.id ||
    selectedInfo(pane)?.version !== info.version ||
    rs.selectedVersion !== version ||
    rs.restoring ||
    !rs.agentId
  )
    return;
  const requestedAgent = rs.agentId,
    requestedId = info.id,
    expectedVersion = info.version;
  const request = ++rs.restoreSeq;
  const currentRequest = () =>
    rs.restoreSeq === request &&
    rs.agentId === requestedAgent &&
    rs.selId === requestedId;
  rs.restoring = true;
  pane.renderShell();
  setNotice(pane, "Restoring selected version…", false);
  try {
    const response = await backendFor(requestedAgent).fetch(
      artifactRestoreUrl(requestedId),
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          agent: parseConversationId(requestedAgent).cid,
          version,
          expected_version: expectedVersion,
        }),
      },
      { timeoutMs: 60_000 },
    );
    if (!currentRequest()) return;
    if (!response.ok)
      throw new Error(
        await failureText("Couldn’t restore this version", response),
      );
    rs.notice = "Restored as a new version";
    rs.noticeError = false;
    rs.versionMenuOpen = false;
    rs.versionsId = null;
    rs.versions = [];
    rs.contentAbort?.abort();
    rs.selectedVersion = null;
    rs.followCurrent = true;
    rs.headVersion = null;
    rs.justRestored = true;
    rs.shownKey = null;
    rs.loadingKey = null;
    rs.failedKey = null;
    rs.contentInfo = null;
    await refreshList(requestedAgent, true);
    if (!currentRequest()) return;
    const current = selectedInfo(pane);
    rs.selectedVersion = current?.version || null;
    rs.headVersion = current?.version || null;
    pane.renderShell();
    void pane.showArtifact();
  } catch (err) {
    if (currentRequest())
      setNotice(
        pane,
        err instanceof Error && err.message
          ? err.message
          : "Couldn’t restore this version",
        true,
      );
  } finally {
    if (currentRequest()) {
      rs.restoring = false;
      pane.renderShell();
    }
  }
}

export async function deleteSelected(pane: ArtifactEl): Promise<void> {
  const rs = pane._rs,
    info = selectedInfo(pane),
    expectedVersion = info?.version;
  if (
    !info ||
    !isFullVersion(expectedVersion) ||
    rs.deleting ||
    rs.restoring ||
    !rs.agentId
  )
    return;
  if (
    !(await viewer.confirm({
      title: pane.notes.pending().editing
        ? `Discard your comment edit and delete every version of “${info.title}”?`
        : `Delete every version of “${info.title}”?`,
      keep: "Cancel",
      confirm: "Delete",
    })) ||
    // List refreshes replace info objects while the dialog is open; compare
    // the selection by id and version, never by object identity.
    selectedInfo(pane)?.id !== info.id ||
    selectedInfo(pane)?.version !== expectedVersion ||
    rs.deleting ||
    rs.restoring ||
    !rs.agentId
  )
    return;
  const requestedAgent = rs.agentId,
    requestedId = info.id;
  const request = ++rs.deleteSeq;
  const ownsRequest = () =>
    rs.deleteSeq === request && rs.agentId === requestedAgent;
  const currentRequest = () => ownsRequest() && rs.selId === requestedId;
  rs.deleting = true;
  rs.versionMenuOpen = false;
  pane.notes.cancel();
  setNotice(pane, `Deleting “${info.title}”…`, false);
  pane.notes.draw();
  try {
    const response = await backendFor(requestedAgent).fetch(
      artifactDeleteUrl(requestedId),
      {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          agent: parseConversationId(requestedAgent).cid,
          expected_version: expectedVersion,
        }),
      },
      { timeoutMs: 60_000 },
    );
    if (!response.ok) {
      if (!currentRequest()) return;
      let detail = "";
      try {
        const payload = (await response.json()) as { detail?: unknown };
        if (typeof payload.detail === "string") detail = payload.detail;
      } catch {}
      if (response.status === 409) {
        await refreshList(requestedAgent, true);
        if (!currentRequest()) return;
        rs.requestSeq++;
        rs.loadingKey = null;
        rs.shownKey = null;
        rs.failedKey = null;
        await pane.showArtifact();
        if (!currentRequest()) return;
      }
      throw new Error(
        detail || errorText("Couldn’t delete this Artifact", response),
      );
    }

    contentCache.invalidateArtifact(requestedAgent, requestedId);
    const cache = entry(requestedAgent);
    cache.list = cache.list.filter((item) => item.id !== requestedId);
    if (!currentRequest()) {
      await refreshList(requestedAgent, true);
      return;
    }
    pane.notes.clearMarks();
    rs.requestSeq++;
    rs.versionsSeq++;
    rs.restoreSeq++;
    rs.linkedArtifactId = undefined;
    rs.selId = cache.list[0]?.id || null;
    rs.selectedPage = null;
    const next = selectedInfo(pane);
    rs.selectedVersion = next?.version || null;
    rs.followCurrent = true;
    rs.headVersion = next?.version || null;
    rs.contentInfo = null;
    rs.shownKey = null;
    rs.loadingKey = null;
    rs.failedKey = null;
    rs.versionsId = null;
    rs.versions = [];
    rs.versionsLoading = false;
    rs.versionsError = false;
    rs.contentAbort?.abort();
    rs.contentAbort = null;
    pane.querySelector<HTMLElement>(".report-doc")!.innerHTML = "";
    pane.notes.draw();
    await refreshList(requestedAgent, true);
    if (!ownsRequest()) return;
    rs.deleting = false;
    setNotice(pane, `Deleted “${info.title}”`, false);
    void pane.showArtifact();
    // Invariant: Focus the pane title, never a powerbar control. Loading the
    // next Artifact makes the controls inert, and a late list reply can
    // disable the picker, so either would leave keyboard focus on nothing.
    pane
      .closest<HTMLElement>(".pane-col")
      ?.querySelector<HTMLElement>(".pane-title")
      ?.focus();
  } catch (err) {
    if (currentRequest()) {
      setNotice(
        pane,
        err instanceof Error && err.message
          ? err.message
          : "Couldn’t delete this Artifact",
        true,
      );
      requestAnimationFrame(() =>
        pane.controls
          .querySelector<HTMLElement>(".artifact-delete-btn")
          ?.focus(),
      );
    }
  } finally {
    if (ownsRequest()) {
      rs.deleting = false;
      pane.renderShell();
      pane.notes.draw();
    }
  }
}
