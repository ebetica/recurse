// Artifact comment bar and mutations. This module owns the comment
// list/cards, the message composer, submit, and the version restore and
// delete actions.
import { askToConfirm } from "../confirm-dialog.js";
import { backendFor } from "../backends/backend.js";
import { parseConversationId } from "../backends/conversation-id/index.js";
import { artifactWorkingPath } from "../../src/shared/artifacts/index.js";
import { html, render, type TemplateResult } from "lit";
import { live } from "lit/directives/live.js";
import { unsafeHTML } from "lit/directives/unsafe-html.js";
import { PREVIOUS_ICON, NEXT_ICON } from "../icons.js";
import { imageCommentHint, revealImageBox } from "../image-preview/index.js";
import { findBoxFrame } from "../comments/box/index.js";
import { repeat } from "lit/directives/repeat.js";
import { until } from "lit/directives/until.js";
import { panePowerbar } from "../panes/powerbar.js";
import {
  artifactDeleteUrl,
  artifactRestoreUrl,
  isFullVersion,
} from "./model.js";
import { openDocumentFolds } from "../document-scroll.js";
import { reviewDocument } from "../document-review.js";
import { DRAFT, state } from "../state.js";
import {
  entry,
  errorText,
  failureText,
  refreshList,
  selectedInfo,
} from "./list-cache.js";
import {
  canEditPendingComment,
  cancelSelectionComment,
  cmap,
  commentHooks,
  commentKey,
  commentRoot,
  commentRoots,
  comparisonSources,
  comments,
  currentCommentKey,
  dropComments,
  editPendingComment,
  editingPendingComment,
  findQuote,
  notifyCommentChange,
  orderedComments,
  pendingFor,
  editorHasChanges,
  reanchor,
  stageSelectionForSend,
  syncSelectionDraft,
  unmark,
  unmarkAll,
} from "./selection-comments.js";
import { contentCache, displayedInfo, setNotice } from "./artifact-state.js";
import { commentBoxCoordinates, prepareCommentCrop } from "./comment-crops.js";
import { queueComments } from "./comment-outbox.js";
import {
  markSent,
  sharedComments,
  submittedComments,
} from "./server-comments.js";
import { newestCommittedOffset } from "../row-thread-state/index.js";
import { newClientMessageId } from "../composer/send.js";
import { codeSelections } from "../comments/selection-text/index.js";
import { artifactMount } from "./artifact-state.js";
import type {
  ArtifactEl,
  Comment,
  CommentDoc,
  CommentPane,
  CommentRendering,
} from "./artifact-state.js";

/** Supplied by viewer owners when they register for selection comments. */
export const commentRendering: CommentRendering = { renderBar, renderComments };

