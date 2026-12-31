// Artifact comment threads, kept on the Artifact's server and highlighted in the shown version; wide
// panes show cards beside the text, narrow ones open a thread from its highlight or the comment bar.
// New comments and replies are the author's drafts until Submit sends them all to the pane's agent in
// one chat message. A thread stays until resolved; Resolve briefly offers Undo.
import { html, nothing, render, type TemplateResult } from "lit";
import { live } from "lit/directives/live.js";
import { repeat } from "lit/directives/repeat.js";
import { unsafeHTML } from "lit/directives/unsafe-html.js";
import { can, guest, personName, reader } from "../access.js";
import { isTextEditorTarget } from "../../src/shared/keyboard_target.js";
import { CHECK_ICON, NEXT_ICON, PREVIOUS_ICON } from "../icons.js";
import {
  type ThreadComment,
  threadStore,
  newServerId,
  documentKey,
  documentId,
  OFF,
} from "./thread-store.js";
import { anchorIn, clearAnchors } from "./comment-anchors.js";
import { stepComment, visitComment } from "./comment-navigation.js";
import {
  closeReply,
  commentsChanged,
  deleteDraft,
  load,
  nextPlace,
  retrySync,
  UNDELIVERED,
  saveDraft,
  textProblem,
  setThreadStatus,
  storeFor,
  type CommentStore as Store,
} from "./comment-sync.js";
import { IMAGE_FAILED_EVENT } from "../document-media/index.js";
import { imageCommentHint, revealImageBox } from "../image-preview/index.js";
import {
  displayedInfo,
  type Comment,
  type CommentPane,
} from "./comment-state.js";
import { pendingSubmits } from "./comment-outbox.js";
import { commentRoot } from "./selection-comments.js";
import {
  type Thread,
  compose,
  byId,
  drafts,
  visibleDrafts,
  isDraft,
} from "./thread-message.js";

interface Resolution {
  doc: CommentPane["_notes"]["contentInfo"];
  item: ThreadComment;
  timer?: number;
  expired?: boolean;
}
interface View {
  resolution?: Resolution;
  artifact: string | null;
  active: string | null;
  threads: Thread[];
  wide: boolean;
}

/** Below this pane width, threads open under the comment bar instead of beside the text. */
const MARGIN_MIN_WIDTH = 720;
const views = new WeakMap<CommentPane, View>();
const painted = new Map<CommentPane, { all: Range[]; active: Range[] }>();

function viewOf(pane: CommentPane): View {
  let view = views.get(pane);
  if (!view) {
    view = {
      artifact: null,
      active: null,
      threads: [],
      wide: false,
    };
    views.set(pane, view);
    observe(pane);
  }
  if (view.artifact !== pane._notes.selId) {
    view.artifact = pane._notes.selId;
    view.active = null;
  }
  return view;
}

export const threadPanes = new Set<CommentPane>();
const visiblePanes = () =>
  [...threadPanes, document.querySelector<CommentPane>(".image-view")].filter(
    (pane): pane is CommentPane =>
      !!pane?.isConnected && !!pane._notes?.threads,
  );
function keyOf(pane: CommentPane, id: string) {
  return documentKey(pane._notes.threads!.name, id);
}
// An open image can outlive the registration that told us where its drafts are.
const holders = new WeakMap<
  CommentPane,
  { key: string; agent: string; holder: string }
>();
function holder(pane: CommentPane, agent: string, key: string) {
  const store = threadStore(key);
  if (store) {
    const holder = store.holder(agent, documentId(key));
    holders.set(pane, { key, agent, holder });
    return holder;
  }
  const last = holders.get(pane);
  return last?.agent === agent && last.key === key ? last.holder : agent;
}
function storeOf(pane: CommentPane, agent: string, id: string) {
  const key = keyOf(pane, id);
  return storeFor(holder(pane, agent, key), key);
}
function shown(store: Store): CommentPane[] {
  return visiblePanes().filter(
    (pane) =>
      pane._notes.selId &&
      pane._notes.agentId &&
      keyOf(pane, pane._notes.selId) === store.artifact &&
      holder(pane, pane._notes.agentId, store.artifact) === store.agent,
  );
}
export function refreshStore(name: string) {
  for (const pane of visiblePanes())
    if (pane._notes.threads?.name === name) renderThreads(pane);
}
/** Repainting moves the text, which would end a selection the reader is making, so wait for it to end. */
const deferred = new WeakSet<CommentPane>();
let pressed = false;
document.addEventListener("pointerdown", () => (pressed = true), true);
for (const type of ["pointerup", "pointercancel"])
  document.addEventListener(type, () => (pressed = false), true);
