// Held /view row threads: per-conversation holder maps, Clear/epoch and newer
// readiness guards, and tail/older fetch folds into the presented thread.
import { PAGE_READ } from "./api.js";
import { backendFor } from "./backends/backend.js";
import { apiPath } from "../src/shared/api/index.js";
import { scrollEl } from "./dom.js";
import { state } from "./state.js";
import {
  clearedPageStale,
  foldRowThread,
  pruneCaches,
  readSerialApplies,
  rowThreadHasActiveTurn,
  rowsToTurns,
  type RowThread,
} from "./row-thread-state/row-thread.js";
import type { ViewPage } from "./row-thread-state/view-blocks.js";
import {
  cancelRevealTimer,
  rowThreads,
  rowThreadEpoch,
  rowThreadCleared,
} from "./row-thread-state/index.js";
import {
  markSendsPlaced,
  optPending,
  pruneOptimistic,
} from "./pending-queue/index.js";
import { writeThreadScroll } from "./thread-scroll/index.js";
import { paint } from "./thread-render/index.js";
import type { Conversation, Message, Turn } from "./types.js";

interface RowFileUpdates {
  invalidateFiles(id: string): void;
  noteRowsRead(id: string): void;
  noteTurns(id: string, turns: readonly Turn[]): void;
}
let rowFileUpdates: RowFileUpdates;
export function configureRowFileUpdates(updates: RowFileUpdates): void {
  rowFileUpdates = updates;
}

export let loaded: Turn[] = [];
export let renderedConvId: string | null = null;
export let renderedLogGeneration = 0;
export let topCursor = 0;
export const rowReadStatus = new Map<string, string>();
interface RowFailure {
  message: string;
  damaged: boolean;
}
export const rowReadFailure = new Map<string, RowFailure>();
const rowReadVersion = new Map<string, symbol>();
export const rowThreadOlder = new Map<string, boolean>();
const liveTails = new Map<string, { owner: string; turn: string }>();
// Never-reused read serials fence in-flight pages across drops and eviction.
let rowThreadDropSerial = 0;
const MAX_ROW_THREADS = 100;

// True when the page carries nothing newer than a confirmed Clear: the drop
// already emptied this thread, so applying the page would resurrect history.
// Resolve rule lives in row-thread.clearedPageStale (unit-tested there).
function isClearedStale(id: string, page: ViewPage | null): boolean {
  const cleared = rowThreadCleared.get(id);
  if (!clearedPageStale(cleared, page)) {
    if (cleared && page?.status === "ready") rowThreadCleared.delete(id);
    return false;
  }
  return true;
}

// Deleting sessions are retired: skip unavailable history reads and streams.
// Consult open state, cache and tree because any source may learn first.
export function isDeletingConversation(id: string): boolean {
  if (state.currentConv?.id === id && state.currentConv.status === "deleting")
    return true;
  if (state.convCache.peek(id)?.status === "deleting") return true;
  return state.nodes[id]?.status === "deleting";
}

// Working-set bound across every per-conversation row map: thread-less
// entries (a drop serial with no held thread) count too, so a drop with no
// held thread cannot leak past eviction. Bound itself is row-thread
// pruneCaches (unit-tested there); this names the held maps.
function pruneRowCaches(except?: string): void {
  pruneCaches(
    [
      rowThreads,
      rowThreadOlder,
      rowReadStatus,
      rowReadFailure,
      rowReadVersion,
      rowThreadEpoch,
      rowThreadCleared,
      liveTails,
    ],
    MAX_ROW_THREADS,
    except,
  );
}

function invalidatePublishedFiles(
  id: string,
  page: ViewPage,
  previous: RowThread | undefined,
  changed: boolean,
): void {
  if (!changed || !Array.isArray(page.blocks)) return;
  const prior = new Map(previous?.rows.map((row) => [row.id, row]) ?? []);
  if (
    page.blocks.some((block) => {
      if (!block?.attachment && !block?.files?.length) return false;
      const old = prior.get(block.id);
      return (
        JSON.stringify([old?.attachment, old?.files]) !==
        JSON.stringify([block.attachment, block.files])
      );
    })
  )
    rowFileUpdates.invalidateFiles(id);
}

