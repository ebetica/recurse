// Keeps Artifact comments on the server that owns the Artifact. Staged notes
// are saved there as drafts so they follow the owner to other devices, and
// resolved on submission. Share-link guests see open comments only.
import { html, type TemplateResult } from "lit";
import { guest } from "../access.js";
import type { ArtifactComment } from "../../src/shared/artifacts/index.js";
import {
  artifactMount,
  displayedInfo,
  type Comment,
  type CommentPane,
} from "./artifact-state.js";
import {
  anchorOf,
  createComment,
  deleteComment,
  listComments,
  newServerId,
  transient,
  updateComment,
} from "./comment-api.js";
import {
  artifactCommentSends,
  submittedArtifactComments,
  validSubmitted,
  type SubmittedComment,
  type SubmittedComments,
} from "./comment-outbox.js";
import { artifactRevisionListeners } from "./list-cache.js";
import {
  cmap,
  commentHooks,
  commentKey,
  commentRoot,
  editedComment,
  findQuote,
  newCommentId,
  saveComments,
  persistComments,
  stagedNotes,
} from "./selection-comments.js";

type Rerender = (pane: CommentPane) => void;
interface Thread {
  agent: string;
  artifact: string;
  title: string;
  /** Sent comments, as the server last listed them. */
  shared: ArtifactComment[];
  /** Comments this reader resolved here, offered for Undo until they leave the Artifact. */
  resolved: ArtifactComment[];
  /** Listed at least once, so this tab's notes may be saved to it. */
  loaded: boolean;
  /** The server keeps no comments for this Artifact. */
  unsupported: boolean;
  stale: boolean;
  loading: boolean;
  /** Recheck once the comment editor closes. */
  recheck: boolean;
  /** What failed (a note, a comment or "load") and its message, until it succeeds or Retry. */
  failures: Map<unknown, { message: string; draftText?: string }>;
  /** Failed deletes and resolves, repeated by Retry. */
  retries: (() => void)[];
}
const MAX_THREADS = 20;
/** Submitted comments stop being marked sent after a day of failures. */
const MARK_FOR = 24 * 60 * 60 * 1000;
const threads = new Map<string, Thread>();
const renderers = new WeakMap<CommentPane, Rerender>();
const threadKey = (agent: string, artifact: string) => `${agent}\n${artifact}`;
const threadOf = (agent: string, artifact: string) =>
  threads.get(threadKey(agent, artifact));

/** A page being unloaded can't record what its new requests create, so it sends none. */
let unloading = false;
addEventListener("pagehide", () => (unloading = true));
addEventListener("pageshow", () => (unloading = false));
const queues = new Map<string, Promise<void>>();
/** One owner's requests run in order, so a list never races a save. */
function enqueue(owner: string, job: () => Promise<void>): Promise<void> {
  const next = (queues.get(owner) ?? Promise.resolve()).then(job);
  const settled = next.catch(() => {});
  queues.set(owner, settled);
  void settled.then(() => {
    if (queues.get(owner) === settled) queues.delete(owner);
  });
  return settled;
}
const timers = new Map<string, ReturnType<typeof setTimeout>>();
function scheduleSave(owner: string): void {
  clearTimeout(timers.get(owner));
  timers.set(
    owner,
    setTimeout(() => {
      timers.delete(owner);
      void enqueue(owner, () => save(owner));
    }, 400),
  );
}
/** Notes submitted or cleared here, which saves skip. */
const leaving = new WeakSet<Comment>();
/** Drafts being deleted, which a list must not bring back. */
const deleting = new Set<string>();
/** Submitted notes by server id, so marking them sent sees their latest save. */
const submittedNotes = new Map<string, Comment>();

function fail(
  thread: Thread | undefined,
  what: unknown,
  message: string,
  draftText?: string,
) {
  if (!thread) return;
  thread.failures.set(what, { message, draftText });
  rerenderShown(thread.agent, thread.artifact);
}
function succeed(thread: Thread | undefined, what: unknown): void {
  if (thread?.failures.delete(what))
    rerenderShown(thread.agent, thread.artifact);
}
const SAVE_FAILED =
  "Couldn’t save comments to the Artifact. They’re kept in this tab.";