function selecting(pane: CommentPane): boolean {
  const selection = document.getSelection();
  return (
    pressed ||
    (!!selection?.rangeCount &&
      !selection.isCollapsed &&
      pane.contains(selection.anchorNode))
  );
}
function rerender(store: Store, immediate?: CommentPane): void {
  for (const pane of shown(store)) {
    if (pane === immediate) renderThreads(pane);
    else refresh(pane, store);
  }
}
function refresh(pane: CommentPane, store: Store) {
  if (deferred.has(pane)) return;
  if (!selecting(pane)) return renderThreads(pane);
  deferred.add(pane);
  const retry = () => {
    if (selecting(pane)) return;
    document.removeEventListener("selectionchange", retry);
    document.removeEventListener("pointerup", retry);
    deferred.delete(pane);
    rerender(store);
  };
  const signal = observed.get(pane)?.signal;
  document.addEventListener("selectionchange", retry, { signal });
  document.addEventListener("pointerup", retry, { signal });
}

commentsChanged.render = rerender;
commentsChanged.shown = (store) => shown(store).length > 0;

/** A comment as it looks before the server has it. */
function newDraft(
  store: Store,
  anchor: Pick<ThreadComment, "version" | "quote"> & Partial<ThreadComment>,
): ThreadComment {
  const created = Math.max(
    Date.now(),
    ...store.comments.map((item) => item.created + 1),
  );
  return {
    ...anchor,
    id: newServerId(),
    author: { kind: guest ? "guest" : "operator", name: "" },
    mine: true,
    status: "draft",
    text: anchor.text ?? "",
    rev: 0,
    created,
    updated: created,
  };
}

export function post(pane: CommentPane, note: Comment, leaving: boolean) {
  const store = storeOf(pane, note.agentId, note.artifactId);
  const { version, page, quote, box, text } = note;
  if (!leaving) {
    if (!displayedInfo(pane))
      return "This document changed. Select the text again.";
    const source = threadStore(store.artifact);
    if (!source) return OFF;
    if (store.drafts === false) {
      void load(store);
      return "This Doc’s server can’t keep unsent comments. Update Recurse there, then comment again.";
    }
    const problem = textProblem(text, source.maxLength);
    if (problem) return problem;
    dismissResolution(pane);
  }
  const range = note.textRange;
  const item = newDraft(store, {
    version,
    page,
    quote,
    box,
    text_range: range && { start: range.start, end: range.end },
    text,
  });
  saveDraft(
    store,
    item,
    threadStore(store.artifact) ? undefined : note.agentId,
  );
  if (leaving) return () => rerender(store);
  const view = viewOf(pane);
  if (view.wide && pane._notes.selId === note.artifactId) view.active = item.id;
  return () => rerender(store, pane);
}

/** Earlier Submits go to the agent being viewed if both the maker and the agent they came from are gone. */
function sendWaitingFrom(pane: CommentPane, store: Store) {
  for (const send of pendingSubmits(store.agent, store.artifact))
    send.sendFrom(pane._notes.agentId!);
}

/**
 * Send the reader's drafts to the pane's agent in one message. This browser keeps the message until
 * the server marks the drafts sent and the agent has it, so a retry or reload sends each comment once.
 */
function submit(pane: CommentPane, store: Store) {
  const recipient = threadStore(store.artifact)?.recipient(
    pane._notes.agentId!,
    documentId(store.artifact),
  );
  const info = displayedInfo(pane);
  if (!recipient || !info) return;
  store.submitError = null;
  const view = viewOf(pane);
  for (const [id, text] of store.editing)
    if (byId(store, id)?.text === text.trim()) store.editing.delete(id);
  const editing = [...store.editing.keys()]
    .map((id) => byId(store, id))
    .find((item) => item && isDraft(item));
  if (editing) {
    const root = editing.reply_to ? byId(store, editing.reply_to) : editing;
    if (root?.page !== (pane._notes.selectedPage ?? undefined)) {
      store.submitError = `Save or cancel your edit on ${root?.page ?? "the first page"}, then submit.`;
      return rerender(store);
    }
    store.submitError = "Save or cancel your edit, then submit.";
    return activate(pane, root?.id ?? editing.id, true);
  }
  const items = drafts(store, view.threads);
  if (!items.length) return;
  const message = compose(pane, recipient, info, store, items, view.threads, {
    agent: pane._notes.agentId!,
    holder: store.agent,
    artifact: store.artifact,
    batch: newServerId(),
    who: reader,
    at: nextPlace(store),
    comments: items.map(({ id, rev }) => ({ id, rev })),
  });
  sendWaitingFrom(pane, store);
  if (!message.send()) {
    message.cancel();
    store.submitError =
      "Couldn’t keep your comments in this browser to send them. Try again.";
  }
  rerender(store, pane);
}