// One SSE delta folded through the same thread-level rules as the row poll:
// stale pages keep held rows, instance changes rebuild, and only a changed
// thread repaints the open conversation.
export function applyFocusedEventPage(
  id: string,
  page: ViewPage,
  snapshot: boolean,
): boolean {
  if (isDeletingConversation(id)) return false;
  if (isClearedStale(id, page)) return false;
  if (page?.status === "stale") return false;
  if (id !== state.selectedId) return false;
  const previous = rowThreads.get(id);
  if (
    page &&
    previous?.instanceId === page.instance_id &&
    previous.revision > page.revision
  )
    return false;
  // Invariant: After a text gap, later deltas cannot replace the missing base
  // or invalidate the full read already in flight.
  if (previous?.instanceId === page.instance_id && previous.revision === -1) {
    if (!snapshot && !page.reset) return false;
    page = { ...page, reset: true };
  }
  const priorStatus = rowReadStatus.get(id);
  const status = page?.status === "ready" ? "ready" : "unavailable";
  rowReadStatus.set(id, status);
  rowReadVersion.set(id, Symbol());
  if (status === "ready") rowReadFailure.delete(id);
  pruneRowCaches(id);
  if (!page) return false;
  const fold = foldRowThread(previous, page);
  if (fold.gap) {
    if (fold.state) rowThreads.set(id, fold.state);
    catchUpRowThread(id);
    return false;
  }
  if (!fold.state) return false;
  rememberRowThread(
    id,
    fold.state,
    fold.reset || !previous?.rows.length,
    page.older === true,
  );
  invalidatePublishedFiles(id, page, previous, fold.changed);
  const conv = state.currentConv;
  // Rows and queue come from the same read, so a stored message has left it.
  let queueChanged = false;
  if (conv?.id === id && page.pending && page.pending_complete) {
    queueChanged =
      JSON.stringify(conv.pending ?? []) !== JSON.stringify(page.pending);
    conv.pending = page.pending as unknown as Message[];
  }
  if (
    conv?.id === id &&
    (fold.changed || queueChanged || priorStatus !== status) &&
    reconcileRows(conv)
  )
    paint(conv);
  return status === "ready";
}

// Invariant: `fresh` (a reset, or a page folded onto a thread holding no rows,
// such as a view that grew from empty without a reset) means the page's rows
// are the whole held thread, so its `older` describes them. Other pages'
// `older` describes only their own window and never changes the held flag.
function rememberRowThread(
  id: string,
  thread: RowThread,
  fresh: boolean,
  older: boolean,
): void {
  rowThreads.set(id, thread);
  rowFileUpdates.noteRowsRead(id);
  if (fresh) rowThreadOlder.set(id, older);
}

// Confirmed Clear drops exactly this thread, including unavailable retries.
// Failures, queued actions, other conversations and transient outages keep
// rows.
export function dropRowThread(id: string): void {
  const held = rowThreads.get(id);
  // Invariant: Refresh recency first so the union prune treats this id as
  // newest; the serial itself comes from the never-reused process counter.
  rowThreadEpoch.delete(id);
  rowThreadCleared.delete(id);
  if (held) {
    // Invariant: A tombstone keeps reconcileRows on the (empty) row path
    // instead of falling back to the turns poll, which still serves pre-Clear
    // turns until the boundary applies the Clear server-side.
    rowThreads.set(id, {
      instanceId: held.instanceId,
      revision: held.revision,
      rows: [],
    });
    rowThreadOlder.set(id, false);
    rowThreadCleared.set(id, {
      instanceId: held.instanceId,
      revision: held.revision,
      sessionKey: held.sessionKey,
    });
  } else {
    rowThreads.delete(id);
    rowThreadOlder.delete(id);
  }
  rowReadStatus.delete(id);
  rowReadFailure.delete(id);
  rowReadVersion.delete(id);
  cancelRevealTimer(id);
  rowThreadEpoch.set(id, ++rowThreadDropSerial);
  // Invariant: A thread-less drop still adds an epoch key: prune here, not just
  // on the next remember, so drops alone cannot grow the maps past the cap.
  pruneRowCaches(id);
  if (renderedConvId === id) {
    loaded = [];
    rowThreadInst = null;
    rowThreadSession = undefined;
  }
}

