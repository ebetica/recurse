// Artifacts-pane list cache. This module owns fetching and invalidating the
// per-agent artifact list, including the stale-selection retry and the
// out-of-band rediscovery bound. Closed-list completion updates availability
// for the visible selected conversation without waiting for its next poll.
import {
  page as viewer,
  report,
  PAGE_READ,
  sharedArtifact,
  apiPath,
  backendFor,
  DRAFT,
  state,
} from "./services.js";
import { parseConversationId } from "recurse/api";
import {
  type ArtifactInfo,
  artifactListUrl,
  normalizeArtifactList,
} from "./model.js";
import {
  artifactViewSnapshot,
  shouldPreserveArtifactView,
  stableArtifactView,
} from "./pane-state.js";
import { reviewedVersion } from "recurse/document-view";
import {
  artifactMount,
  caches,
  contentCache,
  type ArtifactEl,
  type ListCache,
} from "./artifact-state.js";
import { commentKey } from "recurse/comments";
import { otherMaker } from "./maker.js";

const MAX_LIST_CACHES = 64;
/** How many Artifacts a list read without a limit answers. */
export const LIST_PAGE = 100;
const LIST_STALE_MS = 15_000;

function abortReads(cache: ListCache): void {
  for (const read of cache.reads) read.abort();
}

function evictListCache(agentId: string, cache: ListCache): void {
  if (caches.get(agentId) !== cache) return;
  caches.delete(agentId);
  abortReads(cache);
}

export function entry(agentId: string): ListCache {
  let value = caches.get(agentId);
  if (value) {
    caches.delete(agentId);
    caches.set(agentId, value);
    return value;
  }
  value = {
    list: [],
    fetching: false,
    invalidated: true,
    pending: null,
    reads: new Set(),
    loaded: false,
    error: null,
    limit: LIST_PAGE,
    newest: "",
    more: false,
    olderStale: false,
    readingOlder: false,
    selectionStale: false,
    readAt: 0,
  };
  caches.set(agentId, value);
  for (const [id, candidate] of caches) {
    if (caches.size <= MAX_LIST_CACHES) break;
    if (id !== agentId && !candidate.pending) evictListCache(id, candidate);
  }
  while (caches.size > MAX_LIST_CACHES) {
    const oldest = caches.keys().next().value as string | undefined;
    if (oldest === undefined || oldest === agentId) break;
    evictListCache(oldest, caches.get(oldest)!);
  }
  return value;
}
export function listFor(agentId: string | null): ArtifactInfo[] {
  return agentId ? entry(agentId).list : [];
}
export function selectedInfo(pane: ArtifactEl): ArtifactInfo | null {
  return (
    listFor(pane._rs.agentId).find((item) => item.id === pane._rs.selId) || null
  );
}
export function errorText(prefix: string, response?: Response): string {
  return response ? `${prefix} (${response.status})` : prefix;
}

/** The server's own sentence for a 503 (such as "Install git to use
 * Artifacts."), else errorText. */
export async function failureText(
  prefix: string,
  response: Response,
): Promise<string> {
  if (response.status === 503) {
    const detail = (await response.json().catch(() => null))?.detail;
    if (typeof detail === "string") return detail;
  }
  return errorText(prefix, response);
}

/** The Artifact the pane is showing or opening for this agent. */
function wantedId(agentId: string): string | null {
  const rs = artifactMount.current?._rs;
  if (rs?.agentId !== agentId) return null;
  return rs.linkedArtifactId ?? rs.restoredArtifactId ?? rs.selId;
}

function setList(cache: ListCache, agentId: string, next: ArtifactInfo[]) {
  cache.list = next;
  cache.loaded = true;
  // Spec: What a list read finds counts as reviewed when first seen.
  for (const item of next)
    if (item.version)
      reviewedVersion(commentKey(agentId, item.id)!, item.version);
}

/** Read a list twice as long, whole, so a change since the last read can't
 * drop or repeat a row. refreshList never waits for it and its answer wins. */
export async function loadOlder(agentId: string): Promise<void> {
  const cache = entry(agentId);
  if (
    !cache.more ||
    cache.readingOlder ||
    cache.pending ||
    cache.invalidated ||
    cache.error
  )
    return;
  const { newest } = cache;
  const limit = cache.olderStale ? cache.limit : cache.limit * 2;
  const selected = wantedId(agentId);
  cache.readingOlder = true;
  const controller = new AbortController();
  cache.reads.add(controller);
  try {
    const response = await backendFor(agentId).fetch(
      artifactListUrl(agentId, selected, limit),
      { signal: controller.signal },
    );
    if (!response.ok) throw new Error();
    const result = (await response.json()) as { more?: number };
    controller.signal.throwIfAborted();
    if (
      cache.newest !== newest ||
      cache.pending ||
      cache.invalidated ||
      wantedId(agentId) !== selected
    )
      return;
    const next = normalizeArtifactList(result);
    const shown = (item: ArtifactInfo) => item.id === selected;
    // refreshList knows a deleted Artifact from one the reply briefly omits.
    if (cache.list.some(shown) && !next.some(shown))
      return scheduleListRefresh(agentId, true);
    setList(cache, agentId, next);
    cache.limit = limit;
    cache.more = !!result.more;
    cache.olderStale = false;
  } catch {
    if (!controller.signal.aborted)
      cache.error = "Couldn’t load older Artifacts";
  } finally {
    cache.reads.delete(controller);
    cache.readingOlder = false;
    if (artifactMount.current?._rs.agentId === agentId)
      artifactMount.current.renderShell();
  }
}

