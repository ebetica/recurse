// An Artifact's comments as the reader sees them: the server's list, then this browser's unsynced
// changes and Submits, which wait in one queue per Artifact. Each change is kept in localStorage as
// the comment the reader wants, so it survives a reload, and is written in order in the background.
import {
  type ThreadComment,
  answerOf,
  documentId,
  threadStore,
  newServerId,
  type ThreadStore,
} from "./thread-store.js";
import { guest, reader } from "../access.js";
import {
  holderOf,
  pendingSubmits,
  submitListeners,
  waitingSubmissions,
} from "./comment-outbox.js";
import { entryNames, readEntry } from "./stored-entries.js";
import { withBrowserSendLock } from "./send-lock/index.js";

interface Change {
  /** Its place in the queue; Submits share the numbering. */
  at: number;
  /** A draft as the reader last wrote it, or a sent thread with the status they chose. */
  item: ThreadComment;
  deleted?: boolean;
  /** A viewer closed before its store could say who holds this new draft. */
  viewer?: string;
  /** When the reader made it; a later change on the server that this browser hadn't seen wins. */
  edited: number;
  /** The text or status last sent to the server, which may have it although no answer arrived. */
  tried?: string;
  /** The server's refusal, until Retry. */
  problem?: number;
}
export interface CommentStore {
  /** The agent that holds the Artifact, so every conversation it opens in shares one queue. */
  agent: string;
  artifact: string;
  /** What the reader sees. */
  comments: ThreadComment[];
  listed: Map<string, ThreadComment>;
  changes: Map<string, Change>;
  loading: boolean;
  stale: boolean;
  failed: boolean;
  /** Whether the server keeps unsent comments; null until the list is read, and again after a failure. */
  drafts: boolean | null;
  /** Why changes are still only in this browser, once the first tries have failed. */
  unsynced: string | null;
  /** Shown in the comment bar until the next Submit. */
  submitError: string | null;
  errors: Map<string, string>;
  /** An edit in the Doc must also block Submit in the image viewer, and vice versa. */
  editing: Map<string, string>;
  /** Reply text by thread, for threads with the reply field open. */
  replying: Map<string, string>;
  /** Raised when a write of this browser settles, which outdates any list already asked for. */
  writes: number;
  listing?: Promise<void>;
  running: boolean;
  tries: number;
  timer?: number;
}

const PREFIX = "recurse-comment-change-v1:";
const MAX_STORES = 20;
const RETRY_SECONDS = [1, 3, 8, 15, 30, 60];
const QUIET_TRIES = 3;
const UNSAVED = "Couldn’t save your comments yet.";
const UNSUBMITTED = "Couldn’t submit your comments yet.";
export const UNDELIVERED = "Couldn’t send your comments to the agent.";
const full = (store: CommentStore) =>
  `This ${threadStore(store.artifact)?.noun ?? "document"}’s comments are full.`;
const stores = new Map<string, CommentStore>();
/** Changes the browser refused to store; they last as long as the page. */
const unstored = new Map<string, string>();
/** A guest who opens another link, or whose link ends, can't get back to what waits here. */
const kept = (failure: string) =>
  guest || unstored.size || failure === UNDELIVERED
    ? failure
    : `${failure} They’re kept in this browser.`;
/** Shows a store again after something other than the reader's own action changed it. */
export const commentsChanged = {
  render: (_store: CommentStore): void => {},
  shown: (_store: CommentStore): boolean => false,
};

const storageKey = (store: CommentStore, key: string) =>
  PREFIX + JSON.stringify([reader, store.agent, store.artifact, key]);
/** A thread's status waits apart from its text, which a Submit in between may send. */
const keyOf = ({ item }: Change) => {
  if (item.status !== "draft") return `${item.id}:status`;
  return /:(?:status)?$/.test(item.id) ? item.id + ":" : item.id;
};
const rootId = (item: ThreadComment) => item.reply_to ?? item.id;