async function save(owner: string): Promise<void> {
  let changed = false;
  for (const note of stagedNotes(owner)) {
    const text = note.text.trim();
    const thread = threadOf(note.agentId, note.artifactId);
    if (unloading) break;
    if (
      !text ||
      !thread?.loaded ||
      thread.unsupported ||
      leaving.has(note) ||
      note.server?.text === text ||
      thread.failures.get(note)?.draftText === text
    )
      continue;
    if (!note.serverId) {
      note.serverId = newServerId();
      persistComments(owner);
    }
    const reply = note.server
      ? await updateComment(note.agentId, note.artifactId, note.server.id, {
          rev: note.server.rev,
          text,
        })
      : await createComment(note.agentId, note.artifactId, {
          ...anchorOf(note),
          text,
          id: note.serverId,
        });
    if (typeof reply === "number") {
      if (leaving.has(note)) continue;
      if ((reply !== 404 && reply !== 409) || (await pull(thread)) === null)
        fail(thread, note, SAVE_FAILED, text);
      else rerenderShown(thread.agent, thread.artifact);
      continue;
    }
    succeed(thread, note);
    if (reply.status !== "draft") {
      // Sent from another copy of this tab: what is here now is a new comment.
      if (!leaving.has(note)) note.serverId = undefined;
    } else note.server = { id: reply.id, rev: reply.rev, text: reply.text };
    changed = true;
  }
  if (changed) saveComments(owner);
}

/** Delete a draft at this revision, never a comment sent since under the same id. */
async function deleteDraft(
  agent: string,
  artifact: string,
  id: string,
  rev: number,
): Promise<number> {
  // Only a create makes revision 1, and it makes a draft.
  if (rev > 1) {
    const listed = await listComments(agent, artifact);
    if (typeof listed === "number") return listed;
    const draft = (item: ArtifactComment) =>
      item.id === id && item.rev === rev && item.status === "draft";
    if (!listed.some(draft)) return 404;
  }
  return deleteComment(agent, artifact, id, rev);
}
async function removeDraft(note: Comment): Promise<void> {
  const { agentId: agent, artifactId: artifact, serverId: id } = note;
  // A first save whose reply was lost left the draft at revision 1.
  const status = await deleteDraft(agent, artifact, id!, note.server?.rev ?? 1);
  if (!transient(status)) {
    deleting.delete(id!);
    return succeed(threadOf(agent, artifact), note);
  }
  // Kept until that Artifact is shown, which offers Retry.
  const thread = threadFor(agent, artifact);
  thread.retries.push(() => void enqueue(agent, () => removeDraft(note)));
  fail(thread, note, "Couldn’t delete a comment from the Artifact.");
}

/** Resolve one submitted comment; a draft changed elsewhere since Submit is kept, and the text gets its own comment. */
async function markItem(
  item: SubmittedComment,
  keep: () => void,
): Promise<ArtifactComment | number> {
  const { agent, artifact, text } = item;
  const known = submittedNotes.get(item.id)?.server?.rev;
  if (!item.copied) {
    const current = await createComment(agent, artifact, {
      ...item.anchor,
      text,
      id: item.id,
    });
    if (typeof current === "number") return current;
    if (current.status !== "draft" && current.text === text) return current;
    if (
      current.status === "draft" &&
      (current.text === text ||
        current.rev === item.rev ||
        current.rev === known)
    )
      return updateComment(agent, artifact, item.id, {
        rev: current.rev,
        status: "resolved",
        text,
      });
    item.copied = true;
    keep();
  }
  for (;;) {
    const copy = await createComment(agent, artifact, {
      ...item.anchor,
      text,
      id: item.replacement,
    });
    if (typeof copy === "number") return copy;
    if (copy.text === text)
      return copy.status !== "draft"
        ? copy
        : updateComment(agent, artifact, copy.id, {
            rev: copy.rev,
            status: "resolved",
            text,
          });
    // Another device edited the copy too: keep it, and copy again.
    item.replacement = newServerId();
    keep();
  }
}
/** The ids a submitted comment may end up under; a copied one's original is another device's draft. */
const ownIds = (item: SubmittedComment) =>
  item.copied ? [item.replacement] : [item.id, item.replacement];