/** Show on the card why this text can't be saved; the field stays open. */
function refuseText(
  store: Store,
  { id, reply_to }: ThreadComment,
  text: string,
): boolean {
  const problem = threadStore(store.artifact)
    ? textProblem(text, threadStore(store.artifact)?.maxLength)
    : OFF;
  if (problem) store.errors.set(reply_to ?? id, problem);
  return !!problem;
}

function reply(pane: CommentPane, store: Store, root: ThreadComment) {
  const text = store.replying.get(root.id)?.trim();
  const info = displayedInfo(pane);
  if (!text || !info) return;
  if (refuseText(store, root, text)) return rerender(store, pane);
  dismissResolution(pane);
  const { version, page, quote, box, text_range } = root;
  closeReply(store, root.id);
  saveDraft(
    store,
    newDraft(store, {
      version: info.version ?? version,
      page,
      quote,
      box,
      text_range,
      reply_to: root.id,
      text,
    }),
  );
  rerender(store, pane);
}

export function dismissResolution(pane: CommentPane) {
  const view = views.get(pane);
  if (!view?.resolution) return;
  clearTimeout(view.resolution.timer);
  view.resolution = undefined;
  renderThreadBar(pane);
}

function expireResolution(pane: CommentPane) {
  const view = views.get(pane);
  const notice = view?.resolution;
  if (!notice?.expired) return;
  if (!pane.querySelector(".comment-resolved:is(:hover, :focus-within)"))
    dismissResolution(pane);
}

function setStatus(
  pane: CommentPane,
  store: Store,
  root: ThreadComment,
  status: "resolved" | "sent",
) {
  dismissResolution(pane);
  if (status === "resolved")
    viewOf(pane).resolution = { doc: displayedInfo(pane), item: root };
  setThreadStatus(store, root, status);
  rerender(store, pane);
}

const KINDS = { operator: "Owner", guest: "Guest", agent: "Agent" };
/** Who wrote a comment, with what kind of author they are unless the name already says it. */
function authorOf({ mine, author }: ThreadComment): string {
  const kind = KINDS[author.kind];
  // Invariant: everyone signed in shares one author, so only a typed name tells them apart.
  if (author.typed && !(mine && author.name === personName()))
    return author.name;
  return mine
    ? "You"
    : author.kind === "operator" || author.name === kind
      ? kind
      : `${author.name} · ${kind}`;
}
const short = (quote: string) =>
  quote.length > 80 ? `${quote.slice(0, 77)}…` : quote;
const sendShortcut = (event: KeyboardEvent) =>
  event.key === "Enter" &&
  !event.isComposing &&
  (event.metaKey || event.ctrlKey) &&
  !event.altKey &&
  !event.shiftKey;

/** The open threads on the shown page, in document order, each placed in the shown version. */
function locate(pane: CommentPane, store: Store): Thread[] {
  const root = commentRoot(pane);
  if (!root) return [];
  const page = pane._notes.selectedPage ?? undefined;
  const version = displayedInfo(pane)?.version ?? undefined;
  const roots = store.comments.filter(
    (item) =>
      !item.reply_to &&
      item.page === page &&
      (item.status !== "resolved" ||
        store.replying.get(item.id) ||
        store.comments.some(
          (reply) => reply.reply_to === item.id && isDraft(reply),
        )),
  );
  const threads = roots
    .filter((item) => !pane._notes.docImage || item.box)
    .map((item) => ({
      root: item,
      replies: store.comments
        .filter((reply) => reply.reply_to === item.id)
        .sort((a, b) => a.created - b.created),
      anchor: anchorIn(root, item, version),
    }));
  clearAnchors(
    root,
    new Set(threads.flatMap(({ anchor }) => (anchor.box ? [anchor.box] : []))),
  );
  return threads
    .filter((thread) => !pane._notes.docImage || thread.anchor.box)
    .sort(
      (a, b) =>
        a.anchor.range.compareBoundaryPoints(
          Range.START_TO_START,
          b.anchor.range,
        ) || a.root.created - b.root.created,
    );
}