function stored(store: CommentStore, key: string): Change | null {
  const name = storageKey(store, key);
  const memory = unstored.get(name);
  const change = (memory ? JSON.parse(memory) : readEntry(name)) as Change;
  return typeof change?.item?.id === "string" && Number.isFinite(change.at)
    ? change
    : null;
}
function write(store: CommentStore, key: string, change: Change | null): void {
  const name = storageKey(store, key);
  unstored.delete(name);
  if (change) store.changes.set(key, change);
  else store.changes.delete(key);
  try {
    if (change) localStorage.setItem(name, JSON.stringify(change));
    else localStorage.removeItem(name);
  } catch {
    if (change) unstored.set(name, JSON.stringify(change));
  }
}
/** The Artifacts this browser holds changes for, with each change's key. */
const storedKeys = () =>
  entryNames(PREFIX).flatMap((name) => {
    const parts = parseKey(name);
    return parts ? [parts] : [];
  });
function parseKey(name: string): [string, string, string] | null {
  try {
    const parts = JSON.parse(name.slice(PREFIX.length)) as unknown;
    return Array.isArray(parts) &&
      parts.length === 4 &&
      parts.every((part) => typeof part === "string") &&
      parts[0] === reader
      ? [parts[1]!, parts[2]!, parts[3]!]
      : null;
  } catch {
    return null;
  }
}

export function storeFor(agent: string, artifact: string): CommentStore {
  const name = `${agent}\n${artifact}`;
  let store = stores.get(name);
  if (!store) {
    store = {
      agent,
      artifact,
      comments: [],
      listed: new Map(),
      changes: new Map(),
      loading: false,
      stale: true,
      failed: false,
      drafts: null,
      unsynced: null,
      submitError: null,
      errors: new Map(),
      editing: new Map(),
      replying: new Map(),
      writes: 0,
      running: false,
      tries: 0,
    };
    for (const [owner, id, key] of storedKeys())
      if (owner === agent && id === artifact)
        write(store, key, stored(store, key));
    merge(store);
  }
  stores.delete(name);
  stores.set(name, store);
  for (const [other, item] of stores) {
    if (stores.size <= MAX_STORES || other === name) break;
    if (
      item.loading ||
      item.changes.size ||
      item.editing.size ||
      [...item.replying.values()].some(Boolean)
    )
      continue;
    stores.delete(other);
  }
  return store;
}
const unsentSubmits = (store: CommentStore) =>
  pendingSubmits(store.agent, store.artifact).filter((item) => !item.submitted);

/** The server's list with this browser's changes on top; a Submit's drafts already count as sent. */
function merge(store: CommentStore): void {
  const items = new Map(store.listed);
  const changes = [...store.changes.values()].sort((a, b) => a.at - b.at);
  for (const { item, deleted } of changes) {
    if (item.status !== "draft") continue;
    if (deleted) items.delete(item.id);
    else
      items.set(item.id, { ...(items.get(item.id) ?? item), text: item.text });
  }
  const change = (id: string, status: ThreadComment["status"]) => {
    const item = items.get(id);
    if (item) items.set(id, { ...item, status });
  };
  for (const { ids } of unsentSubmits(store))
    for (const id of ids) change(id, "sent");
  for (const { item } of changes)
    if (item.status !== "draft" && items.get(item.id)?.status !== "draft")
      change(item.id, item.status);
  const before = store.comments;
  store.comments = [...items.values()];
  for (const [id, typed] of store.editing) {
    const item = before.find((comment) => comment.id === id);
    if (!item || items.get(id)?.status === "draft") continue;
    // Sent or deleted elsewhere: keep what the reader was typing, as an unsent reply or as the draft again.
    store.editing.delete(id);
    const text = typed.trim();
    if (!text || text === item.text) continue;
    if (items.has(id)) replyInstead(store, { ...item, text });
    else saveDraft(store, { ...item, text });
  }
}
function show(store: CommentStore): void {
  merge(store);
  commentsChanged.render(store);
}