function showMarked(thread: Thread, comment: ArtifactComment): void {
  const list = comment.status === "resolved" ? thread.resolved : thread.shared;
  if (!list.some((shown) => shown.id === comment.id)) list.push(comment);
}
/** Submitted comments the agent has but the Artifact couldn't mark sent yet, kept in this browser until marked or expired. */
const UNMARKED = "recurse-unmarked-comments-v1";
function unmarkedBatches(): SubmittedComments[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(UNMARKED) || "[]");
    return Array.isArray(saved)
      ? saved.filter(
          (batch) => validSubmitted(batch) && batch.until > Date.now(),
        )
      : [];
  } catch {
    return [];
  }
}
function storeUnmarked(change: (batches: SubmittedComments[]) => void): void {
  const batches = unmarkedBatches();
  change(batches);
  const kept = batches.filter((batch) => batch.items.length);
  try {
    if (kept.length) localStorage.setItem(UNMARKED, JSON.stringify(kept));
    else localStorage.removeItem(UNMARKED);
  } catch {}
}
const unmarked = () => unmarkedBatches().flatMap((batch) => batch.items);
const remarking = new Set<string>();
/** Mark this Artifact's given-up comments sent; failures stay quiet unless the reader asked. */
async function remark(thread: Thread, asked: boolean): Promise<void> {
  const key = threadKey(thread.agent, thread.artifact);
  const items = unmarked().filter(
    (item) => item.agent === thread.agent && item.artifact === thread.artifact,
  );
  if (!items.length || remarking.has(key) || unloading) return;
  remarking.add(key);
  let failed = false;
  for (const item of items) {
    const replace = (keep: SubmittedComment | null) =>
      storeUnmarked((batches) => {
        for (const batch of batches)
          batch.items = batch.items.flatMap((other) =>
            other.id !== item.id ? [other] : keep ? [keep] : [],
          );
      });
    let reply = 0 as ArtifactComment | number;
    await enqueue(thread.agent, async () => {
      reply = await markItem(item, () => replace(item));
    });
    if (typeof reply === "number" && (transient(reply) || reply === 409)) {
      failed = true;
      continue;
    }
    replace(null);
    if (typeof reply !== "number") showMarked(thread, reply);
  }
  remarking.delete(key);
  if (failed && asked)
    fail(
      thread,
      "unmarked",
      "Couldn’t mark these comments sent. Try again later.",
    );
  else if (!failed) succeed(thread, "unmarked");
  rerenderShown(thread.agent, thread.artifact);
}
async function markBatch(
  batch: { until: number; items: SubmittedComment[] },
  keep: () => void,
  last: boolean,
) {
  if (Date.now() > batch.until) return;
  const failed: SubmittedComment[] = [];
  for (const item of batch.items) {
    if (unloading) throw new Error("Page closing");
    let reply = 0 as ArtifactComment | number;
    // A save of this note still in flight finishes first.
    await enqueue(item.agent, async () => {
      for (let attempt = 0; attempt < 3; attempt++) {
        reply = await markItem(item, keep);
        if (reply !== 409) break;
      }
    });
    const thread = threadOf(item.agent, item.artifact);
    if (typeof reply === "number") {
      if (transient(reply) || reply === 409) failed.push(item);
      continue;
    }
    submittedNotes.delete(item.id);
    if (thread) showMarked(thread, reply);
  }
  if (!failed.length) return;
  if (!last) throw new Error("Some comments weren’t marked sent");
  storeUnmarked((batches) =>
    batches.push({ until: batch.until, items: failed }),
  );
}
/** Delete the drafts of discarded comments, unless another device changed them since. */
async function discardBatch(batch: { items: SubmittedComment[] }) {
  let retry = false;
  for (const item of batch.items)
    await enqueue(item.agent, async () => {
      const listed = await listComments(item.agent, item.artifact);
      if (typeof listed === "number") {
        retry ||= transient(listed);
        return;
      }
      // A save in flight at Submit may have raised the revision.
      const known = submittedNotes.get(item.id)?.server?.rev;
      const draft = listed.find(
        (comment) =>
          comment.id === item.id &&
          comment.status === "draft" &&
          (comment.text === item.text ||
            comment.rev === item.rev ||
            comment.rev === known),
      );
      if (draft)
        retry ||= transient(
          await deleteComment(item.agent, item.artifact, draft.id, draft.rev),
        );
    });
  if (retry) throw new Error("Some drafts weren’t deleted");
}