// Single /view tail read outside the poll loop: covers a failed stream
// attempt while the transport backs off and resyncs. Guards mirror the
// SSE path — only the still-open conversation repaints.
export function catchUpRowThread(id: string): void {
  if (isDeletingConversation(id)) return;
  void (async () => {
    try {
      if (!(await refreshRowThread(id))) return;
      const conv = state.currentConv;
      if (conv?.id === id && id === state.selectedId && reconcileRows(conv))
        paint(conv);
    } catch {}
  })();
}

let rowThreadInst: string | null = null;
let rowThreadSession: string | undefined;
export let loadingOlder = false;

const coldReads = new Map<
  string,
  { epoch: number | undefined; at: number; read: Promise<boolean> }
>();
// Below the poll wedge escape: a first read without data never blocks recovery.
const COLD_READ_SHARE_MS = 10_000;

// Extends rows when unsubscribed, after a failed stream, or when a metadata
// read settles a run. The same page feeds settled tools. Unavailable/stale
// pages retain rows; instance changes rebuild instead of blanking the thread.
// Overlapping first reads of one thread share a request.
export function refreshRowThread(id: string): Promise<boolean> {
  if (rowThreads.has(id)) return readRowThread(id);
  const epoch = rowThreadEpoch.get(id);
  const pending = coldReads.get(id);
  const at = performance.now();
  if (
    pending &&
    pending.epoch === epoch &&
    at - pending.at < COLD_READ_SHARE_MS
  )
    return pending.read;
  const read = readRowThread(id, () => {
    const cold = coldReads.get(id);
    if (cold?.read === read) cold.at = performance.now();
  }).finally(() => {
    if (coldReads.get(id)?.read === read) coldReads.delete(id);
  });
  coldReads.set(id, { epoch, at, read });
  return read;
}