export async function refreshList(
  agentId: string,
  invalidate = false,
  signal?: AbortSignal,
): Promise<void> {
  if (!agentId || agentId === DRAFT) return;
  const cache = entry(agentId);
  if (invalidate) cache.invalidated = true;
  if (cache.pending) {
    await cache.pending;
    if (cache.invalidated && !signal?.aborted)
      await refreshList(agentId, false, signal);
    return;
  }
  if (!cache.invalidated && !cache.selectionStale) return;
  cache.invalidated = false;
  cache.selectionStale = false;
  cache.fetching = true;
  cache.error = null;
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (signal?.aborted) abort();
  else signal?.addEventListener("abort", abort, { once: true });
  cache.reads.add(controller);
  const preserveBeforeFetch =
    !artifactMount.current?._rs.revalidating &&
    stableArtifactView(artifactMount.current?._rs ?? null, agentId);
  if (artifactMount.current?._rs.agentId === agentId && !preserveBeforeFetch)
    artifactMount.current.renderShell();
  const pending = (async () => {
    try {
      // Opening the pane starts this read just before it names the Artifact.
      await Promise.resolve();
      const selected = wantedId(agentId);
      cache.asked = selected;
      const response = await backendFor(agentId).fetch(
        artifactListUrl(agentId, selected),
        { signal: controller.signal },
        PAGE_READ,
      );
      if (!response.ok)
        throw new Error(errorText("Couldn’t load artifacts", response));
      const result = (await response.json()) as {
        deleted_selected?: unknown;
        unsaved_selected?: string;
        more?: number;
      } | null;
      // The body is already buffered, so an abort does not stop reading it.
      controller.signal.throwIfAborted();
      const next = normalizeArtifactList(result);
      cache.unsaved = result?.unsaved_selected ?? null;
      const deleted =
        selected && result?.deleted_selected === selected ? selected : null;
      if (deleted) {
        contentCache.invalidateArtifact(agentId, deleted);
        const pane = artifactMount.current;
        if (pane?._rs.agentId === agentId && pane._rs.selId === deleted)
          pane.notes.stage();
      }
      const preserve =
        artifactMount.current?._rs.agentId === agentId &&
        artifactMount.current._rs.selId !== deleted &&
        !artifactMount.current._rs.revalidating &&
        shouldPreserveArtifactView(
          artifactViewSnapshot(artifactMount.current._rs, agentId),
          next.map((item) => item.id),
        );
      if (preserve) {
        // Invariant: Keep the old list authoritative for rendering. The
        // response may be a transient pre-publication snapshot; a later pane
        // poll retries it.
        cache.selectionStale = true;
      } else {
        const own = next.filter((item) => !otherMaker(agentId, item));
        const newest = JSON.stringify([result?.more, own.slice(0, LIST_PAGE)]);
        const same = newest === cache.newest;
        cache.newest = newest;
        if (!same) {
          cache.more = !!result?.more;
          cache.olderStale = cache.more && cache.limit > LIST_PAGE;
        }
        // Older rows stay, and are read again only once the newest changed.
        const kept = cache.list.filter(
          (item) =>
            result?.more &&
            cache.limit > LIST_PAGE &&
            (item.id !== selected || next.some((row) => row.id === selected)) &&
            !otherMaker(agentId, item),
        );
        // A Map keeps an id's first place and last value.
        const rows = [...(same ? [] : next), ...kept, ...next];
        setList(cache, agentId, [
          ...new Map(rows.map((item) => [item.id, item])).values(),
        ]);
      }
    } catch (err) {
      // Invariant: An abandoned background probe learned nothing. Leave this
      // agent re-fetchable instead of reporting a failure the reader never hit.
      if (signal?.aborted) {
        cache.invalidated = true;
        return;
      }
      if (controller.signal.aborted) return;
      cache.loaded = true;
      cache.error =
        err instanceof Error && err.message
          ? err.message
          : "Couldn’t load artifacts";
    } finally {
      signal?.removeEventListener("abort", abort);
      cache.fetching = false;
      cache.pending = null;
      cache.readAt = Date.now();
      cache.reads.delete(controller);
      if (
        artifactMount.current?._rs.agentId === agentId &&
        !cache.selectionStale
      ) {
        artifactMount.current.renderShell();
        void artifactMount.current.showArtifact();
      }
      if (
        !controller.signal.aborted &&
        artifactMount.current?._rs.agentId !== agentId &&
        state.selectedId === agentId &&
        !document.hidden &&
        !viewer.history().list
      )
        report.refresh();
    }
  })();
  cache.pending = pending;
  await pending;
  if (cache.invalidated && !signal?.aborted)
    await refreshList(agentId, false, signal);
}