function paint(pane: CommentPane, view: View): void {
  if (typeof Highlight === "undefined") return;
  const text = view.threads.filter(
    (thread) => !thread.anchor.gone && !thread.anchor.box,
  );
  painted.set(pane, {
    all: text.map((thread) => thread.anchor.range),
    active: text
      .filter((thread) => thread.root.id === view.active)
      .map((thread) => thread.anchor.range),
  });
  repaintHighlights();
  for (const thread of view.threads)
    thread.anchor.box?.toggleAttribute(
      "data-active",
      thread.root.id === view.active,
    );
}
function repaintHighlights() {
  if (typeof Highlight === "undefined") return;
  for (const other of painted.keys())
    if (!other.isConnected) painted.delete(other);
  const ranges = [...painted.values()];
  CSS.highlights.set(
    "artifact-comment",
    new Highlight(...ranges.flatMap((item) => item.all)),
  );
  CSS.highlights.set(
    "artifact-comment-active",
    new Highlight(...ranges.flatMap((item) => item.active)),
  );
}

/** Make `id` the current thread, showing its passage and card. */
function activate(pane: CommentPane, id: string | null, reveal = false) {
  const view = viewOf(pane);
  view.active = id;
  renderThreads(pane);
  if (!id) return;
  if (!reveal) return visitComment(pane, id, view.threads);
  const thread = view.threads.find((item) => item.root.id === id);
  const node = thread?.anchor.range.startContainer;
  const target =
    thread?.anchor.box ??
    (node instanceof Element ? node : node?.parentElement);
  if (target && !revealImageBox(target))
    target.scrollIntoView({ block: "center", inline: "nearest" });
  pane
    .querySelector<HTMLElement>(
      `.comment-thread[data-thread="${CSS.escape(id)}"]`,
    )
    ?.scrollIntoView({ block: "nearest", inline: "nearest" });
  visitComment(pane, id, view.threads);
}

/** A text box that saves on Cmd/Ctrl+Enter and closes on Escape while empty. */
function noteFieldT(
  id: string,
  label: string,
  value: string,
  input: (text: string) => void,
  save: () => void,
  cancel: () => void,
  saveLabel: string,
): TemplateResult {
  return html`<div class="comment-field">
    <textarea
      id=${id}
      aria-label=${label}
      class="text-field report-comment-input"
      rows="2"
      .value=${live(value)}
      @input=${(event: Event) => {
        const text = (event.target as HTMLTextAreaElement).value;
        input(text);
        const button = (
          event.target as Element
        ).parentElement?.querySelector<HTMLButtonElement>(
          ".comment-field-save",
        );
        if (button) button.disabled = !text.trim();
      }}
      @keydown=${(event: KeyboardEvent) => {
        if (sendShortcut(event)) {
          event.preventDefault();
          event.stopPropagation();
          save();
        } else if (
          event.key === "Escape" &&
          !(event.target as HTMLTextAreaElement).value.trim()
        ) {
          event.preventDefault();
          event.stopPropagation();
          cancel();
        }
      }}
    ></textarea>
    <div class="report-comment-foot">
      <button type="button" class="btn sm quiet" @click=${cancel}>
        Cancel
      </button>
      <button
        type="button"
        class="btn sm primary comment-field-save"
        ?disabled=${!value.trim()}
        @click=${save}
      >
        ${saveLabel}
      </button>
    </div>
  </div>`;
}

const editFieldId = (pane: CommentPane, item: ThreadComment) =>
  `artifact-edit-${item.id}${pane._notes.docImage ? "-image" : ""}`;

function queued(pane: CommentPane, store: Store) {
  const pending = pendingSubmits(store.agent, store.artifact);
  const missingCrop = pending.find((send) => send.failed && send.missingCrop);
  const [first] = pending;
  const unsynced = !threadStore(store.artifact)
    ? OFF
    : (store.unsynced ?? (first?.stalled ? UNDELIVERED : null));
  const problem = missingCrop
    ? {
        text: "Couldn’t keep a box comment’s image in this browser.",
        action: "Submit without images",
        retry: () => {
          sendWaitingFrom(pane, store);
          missingCrop.retry(true);
        },
      }
    : unsynced
      ? {
          text: unsynced,
          action: "Retry",
          retry: () => {
            sendWaitingFrom(pane, store);
            retrySync(store);
          },
        }
      : store.failed
        ? {
            text: `Couldn’t load this ${threadStore(store.artifact)?.noun ?? "document"}’s comments.`,
            action: "Retry",
            retry: () => void load(store),
          }
        : null;
  return { pending, missingCrop, first, unsynced, problem };
}