async function readRowThread(
  id: string,
  onData?: () => void,
): Promise<boolean> {
  const held = rowThreads.get(id);
  const version = rowReadVersion.get(id);
  // Invariant: Per-request identity (row-thread.readSerialApplies, unit-tested
  // there): apply only on exact serial match. A drop stores a fresh
  // never-reused serial; a missing entry never matches.
  const epoch = rowThreadEpoch.get(id);
  // Invariant: The server held these sends before this read began, and a page
  // reads the queue before the rows, so one its queue leaves out has its row on
  // this page or older, or was withdrawn. reconcileRows then drops the copy.
  const confirmed = new Set(
    optPending(id).flatMap((entry) => (entry.confirmed ? [entry.seq] : [])),
  );
  const read = async (): Promise<ViewPage | null> => {
    try {
      const response = await backendFor(id).api(
        apiPath("GET /api/conversations/{cid}/view", {
          params: { cid: id },
          query: held
            ? {
                since: String(held.revision),
                instance: held.instanceId,
                limit: "100",
                text_deltas: "true",
              }
            : { limit: "100" },
        }),
        {},
        { ...PAGE_READ, onData },
      );
      if (!response.ok) {
        const detail = (
          (await response.json().catch(() => null)) as {
            detail?: { code?: unknown; message?: unknown };
          } | null
        )?.detail;
        if (typeof detail?.message === "string" && detail.code)
          failure = {
            message: detail.message,
            damaged:
              typeof detail.code === "string" &&
              /^SQLITE_(CORRUPT|NOTADB)/.test(detail.code),
          };
        return null;
      }
      return (await response.json()) as ViewPage;
    } catch {
      return null;
    }
  };
  let failure: RowFailure | undefined;
  const page = await read();
  // Invariant: A confirmed Clear dropped this thread while the read was in
  // flight: the response describes pre-Clear history and must not repopulate
  // it.
  if (!readSerialApplies(epoch, rowThreadEpoch.get(id))) return false;
  if (isClearedStale(id, page)) return false;
  if (page?.status === "stale") return false;
  const previous = rowThreads.get(id);
  if (held && previous?.instanceId !== held.instanceId) return false;
  // Invariant: A late fallback cannot replace newer readiness. It may only
  // advance the current instance with a strictly newer ready page.
  if (
    version !== rowReadVersion.get(id) &&
    (!page ||
      page.status !== "ready" ||
      page.instance_id !== previous?.instanceId ||
      page.revision <= previous.revision)
  )
    return false;
  const priorStatus = rowReadStatus.get(id);
  const status = page?.status === "ready" ? "ready" : "unavailable";
  rowReadStatus.set(id, status);
  rowReadVersion.set(id, Symbol());
  pruneRowCaches(id);
  const failed = rowReadFailure.get(id)?.message !== failure?.message;
  if (failure) rowReadFailure.set(id, failure);
  else rowReadFailure.delete(id);
  if (!page) return failed || priorStatus !== status;
  const fold = foldRowThread(previous, page);
  if (fold.gap) {
    if (!fold.state || held?.revision === -1) return false;
    rowThreads.set(id, fold.state);
    return refreshRowThread(id);
  }
  const thread = fold.state;
  if (!thread) return priorStatus !== status;
  const placed =
    status === "ready" && markSendsPlaced(id, confirmed, page.pending);
  rememberRowThread(
    id,
    thread,
    fold.reset || !previous?.rows.length,
    page.older === true,
  );
  invalidatePublishedFiles(id, page, previous, fold.changed);
  return fold.changed || placed || priorStatus !== status;
}

export async function loadOlder(fill = true): Promise<void> {
  if (loadingOlder || !scrollEl.clientHeight || !scrollEl.clientWidth) return;
  const conv = state.currentConv;
  if (!conv || conv.id !== renderedConvId) return;
  if (isDeletingConversation(conv.id)) return;
  if (rowThreadOlder.get(conv.id) === false) return;
  await loadOlderRows(conv, fill);
}

// Fill until scrollable or at log start; one turn may leave no scroll-up path.
let fillFrame = 0;
export function fillViewport(): void {
  if (fillFrame) return;
  fillFrame = requestAnimationFrame(() => {
    fillFrame = 0;
    const height = scrollEl.clientHeight;
    if (
      topCursor > 0 &&
      height > 0 &&
      scrollEl.clientWidth > 0 &&
      scrollEl.scrollHeight <= height + 1
    )
      void loadOlder();
  });
}