/** Select the version an editor saved, so an earlier one still loading is dropped. */
export async function showSaved(
  pane: ArtifactEl,
  agentId: string,
  id: string,
  saved: string,
  signal: AbortSignal,
): Promise<void> {
  const rs = pane._rs;
  const listed = listFor(agentId).find((item) => item.id === id);
  if (listed && !signal.aborted) {
    listed.version = saved;
    if (rs.contentInfo && !pane.notes.pending().version) {
      rs.contentInfo = { ...rs.contentInfo, version: saved };
      rs.selectedVersion = saved;
    }
  }
  // Lists read before this save, older rows too, name the previous version.
  abortReads(entry(agentId));
  await refreshList(agentId, true);
}

// Route one list read at the priority the reader's attention implies: immediate
// while this pane is open, best-effort background warming while it is closed.
// The invalidation is recorded on the cache entry BEFORE queueing, so a probe
// the queue drops under its cap cannot lose it.
export function scheduleListRefresh(agentId: string, invalidate = false): void {
  if (!agentId || agentId === DRAFT) return;
  const cache = entry(agentId);
  // Invariant: Out-of-band publication may bypass mutation events. Bounded
  // rereads must rediscover artifacts, not cache an empty list forever.
  if (
    invalidate ||
    (cache.loaded &&
      !cache.pending &&
      Date.now() - cache.readAt >= LIST_STALE_MS)
  )
    cache.invalidated = true;
  report.read(agentId, (signal) => refreshList(agentId, false, signal));
}

function onMutation(event: Event): void {
  const id = (event as CustomEvent<{ agentId?: unknown }>).detail?.agentId;
  if (typeof id !== "string" || !id) return;
  // Invariant: Versioned payloads are immutable. Only current-revision content
  // needs an explicit mutation signal to become eligible for another request.
  contentCache.invalidateMutable(id);
  if (artifactMount.current?._rs.agentId === id) {
    // Invariant: A mutation is also the explicit retry boundary for a prior
    // transient content failure. Ordinary pane refreshes remain cache/error
    // hits.
    artifactMount.current._rs.failedKey = null;
    if (artifactMount.current._rs.selectedVersion === null) {
      // Invariant: Supersede a current-revision request already in flight as
      // well as the displayed key. The list refresh's completion calls
      // showArtifact once.
      artifactMount.current._rs.requestSeq++;
      artifactMount.current._rs.loadingKey = null;
      artifactMount.current._rs.shownKey = null;
    }
  }
  const cache = caches.get(id);
  if (cache) cache.invalidated = true;
  if (state.selectedId === id || artifactMount.current?._rs.agentId === id)
    scheduleListRefresh(id, true);
}

const unsupportedRevisionBackends = new Set<string>();
let revisionProbePending = false;
/** Called with the agent whose Artifacts or their comments changed. */
export const artifactRevisionListeners = new Set<(agentId: string) => void>();
let observedRevision: { agentId: string; revision: string | null } | null =
  null;

async function checkOpenArtifactRevision(): Promise<void> {
  if (sharedArtifact) return;
  const pane = artifactMount.current;
  const agentId = pane?._rs.agentId;
  if (revisionProbePending || document.hidden || !pane?.isConnected || !agentId)
    return;
  revisionProbePending = true;
  try {
    const backend = backendFor(agentId);
    const { label } = parseConversationId(agentId);
    if (unsupportedRevisionBackends.has(label)) return;
    const info = selectedInfo(pane);
    const holder = info
      ? otherMaker(agentId, info)?.id
      : entry(agentId).unsaved;
    const response = await backend.fetch(
      apiPath("GET /api/artifacts/revision", {
        query: { agent: parseConversationId(holder ?? agentId).cid },
      }),
      {
        cache: "no-store",
        signal: AbortSignal.timeout(5000),
      },
    );
    if (label && (response.status === 404 || response.status === 405))
      unsupportedRevisionBackends.add(label);
    if (!response.ok) return;
    const { revision } = (await response.json()) as { revision: string | null };
    if (
      artifactMount.current !== pane ||
      !pane.isConnected ||
      pane._rs.agentId !== agentId
    )
      return;
    const changed =
      observedRevision?.agentId !== agentId ||
      observedRevision.revision !== revision;
    observedRevision = { agentId, revision };
    if (!changed) return;
    for (const listener of artifactRevisionListeners) listener(agentId);
    await refreshList(agentId, true);
  } catch {
    // Invariant: Failed probes defer to normal list error/retry handling.
  } finally {
    revisionProbePending = false;
  }
}

export function watchLists(signal: AbortSignal) {
  const check = () => void checkOpenArtifactRevision();
  const timer = setInterval(check, 750);
  signal.addEventListener(
    "abort",
    () => {
      clearInterval(timer);
      for (const cache of caches.values()) abortReads(cache);
    },
    { once: true },
  );
  window.addEventListener("focus", check, { signal });
  document.addEventListener("visibilitychange", check, { signal });
  window.addEventListener("recurse:ui-refresh", onMutation, { signal });
  window.addEventListener("recurse:revision:artifacts", onMutation, { signal });
}
