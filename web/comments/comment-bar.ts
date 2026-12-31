// Cards and submit controls for shared text and image comments.
import { html, render, type TemplateResult } from "lit";
import { live } from "lit/directives/live.js";
import { unsafeHTML } from "lit/directives/unsafe-html.js";
import { PREVIOUS_ICON, NEXT_ICON } from "../icons.js";
import { imageCommentHint, revealImageBox } from "../image-preview/index.js";
import { repeat } from "lit/directives/repeat.js";
import { until } from "lit/directives/until.js";
import { openDocumentFolds } from "../document-scroll.js";
import { reviewDocument } from "../document-review.js";
import { DRAFT, state } from "../state.js";
import {
  canEditPendingComment,
  cancelSelectionComment,
  cmap,
  commentKey,
  commentRoot,
  commentRoots,
  comments,
  currentCommentKey,
  dropComments,
  editPendingComment,
  editingPendingComment,
  notifyCommentChange,
  orderedComments,
  pendingFor,
  reanchor,
  stageSelectionForSend,
  syncSelectionDraft,
  unmark,
  unmarkAll,
} from "./selection-comments.js";
import { queueCommentMessage } from "./comment-message.js";
import { stepComment, visitComment } from "./comment-navigation.js";
import { codeSelections, findQuote } from "./selection-text/index.js";
import {
  displayedInfo,
  usesThreads,
  type Comment,
  type CommentPane,
  type CommentRendering,
} from "./comment-state.js";

/** Supplied by viewer owners when they register for selection comments. */
export const commentRendering: CommentRendering = { renderBar, renderComments };