let lastAt = 0;
/** The next place in the queue, after everything already waiting. */
export function nextPlace(store: CommentStore): number {
  const waiting = [
    ...store.changes.values(),
    ...pendingSubmits(store.agent, store.artifact),
  ].map(({ at }) => at);
  return (lastAt = Math.max(
    Date.now(),
    lastAt + 1,
    ...waiting.map((at) => at + 1),
  ));
}
function queue(
  store: CommentStore,
  item: ThreadComment,
  deleted?: boolean,
  viewer?: string,
): void {
  // The caller may hold an older copy, but the reader has seen what this browser last read or wrote.
  const rev = Math.max(item.rev, store.listed.get(item.id)?.rev ?? 0);
  const change: Change = {
    at: 0,
    item: { ...item, rev },
    edited: Date.now(),
    ...(deleted ? { deleted } : {}),
  };
  const key = keyOf(change);
  const waiting = store.changes.get(key);
  change.at = waiting?.at ?? nextPlace(store);
  change.tried = waiting?.tried;
  change.viewer = waiting?.viewer ?? viewer;
  store.errors.delete(rootId(item));
  write(store, key, change);
  merge(store);
  void run(store);
}
/** Keep a new or edited draft. */
export function saveDraft(
  store: CommentStore,
  item: ThreadComment,
  viewer?: string,
): void {
  if (unsentSubmits(store).some(({ ids }) => ids.has(item.id)))
    replyInstead(store, item);
  else queue(store, { ...item, status: "draft" }, undefined, viewer);
}
/** An edit too late to go with its comment becomes an unsent reply to it. */
function replyInstead(store: CommentStore, item: ThreadComment): void {
  const created = Date.now();
  queue(store, {
    ...item,
    id: newServerId(),
    reply_to: rootId(item),
    status: "draft",
    rev: 0,
    created,
    updated: created,
  });
}
/** Why the server would refuse this text, or null. */
export const textProblem = (text: string, max = Infinity): string | null =>
  text.length > max
    ? `A comment can have up to ${max.toLocaleString("en")} characters; this one has ${text.length.toLocaleString("en")}.`
    : null;
export const deleteDraft = (store: CommentStore, item: ThreadComment) =>
  queue(store, { ...item, status: "draft" }, true);
export const setThreadStatus = (
  store: CommentStore,
  root: ThreadComment,
  status: "resolved" | "sent",
) => queue(store, { ...root, status });

/** Close a thread's reply field. */
export function closeReply(store: CommentStore, root: string): void {
  store.replying.delete(root);
  store.errors.delete(root);
}

const lost = (answer: number) =>
  answer < 400 || answer >= 500 || [401, 408, 412, 425, 429].includes(answer);

/** Ask for the list until an answer arrives that no write of ours has outdated. */
async function askForList(store: CommentStore): Promise<void> {
  for (;;) {
    const { writes } = store;
    store.stale = false;
    const source = threadStore(store.artifact)!;
    const answer = await answerOf(
      source,
      source.list(store.agent, documentId(store.artifact)),
    );
    source.signal.throwIfAborted();
    if (writes !== store.writes) continue;
    // A server without comment storage, or a deleted Artifact, has none.
    const none = answer === 404 || answer === 405 || answer === 410;
    store.failed = typeof answer === "number" && !none;
    if (store.failed) throw new Error("Comments unavailable");
    const list = typeof answer === "number" ? null : answer;
    store.listed = new Map(list?.comments.map((item) => [item.id, item]));
    store.drafts = list?.drafts ?? false;
    for (const key of store.changes.keys())
      if (answer === 410) write(store, key, null);
      else if (!stored(store, key)) store.changes.delete(key);
    return;
  }
}
const readList = (store: CommentStore): Promise<void> =>
  (store.listing ??= askForList(store).finally(() => {
    store.listing = undefined;
  }));