function entryT(
  pane: CommentPane,
  store: Store,
  item: ThreadComment,
): TemplateResult {
  const draft = isDraft(item);
  const { pending, problem } = queued(pane, store);
  const edited = draft ? store.editing.get(item.id) : undefined;
  const stopEditing = () => {
    store.editing.delete(item.id);
    store.errors.delete(item.reply_to ?? item.id);
    rerender(store, pane);
  };
  return html`<div class="comment-entry" data-comment=${item.id}>
    <p class="report-comment-meta">
      ${authorOf(item)}${item.mine &&
      pending.some(({ ids }) => ids.has(item.id))
        ? html`<span class="comment-unsent">
            · ${problem?.text ?? "Sending…"}</span
          >`
        : draft
          ? html`<span class="comment-unsent"> · Not sent yet</span>`
          : item.mine
            ? html`<span
                class="comment-sent"
                role="img"
                aria-label="Sent"
                title="Sent"
                >${unsafeHTML(CHECK_ICON)}</span
              >`
            : nothing}
    </p>
    ${edited !== undefined
      ? noteFieldT(
          editFieldId(pane, item),
          item.reply_to ? "Edit your reply" : "Edit your comment",
          edited,
          (text) => store.editing.set(item.id, text),
          () => {
            const text = store.editing.get(item.id)?.trim();
            if (!text) return;
            if (refuseText(store, item, text)) return rerender(store, pane);
            if (text !== item.text) saveDraft(store, { ...item, text });
            stopEditing();
          },
          stopEditing,
          "Save",
        )
      : html`<p class="report-comment-body" .textContent=${item.text}></p>`}
  </div>`;
}

/** Edit and Delete for the thread's newest unsent item. */
function draftActionsT(
  pane: CommentPane,
  store: Store,
  view: View,
  { root }: Thread,
  item: ThreadComment,
): TemplateResult {
  const what = `${item.reply_to ? `reply “${short(item.text)}”` : "comment"} on “${short(root.quote)}”`;
  return html`<button
      type="button"
      class="btn sm quiet"
      aria-label=${`Edit unsent ${what}`}
      @click=${() => {
        store.editing.set(item.id, item.text);
        view.active = root.id;
        rerender(store, pane);
        pane
          .querySelector<HTMLElement>(`#${CSS.escape(editFieldId(pane, item))}`)
          ?.focus();
      }}
    >
      Edit
    </button>
    <button
      type="button"
      class="btn sm"
      aria-label=${`Delete unsent ${what}`}
      @click=${() => {
        deleteDraft(store, item);
        rerender(store, pane);
      }}
    >
      Delete
    </button>`;
}

/** Reply and Resolve, for a thread with nothing unsent. */
function threadActionsT(
  pane: CommentPane,
  store: Store,
  view: View,
  { root }: Thread,
  replyField: string,
): TemplateResult {
  const { id } = root;
  return html`${can("message")
    ? html`<button
        type="button"
        class="btn sm quiet"
        aria-label=${`Reply to comment on “${short(root.quote)}”`}
        @click=${() => {
          store.replying.set(id, "");
          view.active = id;
          rerender(store, pane);
          pane
            .querySelector<HTMLElement>(`#${CSS.escape(replyField)}`)
            ?.focus();
        }}
      >
        Reply
      </button>`
    : nothing}
  ${guest
    ? nothing
    : html`<button
        type="button"
        class="btn sm"
        aria-label=${`Resolve comment on “${short(root.quote)}”`}
        @click=${() => setStatus(pane, store, root, "resolved")}
      >
        Resolve
      </button>`}`;
}