function cardT(
  pane: CommentPane,
  comment: Comment,
  order: Comment[],
): TemplateResult {
  const onInput = (event: Event) => {
    comment.text = (event.target as HTMLTextAreaElement).value;
    renderBar(pane);
    notifyCommentChange(pane);
  };
  const onRemove = () => {
    const key = currentCommentKey(pane);
    if (key) cmap(key).delete(comment.cid);
    comment.crop?.release();
    for (const root of commentRoots(pane)) unmark(root, comment.cid);
    renderComments(pane);
    if (pane._notes.threads && pane._notes.selId)
      reanchor(pane, pane._notes.selId);
    else syncSelectionDraft();
    notifyCommentChange(pane);
  };
  const stale = comment.version !== displayedInfo(pane)?.version;
  const shortQuote =
    comment.quote.length > 80
      ? `${comment.quote.slice(0, 77)}…`
      : comment.quote;
  return html`<div
    class="report-comment"
    data-cid=${comment.cid}
    @click=${() => visitComment(pane, comment.cid, order)}
  >
    ${stale
      ? html`<span class="report-comment-quote"
          >Original version unavailable here. Copy the comment to Chat or return
          to that version.</span
        >`
      : null}
    ${comment.box?.image && !comment.crop
      ? html`<span class="report-comment-quote"
          >Original crop unavailable. Only coordinates will be sent.</span
        >`
      : null}
    ${!stale && canEditPendingComment(pane, comment)
      ? html`<button
          type="button"
          class="btn report-comment-edit"
          aria-label=${comment.text
            ? `Edit comment: ${comment.text}`
            : "Edit comment"}
          @click=${(event: Event) =>
            editPendingComment(
              pane,
              comment.cid,
              event.currentTarget as HTMLElement,
            )}
          ?disabled=${pane._notes.deleting}
        >
          <span class="report-comment-quote">${comment.quote}</span>
          <span class="report-comment-text"
            >${comment.text || "Edit comment"}</span
          >
        </button>`
      : html`<blockquote
            class="report-comment-quote"
            .textContent=${comment.quote}
          ></blockquote>
          ${comment.box?.image && comment.crop
            ? until(
                comment.crop.preview().then(
                  (url) =>
                    url
                      ? html`<img
                          class="report-comment-crop"
                          src=${url}
                          alt="Selected area"
                        />`
                      : null,
                  () =>
                    html`<span class="report-comment-quote"
                      >Crop preview unavailable</span
                    >`,
                ),
              )
            : null}
          <label class="sr-only" for=${`artifact-comment-${comment.cid}`}
            >Comment on “${shortQuote}”</label
          >
          <textarea
            id=${`artifact-comment-${comment.cid}`}
            class="report-comment-input text-field"
            rows="2"
            placeholder="Leave a comment…"
            .value=${live(comment.text)}
            @input=${onInput}
            ?disabled=${pane._notes.deleting}
          ></textarea>`}
    <div class="report-comment-foot">
      <button
        class="report-comment-del"
        @click=${onRemove}
        ?disabled=${pane._notes.deleting}
        aria-label=${`Remove comment on “${shortQuote}”`}
      >
        Remove
      </button>
    </div>
  </div>`;
}
export function renderComments(pane: CommentPane): void {
  if (usesThreads(pane)) return pane._notes.threads!.renderComments(pane);
  const list = pane.querySelector<HTMLElement>(".report-comments");
  // Invariant: A send can settle after its pane left the document view.
  if (!list) return;
  const root = commentRoot(pane);
  const ordered = orderedComments(currentCommentKey(pane), root);
  const editor = root && codeSelections.get(root);
  if (editor) {
    const version = displayedInfo(pane)?.version;
    editor.paint(
      ordered
        .filter((note) => note.version === version)
        .map((note) => {
          if (!note.textRange?.rendered) return note;
          const range = findQuote(root, note);
          return {
            ...note,
            textRange: range ? editor.select(range) : undefined,
          };
        }),
    );
  }
  render(
    [
      repeat(
        ordered,
        (comment) => comment.cid,
        (comment) => cardT(pane, comment, ordered),
      ),
      ...otherImages(pane).map(
        ({ doc, notes }) =>
          html`<button class="btn quiet" @click=${doc.open}>
            View ${doc.title} (${notes.length})
          </button>`,
      ),
    ],
    list,
  );
  renderBar(pane);
}
function otherImages(pane: CommentPane) {
  const rs = pane._notes;
  if (!rs.galleryDocs || !displayedInfo(pane)) return [];
  return rs.galleryDocs.flatMap((doc) => {
    if (doc.id === rs.selId) return [];
    const key = commentKey(rs.agentId, doc.id);
    if (!key || !pendingFor(key)) return [];
    const notes = orderedComments(key, null).filter(
      (note) => note.box && note.version === doc.version && note.text.trim(),
    );
    return notes.length ? [{ key, doc, notes }] : [];
  });
}
function staged(
  pane: CommentPane,
  others = otherImages(pane),
  ordered = orderedComments(currentCommentKey(pane), commentRoot(pane)),
) {
  const doc = displayedInfo(pane),
    key = currentCommentKey(pane);
  const notes = ordered.filter(
    (note) => note.text.trim() && note.version === doc?.version,
  );
  return [
    ...(doc && key && notes.length ? [{ key, doc, notes }] : []),
    ...others,
  ];
}
function commentTarget(): string | null {
  const id = state.selectedId;
  return id && id !== DRAFT && state.nodes[id] ? id : null;
}
function revealComment(pane: CommentPane, note: Comment) {
  pane
    .querySelector(".image-comment-sidebar")
    ?.classList.remove("comments-open");
  pane
    .querySelector(".report-comment[aria-current]")
    ?.removeAttribute("aria-current");
  const card = pane.querySelector(`.report-comment[data-cid="${note.cid}"]`);
  card?.setAttribute("aria-current", "true");
  const root = commentRoot(pane);
  const editor = root && codeSelections.get(root);
  if (editor?.reveal?.(note.cid)) return renderBar(pane);
  for (const mark of root?.querySelectorAll(
    "mark.report-cmark[aria-current]",
  ) ?? [])
    mark.removeAttribute("aria-current");
  const selector = `mark[data-cid="${note.cid}"]`;
  const first = root?.querySelector(selector);
  if (first) openDocumentFolds(first);
  const marks = root?.querySelectorAll(selector);
  for (const mark of marks ?? []) mark.setAttribute("aria-current", "true");
  const target = marks?.[0] ?? card;
  if (target && !revealImageBox(target))
    target.scrollIntoView({ block: "center", inline: "nearest" });
  renderBar(pane);
}