/** Load the comments, then continue any waiting changes. */
export async function load(store: CommentStore): Promise<void> {
  if (store.loading || !threadStore(store.artifact)) return;
  store.loading = true;
  try {
    await readList(store);
  } catch {
  } finally {
    store.loading = false;
  }
  show(store);
  if (!store.failed) {
    if (store.stale && commentsChanged.shown(store)) return load(store);
    void run(store);
  }
}
/** Another reader or an agent changed some Artifact's comments. */
export function commentsStale(source: ThreadStore): void {
  for (const store of stores.values()) {
    if (threadStore(store.artifact) !== source) continue;
    store.stale = true;
    if (!store.running && commentsChanged.shown(store)) void load(store);
  }
}

class Refused extends Error {
  constructor(readonly status: number) {
    super("Comment refused");
  }
}
function accept(store: CommentStore, item: ThreadComment): void {
  store.writes++;
  if ((store.listed.get(item.id)?.rev ?? 0) <= item.rev)
    store.listed.set(item.id, item);
}

/** Make the server's comment match one change; what the reader changes meanwhile waits for the next pass. */
async function push(
  store: CommentStore,
  key: string,
  check: () => void,
): Promise<void> {
  // Another tab may have finished it, or may be creating the draft to delete.
  const seen = stored(store, key);
  if (!seen || (seen.deleted && !store.listed.has(seen.item.id))) {
    store.writes++;
    await readList(store);
    check();
  }
  const change = stored(store, key);
  if (!change) return void store.changes.delete(key);
  const { agent } = store;
  const artifact = documentId(store.artifact);
  const source = threadStore(store.artifact)!;
  const { item, deleted } = change;
  const { id, text } = item;
  const known = store.listed.get(id);
  const isText = item.status === "draft";
  const now = isText ? known?.text : known?.status;
  if (
    known &&
    (!isText || known.status === "draft") &&
    known.rev > item.rev &&
    known.updated > change.edited &&
    now !== change.tried
  )
    return write(store, key, null);
  const send = async (
    request: () => Promise<ThreadComment | number | null>,
  ) => {
    if (!deleted)
      write(store, key, {
        ...change,
        item: { ...item, rev: known?.rev ?? 0 },
        tried: isText ? text : item.status,
      });
    const answer = await answerOf(source, request());
    source.signal.throwIfAborted();
    check();
    if (answer === 204 || answer === null) {
      store.writes++;
      store.listed.delete(id);
    } else if (typeof answer !== "number") accept(store, answer);
    else if (lost(answer) || (known && (answer === 404 || answer === 409)))
      throw new Error("Comment not saved");
    else throw new Refused(answer);
  };
  if (!isText) {
    if (known?.status === "sent" || known?.status === "resolved")
      if (known.status !== item.status)
        await send(() =>
          source.change(agent, artifact, id, {
            rev: known.rev,
            status: item.status,
          }),
        );
  } else if (known && known.status !== "draft") {
    write(store, key, null);
    if (!deleted && known.text !== text) replyInstead(store, item);
    return;
  } else if (deleted) {
    if (known) await send(() => source.delete(agent, artifact, id, known.rev));
  } else if (!known) {
    const { reply_to, version, page, quote, box, text_range } = item;
    await send(() =>
      source.create(agent, artifact, {
        ...(reply_to
          ? { reply_to, version }
          : { version, page, quote, box, text_range }),
        text,
        id,
        status: "draft",
      }),
    );
  } else if (known.text !== text)
    await send(() =>
      source.change(agent, artifact, id, {
        rev: known.rev,
        text,
      }),
    );
  source.signal.throwIfAborted();
  const latest = stored(store, key);
  const saved = store.listed.get(id);
  // The reader changed it again meanwhile, or another tab created this draft first with other text.
  if (
    latest &&
    (latest.item.text !== text ||
      latest.item.status !== item.status ||
      latest.deleted !== deleted ||
      (!known && !deleted && saved && saved.text !== text))
  ) {
    const rev = saved?.rev ?? 0;
    return write(store, key, { ...latest, item: { ...latest.item, rev } });
  }
  if (saved)
    for (const submit of unsentSubmits(store))
      if (submit.ids.has(id)) submit.setRev(id, saved.rev);
  write(store, key, null);
}