/** What the comment outbox needs to mark these notes sent once the agent has them. */
export function submittedComments(
  notes: Comment[],
): { until: number; items: SubmittedComment[] } | undefined {
  const items = notes.flatMap((note) => {
    const thread = threadOf(note.agentId, note.artifactId);
    // Only Artifacts-pane notes have a thread; one not listed yet may still have a draft.
    if (guest || (!thread && !note.serverId) || thread?.unsupported) return [];
    note.serverId ??= newServerId();
    return [
      {
        agent: note.agentId,
        artifact: note.artifactId,
        id: note.serverId,
        replacement: newServerId(),
        rev: note.server?.rev ?? 1,
        text: note.text.trim(),
        anchor: anchorOf(note),
      },
    ];
  });
  return items.length ? { until: Date.now() + MARK_FOR, items } : undefined;
}
/** Stop saving submitted notes; the outbox marks them sent. */
export function markSent(notes: Comment[]): void {
  for (const note of notes) {
    leaving.add(note);
    if (note.serverId) submittedNotes.set(note.serverId, note);
  }
}

/** The reader's latest Resolve or Undo of a comment, which a slower reply must not undo. */
const chosen = new WeakMap<
  ArtifactComment,
  { status: ArtifactComment["status"] }
>();
function resolve(
  pane: CommentPane,
  comment: ArtifactComment,
  status: "resolved" | "sent",
): void {
  const thread = threadOf(pane._rs.agentId!, pane._rs.selId!);
  if (!thread) return;
  const before = comment.status;
  const unlist = () => {
    const at = thread.resolved.indexOf(comment);
    if (at >= 0) thread.resolved.splice(at, 1);
  };
  const list = () => {
    if (!thread.resolved.includes(comment)) thread.resolved.push(comment);
  };
  comment.status = status;
  const choice = { status };
  chosen.set(comment, choice);
  if (status === "resolved") list();
  else {
    unlist();
    if (!thread.shared.includes(comment)) thread.shared.push(comment);
  }
  renderers.get(pane)?.(pane);
  void enqueue(thread.agent, async () => {
    const reply = await updateComment(
      thread.agent,
      thread.artifact,
      comment.id,
      { rev: comment.rev, status },
    );
    if (typeof reply !== "number") {
      Object.assign(comment, reply);
      comment.status = chosen.get(comment)!.status;
    } else if (transient(reply)) {
      // Undone or redone since: that later request decides.
      if (chosen.get(comment) !== choice) return;
      comment.status = before;
      if (status === "resolved") unlist();
      else list();
      thread.retries.push(() => {
        if (chosen.get(comment) === choice) resolve(pane, comment, status);
      });
      return fail(
        thread,
        comment,
        status === "resolved"
          ? "Couldn’t resolve the comment."
          : "Couldn’t reopen the comment.",
      );
    } else await refresh(thread);
    succeed(thread, comment);
    rerenderShown(thread.agent, thread.artifact);
  });
}

const fingerprint = (items: ArtifactComment[]) =>
  items.map((item) => `${item.id}:${item.rev}:${item.status}`).join();

/**
 * Merge the server's comments: its drafts win unless this tab edited them
 * since. Answers whether anything shown changed, or null when unreachable.
 */