/** A thread with one row of buttons: the open text field's own, Close with Edit and Delete under the unsent item they change, or Close with Reply and Resolve. */
function cardT(
  pane: CommentPane,
  store: Store,
  view: View,
  thread: Thread,
  close?: () => void,
): TemplateResult {
  const { root, replies, anchor } = thread;
  const { threads } = view;
  const id = root.id;
  const draft = store.replying.get(id);
  const replyField = `artifact-reply-${id}${pane._notes.docImage ? "-image" : ""}`;
  const error = store.errors.get(id);
  const items = [root, ...replies];
  const unsent = items.filter(isDraft);
  const editing = unsent.some((item) => store.editing.has(item.id));
  const closed = !editing && draft === undefined;
  const buttonsT = (actions: TemplateResult | typeof nothing) =>
    html`<div class="report-comment-foot">
      ${close
        ? html`<button
            type="button"
            class="btn sm quiet comment-thread-close"
            @click=${close}
          >
            Close
          </button>`
        : nothing}
      ${actions}
    </div>`;
  return html`<section
    class="report-comment comment-thread"
    data-thread=${id}
    @change=${() => {
      if (root.box)
        for (const other of shown(store))
          if (other !== pane) refresh(other, store);
    }}
    aria-label=${`Comment on “${short(root.quote)}”`}
    aria-current=${view.active === id ? "true" : nothing}
    @keydown=${(event: KeyboardEvent) => {
      if (event.key !== "Escape" || !close || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      close();
    }}
    @click=${(event: Event) => {
      if (
        view.active !== id &&
        !(event.target as Element).closest("button") &&
        !isTextEditorTarget(event.target)
      )
        activate(pane, id, true);
      else visitComment(pane, id, threads);
    }}
  >
    ${anchor.gone
      ? html`<p class="report-comment-meta comment-thread-gone">
          The commented ${root.box ? "image" : "text"} is no longer in this
          version
        </p>`
      : nothing}
    <blockquote
      class="report-comment-quote"
      .textContent=${root.quote}
    ></blockquote>
    ${items.map((item) => [
      entryT(pane, store, item),
      closed && item === unsent.at(-1)
        ? buttonsT(draftActionsT(pane, store, view, thread, item))
        : nothing,
    ])}
    ${error
      ? html`<p class="report-comment-error" role="alert">${error}</p>`
      : nothing}
    ${closed && !unsent.length
      ? buttonsT(
          root.status === "sent"
            ? threadActionsT(pane, store, view, thread, replyField)
            : nothing,
        )
      : nothing}
    ${editing || draft === undefined
      ? nothing
      : noteFieldT(
          replyField,
          "Your reply",
          draft,
          (text) => store.replying.set(id, text),
          () => reply(pane, store, root),
          () => {
            closeReply(store, id);
            rerender(store, pane);
          },
          "Reply",
        )}
  </section>`;
}

function barT(pane: CommentPane, store: Store, view: View): TemplateResult {
  const { threads } = view;
  const index = threads.findIndex((thread) => thread.root.id === view.active);
  const step = (by: -1 | 1) => {
    const next = stepComment(pane, threads, by);
    activate(pane, next.root.id, true);
  };
  const arrow = (by: -1 | 1) => {
    const label = by < 0 ? "Previous comment" : "Next comment";
    return html`<button
      type="button"
      class="icon-btn"
      aria-label=${label}
      title=${label}
      @click=${() => step(by)}
    >
      ${unsafeHTML(by < 0 ? PREVIOUS_ICON : NEXT_ICON)}
    </button>`;
  };
  const open =
    !view.wide && index >= 0
      ? cardT(pane, store, view, threads[index]!, () => activate(pane, null))
      : null;
  const notice = view.resolution;
  if (notice && notice.timer === undefined) {
    notice.timer = window.setTimeout(() => {
      notice.expired = true;
      expireResolution(pane);
    }, 8_000);
  }
  const resolved =
    notice && byId(store, notice.item.id)?.status === "resolved"
      ? notice.item
      : null;
  const unsent = store.comments.filter(isDraft).length;
  const otherDrafts =
    pane._notes.docImage && unsent > visibleDrafts(threads).length;
  const { pending, missingCrop, first, unsynced, problem } = queued(
    pane,
    store,
  );
  // Images upload once the drafts are marked sent, and only the first Submit is being tried.
  const withImages =
    unsynced &&
    !missingCrop &&
    (first?.failed || first?.stalled) &&
    first.submitted &&
    first.imagesOptional
      ? first
      : null;
  const on = threads.length || resolved || problem || unsent || pending.length;
  return html`<div
    class=${`report-sendbar comment-bar ${on ? "on" : ""}`}
    aria-label="Comments"
    role="region"
  >
    ${pane._notes.docImage && !open
      ? html`<span
          class="report-sendbar-note"
          data-image-comment-hint
          .textContent=${imageCommentHint(pane.dataset.imagePointer)}
        ></span>`
      : nothing}
    ${open ? html`<div class="comment-bar-thread">${open}</div>` : nothing}
    ${store.submitError
      ? html`<p class="report-comment-error" role="alert">
          ${store.submitError}
        </p>`
      : nothing}
    ${problem
      ? html`<p class="report-comment-error" role="alert">
          ${problem.text}
          <span class="report-comment-foot">
            <button type="button" class="btn sm quiet" @click=${problem.retry}>
              ${problem.action}
            </button>
            ${withImages
              ? html`<button
                  type="button"
                  class="btn sm quiet"
                  @click=${() => {
                    sendWaitingFrom(pane, store);
                    withImages.retry(true);
                  }}
                >
                  Submit without images
                </button>`
              : nothing}
          </span>
        </p>`
      : pending.length
        ? html`<p class="report-comment-meta" role="status">
            Sending your comments…
          </p>`
        : nothing}
    ${resolved
      ? html`<p
          class="report-comment-meta comment-resolved"
          role="status"
          @pointerleave=${() => expireResolution(pane)}
          @focusout=${() => expireResolution(pane)}
        >
          Resolved “${short(resolved.quote)}”
          <button
            type="button"
            class="btn sm quiet"
            aria-label=${`Undo resolving “${short(resolved.quote)}”`}
            @click=${() => setStatus(pane, store, resolved, "sent")}
          >
            Undo
          </button>
        </p>`
      : nothing}
    ${threads.length
      ? html`<div class="comment-bar-nav">
          ${arrow(-1)}${arrow(1)}
          <span class="report-sendbar-label" aria-live="polite"
            >${index >= 0
              ? `${index + 1} of ${threads.length}`
              : threads.length === 1
                ? "1 comment"
                : `${threads.length} comments`}</span
          >
        </div>`
      : nothing}
    ${otherDrafts
      ? html`<span class="report-comment-meta"
          >Submit all comments in the Doc.</span
        >`
      : unsent
        ? html`<button
            type="button"
            class="btn sm primary comment-bar-submit"
            @click=${() => submit(pane, store)}
          >
            Submit (${unsent})
          </button>`
        : nothing}
  </div>`;
}