async function refuse(
  store: CommentStore,
  key: string,
  status: number,
): Promise<void> {
  const change = store.changes.get(key);
  if (!change) return;
  const { item } = change;
  if (item.status !== "draft") {
    write(store, key, null);
    store.errors.set(
      item.id,
      item.status === "resolved"
        ? "Couldn’t resolve the comment. Try again."
        : "Couldn’t reopen the comment. Try again.",
    );
  } else if (status === 404 && item.reply_to) {
    // Its thread is gone, so the reply becomes a comment on the same passage.
    const { reply_to: _thread, ...comment } = item;
    write(store, key, { ...change, item: comment });
  } else {
    write(store, key, { ...change, problem: status });
    if (status !== 413)
      store.errors.set(
        rootId(item),
        "Couldn’t save this comment. Edit it, or delete it.",
      );
    for (const submit of unsentSubmits(store))
      if (submit.ids.has(item.id)) await submit.refuse(status);
  }
}

/** Write what waits, oldest first, until the agent has every Submit or a request fails. */
async function run(store: CommentStore): Promise<void> {
  const source = threadStore(store.artifact);
  if (store.running || !source) return;
  store.running = true;
  clearTimeout(store.timer);
  store.timer = undefined;
  let waiting = false;
  let failure = UNSAVED;
  let failed = false;
  try {
    while (!source.signal.aborted) {
      const submits = pendingSubmits(store.agent, store.artifact);
      const submit = submits.find(({ submitted }) => !submitted);
      const [key, change] =
        [...store.changes]
          .filter(([, { problem }]) => !problem)
          .sort(([, a], [, b]) => a.at - b.at)[0] ?? [];
      if (!submits.length && !change) break;
      waiting = true;
      if (key && change?.viewer && !change.tried) {
        const owner = source.holder(change.viewer, documentId(store.artifact));
        const target = storeFor(owner, store.artifact);
        if (target !== store) {
          const queued = stored(target, key);
          const name = storageKey(target, key);
          if (!queued || unstored.has(name))
            write(target, key, queued ?? { ...change, viewer: undefined });
          if (unstored.has(name)) throw Error(UNSAVED);
          write(store, key, null);
          show(target);
          void run(target);
          continue;
        }
        write(store, key, { ...change, viewer: undefined });
      }
      if (store.drafts === null) {
        await readList(store);
        continue;
      }
      if (!store.drafts) {
        // Nothing can be written there, but the agent still gets what was already marked sent.
        for (const [id, { deleted }] of store.changes)
          if (deleted) write(store, id, null);
        const sent = submits.find(({ submitted }) => submitted);
        if (sent) {
          failure = UNDELIVERED;
          if (!(await sent.advance())) throw new Error("Not delivered");
          continue;
        }
        for (const item of submits) item.setFailed(true);
        store.unsynced =
          submits.length || store.changes.size
            ? "This Doc’s server can’t keep unsent comments. Update Recurse there, then retry."
            : null;
        return;
      }
      if (key !== undefined && change && !(submit && submit.at < change.at)) {
        failure = UNSAVED;
        try {
          await withBrowserSendLock(
            PREFIX + JSON.stringify([store.agent, store.artifact]),
            (check) => {
              source.signal.throwIfAborted();
              return push(store, key, () => {
                source.signal.throwIfAborted();
                check();
              });
            },
          );
        } catch (error) {
          source.signal.throwIfAborted();
          if (!(error instanceof Refused)) throw error;
          await refuse(store, key, error.status);
        }
      } else {
        failure = submits[0]!.submitted ? UNDELIVERED : UNSUBMITTED;
        submits[0]!.setFailed(false);
        show(store);
        if (!(await submits[0]!.advance())) throw new Error("Not sent");
      }
      store.tries = 0;
      show(store);
    }
    const problems = [...store.changes.values()].map(({ problem }) => problem);
    store.unsynced = problems.includes(413)
      ? `${full(store)} Delete some comments, then retry.`
      : problems.some(Boolean)
        ? kept(UNSAVED)
        : null;
  } catch {
    if (source.signal.aborted) return;
    failed = true;
    // The failed request may still have reached the server, so the next try reads the list first.
    if (store.drafts) store.drafts = null;
    const again = RETRY_SECONDS[store.tries] ?? 60;
    store.tries++;
    const submits = pendingSubmits(store.agent, store.artifact);
    const imageLost = submits.some(({ missingCrop }) => missingCrop);
    const quiet = store.tries <= QUIET_TRIES && !store.unsynced && !imageLost;
    if (!quiet) store.unsynced = kept(failure);
    for (const submit of submits) submit.setFailed(!quiet);
    // Only the reader can decide to send without an image.
    if (!imageLost)
      store.timer = window.setTimeout(() => void run(store), again * 1000);
  } finally {
    store.running = false;
    if (waiting) show(store);
    if (source.signal.aborted) void run(store);
  }
  if (store.stale && !failed && commentsChanged.shown(store)) void load(store);
}
/** Take over what another tab is syncing if it is still waiting later, in case that tab was closed. */
function runLater(store: CommentStore): void {
  if (!store.running)
    store.timer ??= window.setTimeout(() => void run(store), 60_000);
}
/** Try everything that waits again now. */
export function retrySync(store: CommentStore): void {
  store.tries = 0;
  store.unsynced = null;
  if (!store.drafts) store.drafts = null;
  for (const [key, change] of store.changes)
    if (change.problem) {
      store.errors.delete(rootId(change.item));
      write(store, key, { ...change, problem: undefined });
    }
  show(store);
  void run(store);
}