async function pull(thread: Thread): Promise<boolean | null> {
  const { agent, artifact } = thread;
  thread.stale = false;
  const listed = await listComments(agent, artifact);
  if (typeof listed === "number") {
    // A server without comment storage, or a deleted Artifact, has none.
    if (listed !== 404 && listed !== 405) return null;
    thread.unsupported = true;
    return false;
  }
  thread.loaded = true;
  thread.unsupported = false;
  const before = fingerprint(thread.shared);
  thread.shared = listed.filter((item) => item.status === "sent");
  // Guests only read; their drafts and this browser's sends aren't theirs to show.
  if (guest) return before !== fingerprint(thread.shared);
  const submitted = new Set(
    [...submittedArtifactComments(), ...unmarked()].flatMap(ownIds),
  );
  const drafts = new Map(
    listed
      .filter(
        (item) =>
          item.mine &&
          item.status === "draft" &&
          !deleting.has(item.id) &&
          !submitted.has(item.id),
      )
      .map((item) => [item.id, item]),
  );
  let changed = false;
  const edited = editedComment();
  for (const note of stagedNotes(agent)) {
    if (note.artifactId !== artifact || !note.serverId) continue;
    const remote = drafts.get(note.serverId);
    drafts.delete(note.serverId);
    if (!note.server) {
      // Its first save reached the server, but the reply didn't come back.
      if (!remote) continue;
      note.server = { id: remote.id, rev: remote.rev, text: remote.text };
      succeed(thread, note);
    } else if (remote) {
      if (remote.rev === note.server.rev) continue;
      if (note.text.trim() === note.server.text) note.text = remote.text;
      note.server = { id: remote.id, rev: remote.rev, text: remote.text };
    } else if (note.text.trim() !== note.server.text) {
      // Sent or deleted elsewhere after this tab changed it: keep it as new.
      note.server = note.serverId = undefined;
    } else if (note === edited) {
      thread.recheck = true;
      continue;
    } else {
      cmap(commentKey(agent, artifact, note.page)!).delete(note.cid);
      note.crop?.release();
    }
    changed = true;
  }
  for (const remote of drafts.values()) {
    const cid = newCommentId();
    cmap(commentKey(agent, artifact, remote.page)!).set(cid, {
      cid,
      agentId: agent,
      artifactId: artifact,
      version: remote.version,
      page: remote.page,
      title: thread.title,
      quote: remote.quote,
      textRange: remote.text_range && { ...remote.text_range, rendered: true },
      text: remote.text,
      box: remote.box,
      server: { id: remote.id, rev: remote.rev, text: remote.text },
      serverId: remote.id,
    });
    changed = true;
  }
  if (changed) saveComments(agent);
  return changed || before !== fingerprint(thread.shared);
}
async function refresh(thread: Thread): Promise<void> {
  if (await pull(thread)) rerenderShown(thread.agent, thread.artifact);
}

function threadFor(agent: string, artifact: string): Thread {
  const key = threadKey(agent, artifact);
  const thread = threads.get(key) ?? {
    agent,
    artifact,
    title: "",
    shared: [],
    resolved: [],
    loaded: false,
    unsupported: false,
    stale: true,
    loading: false,
    recheck: false,
    failures: new Map(),
    retries: [],
  };
  threads.delete(key);
  threads.set(key, thread);
  prune();
  return thread;
}
/** Forget the least recently shown idle threads beyond the limit. */
function prune(): void {
  const newest = [...threads.keys()].at(-1);
  for (const [key, item] of threads) {
    if (threads.size <= MAX_THREADS) break;
    if (
      key !== newest &&
      !item.loading &&
      !item.failures.size &&
      !item.retries.length
    )
      threads.delete(key);
  }
}
const deferred = new WeakSet<CommentPane>();
/** Repainting highlights would drop a selection the reader is making. */
function selecting(pane: CommentPane): boolean {
  const selection = document.getSelection();
  return (
    (!!selection?.rangeCount &&
      !selection.isCollapsed &&
      pane.contains(selection.anchorNode)) ||
    !!document.querySelector(".report-comment-popover:not([hidden])")
  );
}
function rerenderShown(agent: string, artifact: string): void {
  const pane = artifactMount.current;
  if (
    !pane?.isConnected ||
    pane._rs.agentId !== agent ||
    pane._rs.selId !== artifact ||
    deferred.has(pane)
  )
    return;
  if (!selecting(pane)) return renderers.get(pane)?.(pane);
  deferred.add(pane);
  const retry = () => {
    if (selecting(pane)) return;
    document.removeEventListener("selectionchange", retry);
    deferred.delete(pane);
    rerenderShown(agent, artifact);
  };
  document.addEventListener("selectionchange", retry);
}
function load(thread: Thread): void {
  thread.loading = true;
  let changed: boolean | null = false;
  void enqueue(thread.agent, async () => {
    changed = await pull(thread);
    if (changed !== null && !guest) await save(thread.agent);
  }).then(() => {
    thread.loading = false;
    if (changed === null)
      fail(thread, "load", "Couldn’t load this Artifact’s comments.");
    else {
      if (changed) rerenderShown(thread.agent, thread.artifact);
      succeed(thread, "load");
      if (!guest) void remark(thread, false);
    }
    // A revision that arrived while this list was in flight needs another.
    const pane = artifactMount.current;
    if (
      changed !== null &&
      thread.stale &&
      pane?._rs.agentId === thread.agent &&
      pane._rs.selId === thread.artifact
    )
      load(thread);
  });
}