function cardT(pane: CommentPane, comment: Comment): TemplateResult {
  const onInput = (event: Event) => {
    comment.text = (event.target as HTMLTextAreaElement).value;
    renderBar(pane);
    notifyCommentChange(pane);
  };
  const onRemove = () => {
    const key = currentCommentKey(pane);
    if (key) cmap(key).delete(comment.cid);
    comment.crop?.release();
    commentHooks.dropped([comment]);
    for (const root of commentRoots(pane)) unmark(root, comment.cid);
    renderComments(pane);
    if (pane.dataset.pane === "report" && pane._rs.selId)
      reanchor(pane, pane._rs.selId);
    else syncSelectionDraft();
    notifyCommentChange(pane);
  };
  const stale = comment.version !== displayedInfo(pane)?.version;
  const shortQuote =
    comment.quote.length > 80
      ? `${comment.quote.slice(0, 77)}…`
      : comment.quote;
  return html`<div class="report-comment" data-cid=${comment.cid}>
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
          ?disabled=${pane._rs.deleting}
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
            ?disabled=${pane._rs.deleting}
          ></textarea>`}
    <div class="report-comment-foot">
      <button
        class="report-comment-del"
        @click=${onRemove}
        ?disabled=${pane._rs.deleting}
        aria-label=${`Remove comment on “${shortQuote}”`}
      >
        Remove
      </button>
    </div>
  </div>`;
}
export function renderComments(pane: CommentPane): void {
  const list = pane.querySelector<HTMLElement>(".report-comments");
  // Invariant: A send can settle after its pane left the document view.
  if (!list) return;
  const root = commentRoot(pane);
  const ordered = orderedComments(currentCommentKey(pane), root);
  const editor = root && codeSelections.get(root);
  const shared = sharedComments(pane, rerenderShared);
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
        (comment) => cardT(pane, comment),
      ),
      ...otherImages(pane).map(
        ({ doc, notes }) =>
          html`<button class="btn quiet" @click=${doc.open}>
            View ${doc.title} (${notes.length})
          </button>`,
      ),
      ...shared,
    ],
    list,
  );
  renderBar(pane);
  const artifact = artifactMount.current;
  if (
    artifact === pane &&
    !pendingFor(currentCommentKey(artifact)) &&
    artifact._rs.contentInfo &&
    artifact._rs.followCurrent &&
    artifact._rs.selectedVersion !== artifact._rs.headVersion
  ) {
    artifact.renderShell();
    void artifact.showArtifact();
  }
}
function rerenderShared(pane: CommentPane): void {
  if (pane._rs.selId) reanchor(pane, pane._rs.selId, { pruneStale: true });
  renderComments(pane);
}
interface CommentLocation {
  start: number;
  end: number;
  line: number;
}

// Resolves live Range offsets and start line into concatenated document text.
// Detached/outside ranges stay quote-only; splitText remaps live endpoints.
function locateComment(root: Element, range: Range): CommentLocation | null {
  const owner = root.ownerDocument || document;
  const walker = owner.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
  const offsets = new Map<Node, number>();
  const comparing = root.classList.contains("doc-comparison");
  let block: Element | null = null;
  let full = "";
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.parentElement?.closest(".files-box-hint")) continue;
    if (comparing) {
      const next = node.parentElement!.closest(".ProseMirror > *");
      if (block && next !== block) full += "\n";
      block = next;
    }
    offsets.set(node, full.length);
    full += node.textContent || "";
  }
  const toOffset = (container: Node, offset: number): number | null => {
    const base = offsets.get(container);
    return base === undefined ||
      offset < 0 ||
      offset > (container.textContent || "").length
      ? null
      : base + offset;
  };
  const start = toOffset(range.startContainer, range.startOffset);
  const end = toOffset(range.endContainer, range.endOffset);
  if (start === null || end === null || end < start) return null;
  let line = 1;
  for (let i = 0; i < start; i++) if (full[i] === "\n") line++;
  return { start, end, line };
}
// Invariant: Wrapping text in marks collapses the stored Range onto the
// parent, so a marked comment is located by its marks' own text.
function markedRange(root: Element, cid: string): Range | null {
  const marks = root.querySelectorAll(`mark[data-cid="${cid}"]`);
  const first = marks[0]?.firstChild;
  const last = marks[marks.length - 1]?.lastChild;
  if (!first || !last) return null;
  const range = root.ownerDocument.createRange();
  range.setStart(first, 0);
  range.setEnd(last, last.textContent?.length ?? 0);
  return range;
}
function otherImages(pane: CommentPane) {
  const rs = pane._rs;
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
    ...(doc?.version && key && notes.length ? [{ key, doc, notes }] : []),
    ...others,
  ];
}
function composeMessage(
  pane: CommentPane,
  displayed: CommentDoc,
  notes: Comment[],
  crops?: Map<string, { filename: string; url: string }>,
): string {
  const workingPath = artifactWorkingPath(
    displayed.owner_agent_id ?? parseConversationId(pane._rs.agentId!).cid,
    displayed.id,
  );
  const lines = [
    displayed.markdownPreview
      ? `Comments on file "${displayed.title}" (path: ${displayed.path}, version: ${displayed.version}, Markdown preview):`
      : displayed.noun === "file"
        ? `Comments on file "${displayed.title}" (${displayed.path ? `path: ${displayed.path}` : `id: ${displayed.id}`}):`
        : `Comments on artifact "${displayed.title}" (id: ${displayed.id}, version: ${displayed.version}, path: ${workingPath}${displayed.page ? `/${displayed.page}` : ""}):`,
    "",
  ];
  let boxNumber = 0;
  for (const note of notes) {
    const { box } = note;
    if (box) {
      boxNumber++;
      const crop = crops?.get(note.cid);
      const source = box.page
        ? ` (page ${box.page})`
        : box.image
          ? ` (image ${box.image})`
          : "";
      lines.push(
        `- box ${boxNumber}${source}, ${commentBoxCoordinates(box, note.crop?.pixels)}${crop ? `, attached as ${crop.filename}` : crops ? " (crop unavailable; coordinates only)" : ""}:`,
        note.text.trim(),
        ...(crop ? [`![${crop.filename}](${crop.url})`] : []),
        "",
      );
      continue;
    }
    let prefix: string | null = null;
    try {
      const root = commentRoot(pane);
      const code = root && codeSelections.get(root);
      const range =
        root &&
        !code &&
        !note.textRange?.rendered &&
        !displayed.markdownPreview &&
        markedRange(root, note.cid);
      const markdown =
        root &&
        pane.querySelector(".doc-edit-button") &&
        comparisonSources.get(root);
      const line =
        code?.line ??
        (markdown
          ? (start: number) => markdown.slice(0, start).split(/\r\n?|\n/).length
          : null);
      const location =
        line &&
        note.textRange &&
        !note.textRange.rendered &&
        !displayed.markdownPreview
          ? { ...note.textRange, line: line(note.textRange.start) }
          : root && range
            ? locateComment(root, range)
            : null;
      if (location)
        prefix = `- line ${location.line}, chars ${location.start}-${location.end}:`;
    } catch {
      prefix = null;
    }
    if (prefix) lines.push(prefix);
    lines.push(
      ...note.quote.split("\n").map((line) => `> ${line}`),
      note.text.trim(),
      "",
    );
  }
  return lines.join("\n").trim();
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
  const bar = pane.querySelector<HTMLElement>(".report-bar");
  if (!bar) return;
  const rs = pane._rs;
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
    const jump = () => {
      const from = index < 0 && step < 0 ? 0 : index;
      const note = jumps[(from + step + jumps.length) % jumps.length]!;
      const destination =
        note.artifactId === rs.selId
          ? pane
          : (rs.galleryDocs
              ?.find((doc) => doc.id === note.artifactId)
              ?.open() as CommentPane | null);
      if (!destination) return;
      revealComment(destination, note);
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
    const prepared: Array<{
      token: string;
      filename: string;
      crop: ReturnType<typeof prepareCommentCrop>;
    }> = [];
    let boxNumber = 0;
    const snapshot = submitted
      .map(({ doc, notes }) => {
        const stem =
          doc.title
            .replace(/\.[^.]+$/, "")
            .replace(/[^a-zA-Z0-9_-]/g, "-")
            .slice(0, 100) || "file";
        const placeholders = new Map<
          string,
          { filename: string; url: string }
        >();
        for (const note of notes) {
          if (!note.box) continue;
          const filename = stem + "-box-" + ++boxNumber + ".jpg";
          const crop =
            note.crop ??
            (!note.box.image && doc.id === rs.selId
              ? prepareCommentCrop(findBoxFrame(pane, note.box), note.box)
              : null);
          if (!crop) continue;
          const token = "recurse-comment-crop-" + note.cid;
          placeholders.set(note.cid, { filename, url: token });
          prepared.push({ token, filename, crop });
        }
        return composeMessage(pane, doc, notes, placeholders);
      })
      .join("\n\n");
    const queued = queueComments(
      {
        recipient,
        text: submitted
          .map(({ doc, notes }) => composeMessage(pane, doc, notes))
          .join("\n\n"),
        snapshot,
        count: submitted.reduce((sum, item) => sum + item.notes.length, 0),
        clientId: newClientMessageId(),
        sinceOffset: newestCommittedOffset(recipient),
        crops: prepared.map(({ token, filename }) => ({ token, filename })),
        artifactComments: submittedComments(
          submitted.flatMap(({ key, notes }) =>
            notes.flatMap((note) => comments.get(key)?.get(note.cid) ?? []),
          ),
        ),
      },
      prepared.map(({ crop }) => crop),
    );
    rs.sendFailed = !queued;
    if (!queued) return renderBar(pane);
    for (const { key, notes } of submitted) {
      const local = key === currentCommentKey(pane);
      if (local) reviewDocument(commentRoot(pane));
      const map = comments.get(key);
      for (const sent of notes) {
        const note = map?.get(sent.cid);
        if (note?.text !== sent.text) continue;
        markSent([note]);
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
    : rs.sending
      ? "Submitting…"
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
        ?disabled=${!local || rs.sending || rs.deleting}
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
        ?disabled=${!ready || !target || rs.sending || rs.deleting}
      >
        ${sidebar
          ? rs.sending
            ? "Submitting…"
            : rs.sendFailed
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
    !(await askToConfirm({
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
    const response = await backendFor(requestedAgent).jpost(
      artifactRestoreUrl(requestedId),
      {
        agent: parseConversationId(requestedAgent).cid,
        version,
        expected_version: expectedVersion,
      },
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
    rs.sending ||
    rs.restoring ||
    !rs.agentId
  )
    return;
  if (
    !(await askToConfirm({
      title: editorHasChanges(pane)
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
    rs.sending ||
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
  cancelSelectionComment(pane);
  setNotice(pane, `Deleting “${info.title}”…`, false);
  renderComments(pane);
  try {
    const response = await backendFor(requestedAgent).api(
      artifactDeleteUrl(requestedId),
      {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          agent: parseConversationId(requestedAgent).cid,
          expected_version: expectedVersion,
        }),
      },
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
    for (const root of commentRoots(pane)) unmarkAll(root);
    rs.requestSeq++;
    rs.versionsSeq++;
    rs.restoreSeq++;
    rs.sendSeq++;
    rs.sending = false;
    rs.sendFailed = false;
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
    renderComments(pane);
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
        panePowerbar(pane)
          .querySelector<HTMLElement>(".artifact-delete-btn")
          ?.focus(),
      );
    }
  } finally {
    if (ownsRequest()) {
      rs.deleting = false;
      pane.renderShell();
      renderComments(pane);
    }
  }
}