submitListeners.add((submit, { sent, refused, resume, submitted }) => {
  const { artifact, comments } = submit;
  const store = storeFor(holderOf(submit), artifact);
  for (const item of sent ?? []) accept(store, item);
  // Another tab's Submit went through; the next list has the rest.
  if (submitted)
    for (const { id } of comments) {
      const item = store.listed.get(id);
      if (item?.status === "draft") accept(store, { ...item, status: "sent" });
    }
  if (refused) {
    store.submitError =
      refused === 413
        ? `${full(store)} Delete some comments, then submit again.`
        : "Couldn’t submit your comments. Try again.";
    store.writes++;
    void load(store);
  }
  if (resume) return retrySync(store);
  show(store);
  runLater(store);
});
addEventListener("online", () => {
  for (const store of stores.values()) void run(store);
});
addEventListener("storage", (event: StorageEvent) => {
  const { storageArea, key: name, newValue } = event;
  if (storageArea !== localStorage || !name?.startsWith(PREFIX)) return;
  const [agent, artifact, key] = parseKey(name) ?? [];
  const store = key && stores.get(`${agent}\n${artifact}`);
  if (!store) return;
  if (newValue !== null) {
    const change = stored(store, key);
    if (change) store.changes.set(key, change);
    runLater(store);
    return show(store);
  }
  // Keep showing what another tab has synced until a list includes it.
  store.writes++;
  store.stale = true;
  if (!store.running && commentsChanged.shown(store)) void load(store);
});
addEventListener("beforeunload", (event: BeforeUnloadEvent) => {
  if (unstored.size) event.preventDefault();
});
export function resumeStore(source: ThreadStore) {
  const waiting = new Set<CommentStore>();
  for (const [agent, artifact] of storedKeys())
    if (threadStore(artifact) === source)
      waiting.add(storeFor(agent, artifact));
  for (const submit of waitingSubmissions())
    if (threadStore(submit.artifact) === source)
      waiting.add(storeFor(holderOf(submit), submit.artifact));
  for (const store of stores.values())
    if (store.changes.size && threadStore(store.artifact) === source)
      waiting.add(store);
  for (const store of waiting) {
    store.drafts = null;
    retrySync(store);
  }
  commentsStale(source);
}