// Prepends one bounded older page without changing newer state. Empty
// readable-top pages end paging; empty pages claiming older rows stop the
// gesture without looping until a poll reanchors.
export async function loadOlderRows(
  conv: Conversation,
  fill: boolean,
): Promise<void> {
  const held = rowThreads.get(conv.id);
  const anchor = held?.rows[0]?.id;
  if (!held || !anchor) return;
  loadingOlder = true;
  const refill = fill;
  const generation = renderedLogGeneration;
  // Invariant: Same confirmed-Clear invalidation as the tail read: a drop while
  // this page was in flight must not prepend pre-Clear history into the
  // tombstone.
  const epoch = rowThreadEpoch.get(conv.id);
  try {
    const r = await backendFor(conv.id).api(
      apiPath("GET /api/conversations/{cid}/view", {
        params: { cid: conv.id },
        query: { before: anchor, limit: "100" },
      }),
      {},
      PAGE_READ,
    );
    if (!r.ok) return;
    const page = (await r.json()) as ViewPage;
    if (conv.id !== renderedConvId || generation !== renderedLogGeneration)
      return;
    if (!readSerialApplies(epoch, rowThreadEpoch.get(conv.id))) return;
    if (isClearedStale(conv.id, page)) return;
    if (rowThreads.get(conv.id)?.instanceId !== held.instanceId) return;
    const fold = foldRowThread(rowThreads.get(conv.id), page, "older");
    if (!fold.state) return;
    rowThreads.set(conv.id, fold.state);
    if (fold.changed && typeof page.older === "boolean")
      rowThreadOlder.set(conv.id, page.older);
    if (!reconcileRows(conv)) return;
    if (fold.reset) {
      // Invariant: A clear/shrink replaced the thread mid-gesture: repaint the
      // new thread instead of steadying scroll against a dropped anchor.
      // (Compaction no longer resets: its marker prepends like any row.)
      paint(state.currentConv?.id === conv.id ? state.currentConv : conv);
      return;
    }
    const prevHeight = scrollEl.scrollHeight;
    const prevTop = scrollEl.scrollTop;
    paint(state.currentConv?.id === conv.id ? state.currentConv : conv);
    writeThreadScroll(prevTop + scrollEl.scrollHeight - prevHeight);
  } catch {
  } finally {
    loadingOlder = false;
    if (refill) fillViewport();
  }
}

// Folds held rows into loaded. Conversation/session changes reset render keys;
// same-session projection rebuilds retain the settled keyed DOM.
function reconcileRows(conv: Conversation): boolean {
  const thread = rowThreads.get(conv.id);
  if (!thread) return false;
  const sameView =
    renderedConvId === conv.id &&
    (thread.sessionKey !== undefined
      ? rowThreadSession === thread.sessionKey
      : rowThreadSession === undefined && rowThreadInst === thread.instanceId);
  if (!sameView) {
    renderedConvId = conv.id;
    renderedLogGeneration += 1;
  }
  rowThreadInst = thread.instanceId;
  rowThreadSession = thread.sessionKey;
  loaded = rowsToTurns(thread.rows, rowThreadOlder.get(conv.id) !== false);
  conv.retry_notice = thread.retryNotice ?? null;
  markRowsOpen(conv, thread.rows);
  rowFileUpdates.noteTurns(conv.id, loaded);
  // Invariant: Rows page by id: top is "no older rows", not byte offset 0.
  topCursor = rowThreadOlder.get(conv.id) === false ? 0 : 1;
  pruneOptimistic(conv, loaded);
  return true;
}

function markRowsOpen(conv: Conversation, rows: RowThread["rows"]): void {
  const last = loaded[loaded.length - 1];
  const owner = JSON.stringify([conv.id, rowThreadInst, conv.active_run]);
  if (conv.status !== "running" && conv.status !== "interrupting") {
    liveTails.delete(conv.id);
    return;
  }
  // Invariant: Admission never reopens a settled tail; once observed live,
  // the same run stays open between provider rows until its status settles.
  if (rowThreadHasActiveTurn(conv.status, rows) && last && !last.system)
    liveTails.set(conv.id, { owner, turn: last.turn_id });
  const liveTail = liveTails.get(conv.id);
  if (
    last &&
    !last.system &&
    liveTail?.owner === owner &&
    liveTail.turn === last.turn_id
  ) {
    last.open = true;
    last.status = "open";
  }
}

// Fold the server's trailing turns into `loaded`, resetting when the shown
// agent changed or the thread was replaced rather than extended.
export function reconcile(conv: Conversation): void {
  if (reconcileRows(conv)) return;
  if (renderedConvId !== conv.id) {
    loaded = [];
    renderedConvId = conv.id;
    rowThreadInst = null;
    rowThreadSession = undefined;
  }
}

// Clear the presented thread (empty list, draft): the next conversation forces
// a full rebuild instead of reusing another agent's rows.
export function resetThreadView(): void {
  renderedConvId = null;
  renderedLogGeneration = 0;
  rowThreadInst = null;
  rowThreadSession = undefined;
  loaded = [];
  topCursor = 0;
}