export function renderBar(pane: CommentPane): void {
  if (usesThreads(pane)) return pane._notes.threads!.renderBar(pane);
  const bar = pane.querySelector<HTMLElement>(".report-bar");
  if (!bar) return;
  const rs = pane._notes;
  const local = pendingFor(currentCommentKey(pane));
  const others = otherImages(pane);
  const total = others.reduce((sum, { notes }) => sum + notes.length, local);
  const target = commentTarget();
  const editing = editingPendingComment(pane);
  const notes = orderedComments(
    currentCommentKey(pane),
    commentRoot(pane),
    true,
  );
  const ready =
    !editing &&
    staged(pane, others, notes).length > 0 &&
    (!rs.galleryDocs || target === rs.agentId);
  const sidebar = pane.querySelector(".image-comment-sidebar");
  if (!total) sidebar?.classList.remove("comments-open");
  const gallery = new Map(others.map(({ doc, notes }) => [doc, notes]));
  const jumps = rs.galleryDocs?.some((doc) => doc.id === rs.selId)
    ? rs.galleryDocs.flatMap((doc) =>
        doc.id === rs.selId ? notes : (gallery.get(doc) ?? []),
      )
    : notes;
  const current = pane.querySelector<HTMLElement>(
    ".report-comment[aria-current]",
  )?.dataset.cid;
  const index = jumps.findIndex((note) => note.cid === current);
  const countLabel =
    index >= 0 && jumps.length === total
      ? `${index + 1} of ${total}`
      : (total === 1 ? "1 comment" : total + " comments") +
        (others.length ? " total" : "");
  const arrow = (step: -1 | 1) => {
    const label = step < 0 ? "Previous comment" : "Next comment";
    const jump = async () => {
      const note = stepComment(pane, jumps, step);
      const destination =
        note.artifactId === rs.selId
          ? pane
          : await rs.galleryDocs
              ?.find((doc) => doc.id === note.artifactId)
              ?.open();
      if (!destination) return;
      revealComment(destination, note);
      visitComment(destination, note.cid, jumps);
      destination
        .querySelector<HTMLElement>(`.report-sendbar [aria-label="${label}"]`)
        ?.focus({ preventScroll: true });
    };
    return html`<button
      type="button"
      class="icon-btn"
      aria-label=${label}
      title=${label}
      @click=${jump}
    >
      ${unsafeHTML(step < 0 ? PREVIOUS_ICON : NEXT_ICON)}
    </button>`;
  };
  const commentHint = imageCommentHint(pane.dataset.imagePointer);
  const toggleList = () => {
    sidebar?.classList.toggle("comments-open");
    renderBar(pane);
  };
  const clear = () => {
    cancelSelectionComment(pane);
    const key = currentCommentKey(pane);
    if (key) dropComments(key);
    for (const root of commentRoots(pane)) unmarkAll(root);
    renderComments(pane);
    notifyCommentChange(pane);
  };
  const send = () => {
    const recipient = commentTarget();
    if (
      !recipient ||
      (rs.galleryDocs &&
        (recipient !== rs.agentId ||
          !pane.isConnected ||
          !displayedInfo(pane) ||
          !commentRoot(pane))) ||
      !stageSelectionForSend(pane)
    )
      return;
    const submitted = staged(pane).map(({ key, doc, notes }) => ({
      key,
      doc,
      notes: notes.map((note) => ({ ...note })),
    }));
    if (!submitted.length) return;
    const queued = queueCommentMessage(pane, recipient, submitted);
    rs.sendFailed = !queued;
    if (!queued) return renderBar(pane);
    for (const { key, notes } of submitted) {
      const local = key === currentCommentKey(pane);
      if (local) reviewDocument(commentRoot(pane));
      const map = comments.get(key);
      for (const sent of notes) {
        const note = map?.get(sent.cid);
        if (note?.text !== sent.text) continue;
        map!.delete(sent.cid);
        if (local)
          for (const root of commentRoots(pane)) unmark(root, sent.cid);
      }
    }
    renderComments(pane);
    notifyCommentChange(pane);
    pane.dispatchEvent(new Event("comments-submitting", { bubbles: true }));
  };
  const sendLabel = editing
    ? "Finish editing"
    : rs.sendFailed
      ? "Couldn’t save comments — retry"
      : "Submit comments";
  render(
    html`<div class=${`report-sendbar ${total ? "on" : ""}`} aria-live="polite">
      ${jumps.length ? html`${arrow(-1)}${arrow(1)}` : null}
      <span class="report-sendbar-label">${countLabel}</span>
      ${sidebar
        ? html`<button
            class="btn sm report-sendbar-count"
            aria-expanded=${String(sidebar.classList.contains("comments-open"))}
            @click=${toggleList}
            ?disabled=${!total}
          >
            ${countLabel}
          </button>`
        : null}
      <span
        class="report-sendbar-note"
        ?data-image-comment-hint=${!!sidebar && !!target}
        .textContent=${target
          ? sidebar
            ? commentHint
            : ""
          : "Open an agent to send"}
      ></span>
      <button
        class="btn sm quiet report-sendbar-clear"
        @click=${clear}
        aria-label=${others.length ? "Clear this image" : "Clear comments"}
        ?disabled=${!local || rs.deleting}
      >
        ${others.length ? "Clear this image" : "Clear"}
      </button>
      <button
        class="btn sm primary report-sendbar-send"
        aria-label=${sendLabel}
        title=${editing
          ? "Save or cancel the edit before submitting"
          : `${sendLabel} (${/Mac|iPhone|iPad/.test(navigator.platform) ? "⌘" : "Ctrl"}+Enter)`}
        @click=${send}
        ?disabled=${!ready || !target || rs.deleting}
      >
        ${sidebar
          ? rs.sendFailed
            ? "Retry"
            : "Submit"
          : sendLabel === "Submit comments"
            ? "Submit"
            : sendLabel}
      </button>
    </div>`,
    bar,
  );
}