/** Drop the room `layout` left below the text for the cards beside it. */
function dropRoom(pane: CommentPane): void {
  const doc = pane.querySelector<HTMLElement>(".report-doc");
  if (doc) doc.style.marginBottom = "";
}

/** Place each card beside its passage, pushed down below the card above it. */
function layout(pane: CommentPane, view: View): void {
  const list = pane.querySelector<HTMLElement>(".report-comments");
  const doc = pane.querySelector<HTMLElement>(".report-doc");
  if (!list || !doc || !pane.classList.contains("comment-margin")) return;
  const top = list.getBoundingClientRect().top;
  let floor = 0;
  for (const thread of view.threads) {
    const card = list.querySelector<HTMLElement>(
      `.comment-thread[data-thread="${CSS.escape(thread.root.id)}"]`,
    );
    if (!card) continue;
    let rect = thread.anchor.range.getBoundingClientRect();
    if (!rect.top && !rect.height) {
      const node = thread.anchor.range.startContainer;
      rect = (
        node instanceof Element ? node : node.parentElement!
      ).getBoundingClientRect();
    }
    const at = Math.max(rect.top - top, floor);
    card.style.top = `${at}px`;
    floor = at + card.offsetHeight + 8;
  }
  // The bar with Edit comes after the last card. A margin keeps the observed text at its own height.
  doc.style.marginBottom = `${Math.max(0, floor + top - doc.getBoundingClientRect().bottom)}px`;
}

const observed = new WeakMap<CommentPane, AbortController>();
export function releaseThreads(pane: CommentPane) {
  observed.get(pane)?.abort();
  observed.delete(pane);
  clearTimeout(views.get(pane)?.resolution?.timer);
  views.delete(pane);
  deferred.delete(pane);
  painted.delete(pane);
  repaintHighlights();
  clearAnchors(commentRoot(pane));
  pane.classList.remove("comment-margin");
  dropRoom(pane);
  for (const node of pane.querySelectorAll<HTMLElement>(
    ".report-bar,.report-comments",
  ))
    render(nothing, node);
}
function observe(pane: CommentPane): void {
  if (observed.has(pane)) return;
  const lifetime = new AbortController();
  observed.set(pane, lifetime);
  const { signal } = lifetime;
  let width = pane.clientWidth;
  let frame = 0;
  const changed = () => {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      const view = views.get(pane);
      if (!view || !pane.isConnected) return;
      const wide =
        !pane._notes.docImage && pane.clientWidth >= MARGIN_MIN_WIDTH;
      if (wide !== view.wide || pane.clientWidth !== width) renderThreads(pane);
      else layout(pane, view);
      width = pane.clientWidth;
    });
  };
  const observer = new ResizeObserver(changed);
  signal.addEventListener(
    "abort",
    () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
    },
    { once: true },
  );
  observer.observe(pane, { box: "border-box" });
  const doc = pane.querySelector(".report-doc");
  if (doc) observer.observe(doc, { box: "border-box" });
  pane.addEventListener(
    "keydown",
    (event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      const box = (event.target as Element).closest<HTMLElement>(
        "mark.report-cbox[data-thread]",
      );
      if (!box) return;
      event.preventDefault();
      box.click();
    },
    { signal },
  );
  pane.addEventListener("click", (event) => open(pane, event), {
    capture: true,
    signal,
  });
  pane.addEventListener(
    IMAGE_FAILED_EVENT,
    () => {
      const { agentId, selId } = pane._notes;
      if (agentId && selId) rerender(storeOf(pane, agentId, selId));
    },
    { signal },
  );
}