const sentRanges = new Map<CommentPane, Range[]>();
/** Unsent comments' marks split text nodes during the same render, so find ranges after it. */
function highlight(pane: CommentPane, items: ArtifactComment[]): void {
  if (typeof Highlight === "undefined") return;
  queueMicrotask(() => {
    const root = commentRoot(pane);
    sentRanges.set(
      pane,
      items.flatMap(
        (item) =>
          (root &&
            !item.box &&
            item.author.kind !== "agent" &&
            findQuote(root, {
              quote: item.quote,
              textRange: item.text_range,
            } as Comment)) ||
          [],
      ),
    );
    for (const shown of sentRanges.keys())
      if (!shown.isConnected) sentRanges.delete(shown);
    CSS.highlights.set(
      "artifact-sent-comment",
      new Highlight(...[...sentRanges.values()].flat()),
    );
  });
}
/** Submitted comments not yet marked sent, shown as sent; the outbox's are still sending. */
function pendingCards(
  thread: Thread,
  items: SubmittedComment[],
): ArtifactComment[] {
  const shown = new Set(
    [...thread.shared, ...thread.resolved].map((item) => item.id),
  );
  return items
    .filter(
      (item) =>
        item.agent === thread.agent &&
        item.artifact === thread.artifact &&
        !ownIds(item).some((id) => shown.has(id)),
    )
    .map((item) => ({
      ...item.anchor,
      id: ownIds(item)[0]!,
      author: { kind: "operator", name: "Owner" },
      mine: true,
      status: "sent",
      text: item.text,
      rev: 0,
      created: 0,
      updated: 0,
    }));
}

const KINDS = { operator: "Owner", guest: "Guest", agent: "Agent" };
/** Who wrote a comment, with what kind of author they are unless the name already says it. */
function authorOf({ mine, author }: ArtifactComment): string {
  const kind = KINDS[author.kind];
  return mine
    ? "You"
    : author.kind === "operator" || author.name === kind
      ? kind
      : `${author.name} · ${kind}`;
}

/** Load this Artifact's comments once per change; underline and list its sent ones. */
export function sharedComments(
  pane: CommentPane,
  rerender: Rerender,
): TemplateResult[] {
  const agent = pane._rs.agentId,
    artifact = pane._rs.selId,
    info = displayedInfo(pane);
  if (pane.dataset.pane !== "report" || !agent || !artifact || !info) {
    highlight(pane, []);
    return [];
  }
  renderers.set(pane, rerender);
  const thread = threadFor(agent, artifact);
  for (const other of threads.values())
    if (other !== thread) other.resolved = [];
  thread.title = info.title;
  if (thread.stale && !thread.loading) load(thread);
  const page = pane._rs.selectedPage ?? undefined;
  const sending = guest
    ? []
    : pendingCards(thread, submittedArtifactComments());
  const kept = guest ? [] : pendingCards(thread, unmarked());
  const pending = [...sending, ...kept];
  const shown = [...thread.shared, ...pending].filter(
    (item) => item.status === "sent" && item.page === page,
  );
  const text = shown.some((item) => item.version !== info.version)
    ? (commentRoot(pane)?.textContent ?? "")
    : "";
  const label = (item: ArtifactComment) =>
    item.quote.length > 80 ? `${item.quote.slice(0, 77)}…` : item.quote;
  const cards = shown.map((item) => {
    const earlier = item.version !== info.version && !text.includes(item.quote);
    return html`<div
      class="report-comment report-comment-sent"
      data-cid=${`s:${item.id}`}
    >
      <blockquote
        class="report-comment-quote"
        .textContent=${item.quote}
      ></blockquote>
      <p class="report-comment-body" .textContent=${item.text}></p>
      <div class="report-comment-foot">
        <span class="report-comment-meta"
          >${authorOf(item)}${earlier
            ? " · On an earlier version"
            : ""}${sending.includes(item) ? " · Sending" : ""}</span
        >
        ${guest
          ? ""
          : html`<button
              type="button"
              class="btn sm quiet"
              aria-label=${`Resolve comment on “${label(item)}”`}
              ?disabled=${pending.includes(item)}
              @click=${() => resolve(pane, item, "resolved")}
            >
              Resolve
            </button>`}
      </div>
    </div>`;
  });
  const resolved = thread.resolved
    .filter((item) => item.page === page)
    .map(
      (item) =>
        html`<div class="report-comment report-comment-resolved" role="status">
          <span class="report-comment-meta">Resolved “${label(item)}”</span>
          <button
            type="button"
            class="btn sm quiet"
            aria-label=${`Undo resolving “${label(item)}”`}
            @click=${() => resolve(pane, item, "sent")}
          >
            Undo
          </button>
        </div>`,
    );
  highlight(pane, shown);
  const retry = () => {
    thread.failures.clear();
    for (const again of thread.retries.splice(0)) again();
    rerender(pane);
    if (!thread.loading) load(thread);
  };
  const error = thread.failures.values().next().value?.message;
  return [
    ...(error
      ? [
          html`<p class="report-comment-error" role="alert">
            ${error}
            <button type="button" class="btn sm quiet" @click=${retry}>
              Retry
            </button>
          </p>`,
        ]
      : []),
    ...(kept.length
      ? [
          html`<p class="report-comment-meta" role="status">
            The agent has these comments, but they couldn’t be marked sent on
            the Artifact.
            <button
              type="button"
              class="btn sm quiet"
              @click=${() => void remark(thread, true)}
            >
              Retry
            </button>
          </p>`,
        ]
      : []),
    ...cards,
    ...resolved,
  ];
}

if (!guest) {
  commentHooks.saved = scheduleSave;
  commentHooks.dropped = (notes) => {
    for (const note of notes) {
      leaving.add(note);
      if (!note.serverId) continue;
      deleting.add(note.serverId);
      void enqueue(note.agentId, () => removeDraft(note));
    }
  };
  artifactCommentSends.mark = markBatch;
  artifactCommentSends.discard = discardBatch;
  artifactCommentSends.changed = () => {
    const pane = artifactMount.current;
    if (pane?._rs.agentId && pane._rs.selId)
      rerenderShown(pane._rs.agentId, pane._rs.selId);
  };
  // The hook runs while the editor is still on screen.
  commentHooks.editClosed = () =>
    queueMicrotask(() => {
      for (const thread of threads.values())
        if (thread.recheck) {
          thread.recheck = false;
          thread.stale = true;
          if (!thread.loading) rerenderShown(thread.agent, thread.artifact);
        }
    });
}
artifactRevisionListeners.add((agent) => {
  for (const thread of threads.values())
    if (thread.agent === agent) thread.stale = true;
  const pane = artifactMount.current,
    artifact = pane?._rs.selId,
    thread = artifact && threadOf(agent, artifact);
  if (pane?._rs.agentId === agent && thread && !thread.loading) load(thread);
});