/** A click on a highlighted passage or box opens its thread; elsewhere in the text closes it. */
function open(pane: CommentPane, event: MouseEvent): void {
  const view = views.get(pane);
  const root = commentRoot(pane);
  const target = event.target as Element | null;
  if (!view?.threads.length || !target || !root?.contains(target)) return;
  const box = target.closest("mark.report-cbox[data-thread]");
  if (box) {
    const hit = view.threads.find(({ anchor }) => anchor.box === box);
    if (!hit) return;
    event.preventDefault();
    event.stopPropagation();
    activate(pane, hit.root.id, view.wide);
    return;
  }
  if (
    target.closest(
      "a[href], button, summary, .doc-toggle-summary, [type=checkbox]",
    ) ||
    !document.getSelection()?.isCollapsed
  )
    return;
  const inside = (rect: DOMRect) =>
    event.clientX >= rect.left &&
    event.clientX <= rect.right &&
    event.clientY >= rect.top &&
    event.clientY <= rect.bottom;
  const hit = view.threads.find(
    ({ anchor }) =>
      !anchor.box &&
      !anchor.gone &&
      [...anchor.range.getClientRects()].some(inside),
  );
  if (hit || view.active) activate(pane, hit?.root.id ?? null);
}

/** Whether the Artifacts pane shows a document; an image view always has its image. */
function hasDocument(pane: CommentPane): boolean {
  return !!(
    pane._notes.docImage || pane.querySelector(".report-doc")?.hasChildNodes()
  );
}

/** Load the shown Artifact's comments once per change; highlight and list its open threads. */
export function renderThreads(pane: CommentPane): void {
  const agent = pane._notes.agentId,
    artifact = pane._notes.selId;
  const list = pane.querySelector<HTMLElement>(".report-comments");
  const bar = pane.querySelector<HTMLElement>(".report-bar");
  const previous = views.get(pane);
  const documentShown = hasDocument(pane);
  // Comments stay until a replacement document arrives, or while this Artifact's next version is put in.
  if (
    documentShown
      ? !pane._notes.contentInfo
      : displayedInfo(pane) &&
        previous?.artifact === artifact &&
        bar?.querySelector(".comment-bar")
  )
    return;
  if (previous?.resolution && previous.resolution.doc !== displayedInfo(pane)) {
    clearTimeout(previous.resolution.timer);
    previous.resolution = undefined;
  }
  // Markdown source shows only some lines, so comments wait for the formatted view.
  const source = commentRoot(pane)?.matches(".cm-content");
  if (
    !agent ||
    !artifact ||
    !displayedInfo(pane) ||
    !list ||
    !bar ||
    source ||
    !documentShown
  ) {
    clearAnchors(commentRoot(pane));
    pane.classList.remove("comment-margin");
    dropRoom(pane);
    if (list) render(nothing, list);
    if (bar) render(nothing, bar);
    painted.delete(pane);
    return;
  }
  const store = storeOf(pane, agent, artifact);
  if (store.stale && !store.loading) load(store);
  const view = viewOf(pane);
  view.threads = locate(pane, store);
  if (!view.threads.some((thread) => thread.root.id === view.active))
    view.active = null;
  view.wide =
    !pane._notes.docImage &&
    pane.clientWidth >= MARGIN_MIN_WIDTH &&
    view.threads.length > 0;
  pane.classList.toggle("comment-margin", view.wide);
  paint(pane, view);
  render(
    view.wide
      ? repeat(
          view.threads,
          (thread) => thread.root.id,
          (thread) => cardT(pane, store, view, thread),
        )
      : nothing,
    list,
  );
  if (!view.wide) dropRoom(pane);
  render(barT(pane, store, view), bar);
  layout(pane, view);
}

/** Refresh the comment bar alone, with the threads placed by the last full render. */
export function renderThreadBar(pane: CommentPane): void {
  const view = views.get(pane);
  const bar = pane.querySelector<HTMLElement>(".report-bar");
  const { agentId: agent, selId: artifact } = pane._notes;
  if (
    !view ||
    !bar ||
    !agent ||
    !artifact ||
    view.artifact !== artifact ||
    !displayedInfo(pane) ||
    !hasDocument(pane)
  )
    return renderThreads(pane);
  render(barT(pane, storeOf(pane, agent, artifact), view), bar);
}
