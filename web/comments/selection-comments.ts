// Selection comments own quote offers and snapshots; pre-gesture scrolls do not cancel offers.
// Invariant: a cancelled touch pointer ends selection even without a separate touch end.
// Adding a comment focuses its card; Cmd/Ctrl+Enter stages and focuses the viewer, then sends.
// Overlapping highlights can share a Tab stop, never inside a link or button; use cards for the others.
import { documentKey } from "./thread-store.js";
import { stagedComments } from "../comments.js";
import { askToConfirm } from "../confirm-dialog.js";
import {
  MAX_QUOTE_CHARS,
  normalizeQuote,
  textOffsets,
  findQuote,
  uniqueQuoteOffsets,
  codeSelections,
  selectionCommentRange,
} from "./selection-text/index.js";
import {
  commentMount,
  selectionCommentOwner,
  selectionDraft,
  setSelectionDraft,
  type SelectionDraft,
  type SelectionSource,
} from "./selection-draft/index.js";
import { resizeTextarea } from "../composer/index.js";
import {
  findBoxFrame,
  inlineBoxSource,
  boxImageIdentity,
  placeBox,
} from "./box/index.js";
import { prepareCommentCrop } from "./comment-crops.js";
import { displayedInfo, usesThreads } from "./comment-state.js";
import type {
  Comment,
  CommentBox,
  CommentPane,
  CommentRendering,
} from "./comment-state.js";

// ---- selection comments --------------------------------------------------
export const comparisonSources = new WeakMap<Element, string>();
export const saveBeforeComment = new WeakMap<Element, () => Promise<boolean>>();
type Documents = Map<string, Map<string, Comment>>;
function release(docs: Documents) {
  for (const notes of docs.values())
    for (const note of notes.values()) note.crop?.release();
}
let cidSeq = 0;
const newCommentId = (): string => `ac${++cidSeq}`;
const documents = stagedComments(
  "document-comments",
  (values, owner) => {
    const docs: Documents = new Map();
    for (const value of values) {
      const c = value as Comment;
      if (
        !c ||
        c.agentId !== owner ||
        typeof c.artifactId !== "string" ||
        typeof c.title !== "string" ||
        typeof c.version !== "string" ||
        typeof c.quote !== "string" ||
        typeof c.text !== "string" ||
        (c.page !== undefined && typeof c.page !== "string") ||
        (c.box &&
          ![
            c.box.x,
            c.box.y,
            c.box.w,
            c.box.h,
            c.box.page ?? 1,
            c.box.image ?? 1,
          ].every(Number.isFinite)) ||
        (c.textRange &&
          ![c.textRange.start, c.textRange.end].every(Number.isInteger))
      )
        continue;
      const key = commentKey(owner, c.artifactId, c.page);
      if (!key) continue;
      const notes = docs.get(key) ?? new Map<string, Comment>();
      const cid = newCommentId();
      notes.set(cid, { ...c, cid, crop: undefined });
      docs.set(key, notes);
    }
    return docs;
  },
  (docs) =>
    [...docs.values()].flatMap((notes) =>
      [...notes.values()].map(({ crop: _crop, cid: _cid, ...note }) => note),
    ),
  release,
);
function byKey(id: string) {
  return documents.get(id.split("\n", 1)[0]);
}
function saveComments(owner: string): void {
  documents.save(owner);
}
export const comments = {
  get: (id: string) => byKey(id).get(id),
  save: saveComments,
};
export function dropComments(id: string): void {
  const owner = id.split("\n", 1)[0];
  const docs = documents.get(owner);
  const notes = [...(docs.get(id)?.values() ?? [])];
  for (const comment of notes) comment.crop?.release();
  if (docs.delete(id)) saveComments(owner);
}
export function dropAllComments(owner: string): void {
  const docs = documents.get(owner);
  release(docs);
  docs.clear();
  saveComments(owner);
  for (const pane of document.querySelectorAll<CommentPane>(".pane-body")) {
    if (pane._notes?.agentId === owner) clearStaleCards(pane);
  }
}
export function stagedNotes(owner: string): Comment[] {
  return [...documents.get(owner).values()].flatMap((notes) => [
    ...notes.values(),
  ]);
}
export function cmap(id: string): Map<string, Comment> {
  const docs = byKey(id);
  let map = docs.get(id);
  if (!map) {
    map = new Map();
    docs.set(id, map);
  }
  return map;
}
function pendingDraftKey(): string | undefined {
  return selectionDraft &&
    !selectionDraft.edit &&
    (selectionDraft.box || editorHasChanges())
    ? selectionDraft.key
    : undefined;
}
export function pendingFor(id: string | null): number {
  return (
    (id ? comments.get(id)?.size || 0 : 0) + (pendingDraftKey() === id ? 1 : 0)
  );
}
export const commentKey = (
  agentId: string | null,
  artifactId: string | null,
  page?: string | null,
): string | null =>
  agentId && artifactId
    ? `${agentId}\n${artifactId}${page ? `\n${page}` : ""}`
    : null;
export const currentCommentKey = (pane: CommentPane): string | null =>
  commentKey(
    pane._notes.agentId,
    pane._notes.threads && pane._notes.selId
      ? documentKey(pane._notes.threads.name, pane._notes.selId)
      : pane._notes.selId,
    pane._notes.selectedPage,
  );
/** A remounted viewer returns to the revision that owns its staged comments. */
export function pendingCommentVersion(pane: CommentPane): string | undefined {
  const key = currentCommentKey(pane);
  return key ? comments.get(key)?.values().next().value?.version : undefined;
}
export function notifyCommentChange(pane: CommentPane): void {
  if (pane._notes.agentId) saveComments(pane._notes.agentId);
  pane.dispatchEvent(
    new CustomEvent("recurse:comments-changed", {
      bubbles: true,
      detail: currentCommentKey(pane),
    }),
  );
}
let selectionRoot: Element | null = null;
function reportRoot(pane: CommentPane): Element | null {
  return pane.querySelector(
    ".doc-editing .cm-content, :is(.doc-editing,.doc-reading) .ProseMirror:not([hidden]), .report-doc:not(.doc-editing,.doc-reading):not([hidden]), .report-doc.doc-comparison",
  );
}
export function commentRoot(pane: CommentPane): Element | null {
  return selectionRoot && selectionRoot === reportRoot(pane)
    ? selectionRoot
    : reportRoot(pane);
}
export function commentRoots(pane: CommentPane): Element[] {
  const root = reportRoot(pane);
  return root ? [root] : [];
}
const activeId = (): string | null =>
  commentMount.current ? currentCommentKey(commentMount.current) : null;

/** Whether the displayed viewer has staged comments to preserve on close. */
export function hasStagedCommentsIn(root: Element): boolean {
  const pane = commentMount.current;
  if (!pane || !root.contains(pane)) return false;
  const alternate = pane._notes.contentInfo?.alternateId;
  return [
    activeId(),
    alternate && commentKey(pane._notes.agentId, alternate),
  ].some((id) => !!id && !!comments.get(id)?.size);
}

function markRange(range: Range, cid: string): HTMLElement[] {
  const root = range.commonAncestorContainer;
  const scope = (root.nodeType === 3 ? root.parentNode : root) ?? root;
  const owner = scope.ownerDocument || document;
  const walker = owner.createTreeWalker(scope, NodeFilter.SHOW_TEXT, null);
  const nodes: Text[] = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode())
    if (range.intersectsNode(node)) nodes.push(node as Text);
  const marks: HTMLElement[] = [];
  for (const node of nodes) {
    let start = 0,
      end = (node.textContent || "").length;
    if (node === range.startContainer) start = range.startOffset;
    if (node === range.endContainer) end = range.endOffset;
    if (start >= end) continue;
    const target = start > 0 ? node.splitText(start) : node;
    if (end - start < (target.textContent || "").length)
      target.splitText(end - start);
    const mark = owner.createElement("mark");
    mark.className = "report-cmark";
    mark.dataset.cid = cid;
    target.parentNode!.insertBefore(mark, target);
    mark.appendChild(target);
    marks.push(mark);
  }
  return marks;
}
function unwrapMark(mark: Element): void {
  const parent = mark.parentNode!;
  while (mark.firstChild) parent.insertBefore(mark.firstChild, mark);
  const box = mark.classList.contains("report-cbox");
  mark.remove();
  // Invariant: Normalizing an image frame removes Lit's empty text nodes.
  if (!box) parent.normalize();
}
const commentMarkers = "mark.report-cmark";
function removeMarkers(doc: Element | null, selector: string): void {
  if (doc && codeSelections.has(doc)) selector += ".report-cbox";
  for (const marker of doc?.querySelectorAll(selector) ?? [])
    unwrapMark(marker);
}
export function unmark(doc: Element | null, cid: string): void {
  removeMarkers(doc, `${commentMarkers}[data-cid="${cid}"]`);
}
export function unmarkAll(doc: Element | null): void {
  removeMarkers(doc, commentMarkers);
}
const interactiveText =
  'a[href], button, summary, [role="button"]:not(.report-cmark)';
const highlightControl = 'mark.report-cmark[role="button"]';
function makeHighlightFocusable(marks: HTMLElement[], quote: string): void {
  const mark = marks.find(
    (part) =>
      (part.textContent?.trim() || part.classList.contains("report-cbox")) &&
      !part.closest(`${interactiveText}, ${highlightControl}`) &&
      !part.querySelector(highlightControl),
  );
  if (!mark) return;
  mark.tabIndex = 0;
  mark.setAttribute("role", "button");
  mark.setAttribute("aria-label", `Edit comment: ${quote}`);
  mark.setAttribute("aria-haspopup", "dialog");
}
export function orderedComments(
  id: string | null,
  doc: Element | null,
  readingOrder = false,
): Comment[] {
  const list = id ? [...(comments.get(id)?.values() || [])] : [];
  if (!doc) return list;
  if (
    codeSelections.has(doc) &&
    !(readingOrder && list.some((note) => note.box))
  )
    return list.sort(
      (a, b) => (a.textRange?.start ?? 0) - (b.textRange?.start ?? 0),
    );
  return list.sort((a, b) => {
    const aa = doc.querySelector(`mark[data-cid="${a.cid}"]`);
    const bb = doc.querySelector(`mark[data-cid="${b.cid}"]`);
    if (!aa || !bb) return 0;
    const relation = aa.compareDocumentPosition(bb);
    return relation & Node.DOCUMENT_POSITION_FOLLOWING
      ? -1
      : relation & Node.DOCUMENT_POSITION_PRECEDING
        ? 1
        : 0;
  });
}

const popover = document.createElement("div");
popover.className = "menu form report-comment-popover";
popover.setAttribute("role", "dialog");
popover.setAttribute("aria-labelledby", "report-comment-label");
popover.hidden = true;
const popoverLabel = document.createElement("label");
popoverLabel.id = "report-comment-label";
popoverLabel.htmlFor = "report-selection-comment";
const popoverInput = document.createElement("textarea");
popoverInput.id = "report-selection-comment";
popoverInput.className = "text-field";
popoverInput.rows = 3;
popoverInput.placeholder = "Leave a comment…";
const popoverActions = document.createElement("div");
popoverActions.className = "report-comment-popover-actions";
const popoverCancel = document.createElement("button");
popoverCancel.type = "button";
popoverCancel.className = "btn sm quiet report-comment-popover-cancel";
popoverCancel.textContent = "Cancel";
const popoverComment = document.createElement("button");
popoverComment.type = "button";
popoverComment.className = "btn sm primary report-comment-popover-submit";
popoverComment.textContent = "Comment";
popoverActions.append(popoverCancel, popoverComment);
const popoverError = document.createElement("p");
popoverError.className = "report-comment-error";
popoverError.setAttribute("role", "alert");
popover.append(popoverLabel, popoverInput, popoverError, popoverActions);
document.body.appendChild(popover);
export function cancelSelectionComment(
  owner?: HTMLElement,
  keepCaret = false,
): void {
  if (owner && selectionCommentOwner() !== owner) return;
  // Invariant: Only clear the page selection when this popover owned one:
  // selectionchange fires for every caret move anywhere, and dropping ranges
  // unconditionally wipes the caret out of whatever input the reader is typing
  // in.
  const pane = selectionDraft?.pane;
  const owned = !!pane || !popover.hidden;
  selectionDraft?.mark?.remove();
  selectionDraft?.crop?.release();
  setSelectionDraft(null);
  popover.hidden = true;
  popoverError.textContent = "";
  popoverComment.disabled = false;
  if (popover.parentNode !== document.body) document.body.append(popover);
  popoverInput.value = "";
  if (!owned) {
    selectionRoot = null;
    return;
  }
  if (
    !keepCaret &&
    !document.activeElement?.matches(".doc-editing .ProseMirror")
  )
    window.getSelection()?.removeAllRanges();
  selectionRoot = null;
  if (pane) commentPanes.get(pane)!.renderBar(pane);
}
function finishPendingEdit(): void {
  const anchor = selectionDraft?.edit?.anchor;
  cancelSelectionComment();
  anchor?.focus({ preventScroll: true });
}
popoverCancel.addEventListener("click", finishPendingEdit);
popoverInput.addEventListener("input", () => {
  if (popover.classList.contains("composer-box")) positionPopover();
  if (selectionDraft?.edit)
    popoverComment.disabled = !popoverInput.value.trim();
  else if (selectionDraft && !selectionDraft.box)
    commentPanes.get(selectionDraft.pane)!.renderBar(selectionDraft.pane);
});
popoverInput.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && closeSelectionCommentFromKeyboard()) {
    event.preventDefault();
    event.stopPropagation();
  }
  if (isSendShortcut(event)) {
    event.preventDefault();
    event.stopPropagation();
    if (
      selectionDraft &&
      (selectionDraft.edit || usesThreads(selectionDraft.pane))
    )
      stageSelectionComment();
    else closeSelectionCommentFromKeyboard();
  }
});
popoverComment.addEventListener("click", () => stageSelectionComment());
/** Leave the selection available for copy until typing starts in its pane. */
export function focusSelectionComment(pane: HTMLElement): boolean {
  if (
    popover.hidden ||
    !selectionDraft ||
    selectionDraft.edit ||
    selectionDraft.box ||
    !pane.contains(selectionDraft.root) ||
    selectionRange(selectionDraft.source)?.root !== selectionDraft.root
  )
    return false;
  popoverInput.focus({ preventScroll: true });
  return document.activeElement === popoverInput;
}
/** Close the floating editor in the given viewer, or handle app-wide Escape. */
export function closeSelectionCommentFromKeyboard(
  owner?: HTMLElement,
): boolean {
  if (
    popover.hidden ||
    !selectionDraft ||
    (owner && owner !== selectionDraft.pane)
  )
    return false;
  if (selectionDraft.edit) {
    finishPendingEdit();
    return true;
  }
  const pane = selectionDraft.pane;
  if (usesThreads(pane)) {
    if (canReplaceDraft(() => {})) cancelSelectionComment();
    return true;
  }
  stageSelectionComment({ allowEmpty: true, focusCard: false });
  if (!selectionDraft) {
    const target =
      pane
        ?.closest("dialog")
        ?.querySelector<HTMLElement>('[aria-label="Close image"]') ?? pane;
    target?.focus({ preventScroll: true });
  }
  return true;
}
/** Stage a floating draft before submitting the pane's comments. */
export function stageSelectionForSend(pane: CommentPane): boolean {
  if (
    !selectionDraft ||
    selectionDraft.pane !== pane ||
    selectionDraft.key !== currentCommentKey(pane)
  )
    return true;
  if (selectionDraft.edit) return false;
  stageSelectionComment({ allowEmpty: true });
  return !selectionDraft;
}
/** Whether this viewer needs to finish an edit before submitting. */
export function editingPendingComment(pane: CommentPane): boolean {
  return selectionDraft?.pane === pane && !!selectionDraft.edit;
}
// Never stage a draft whose text/box left the page after a file/version swap.
const draftDetached = (draft: SelectionDraft): boolean =>
  !(
    draft.textRange
      ? draft.root
      : (draft.edit?.anchor ?? draft.mark ?? draft.range.startContainer)
  ).isConnected;
function positionPopover(): void {
  if (selectionDraft && draftDetached(selectionDraft)) {
    if (usesThreads(selectionDraft.pane))
      keepUnsentSelection(selectionDraft.pane);
    else cancelSelectionComment();
  }
  const draft = selectionDraft;
  if (
    !draft ||
    draft.key !== currentCommentKey(draft.pane) ||
    !sourceIsCurrent(draft.source) ||
    draft.version !== displayedInfo(draft.pane)?.version
  ) {
    popover.hidden = true;
    return;
  }
  const rects = (draft.edit?.anchor ?? draft.range).getClientRects();
  const rect = rects[rects.length - 1];
  if (!rect) {
    popover.hidden = true;
    return;
  }
  const pane = draft.pane;
  const parent = pane.querySelector(".image-comment-sidebar") ?? document.body;
  if (popover.parentNode !== parent) parent.append(popover);
  const file = !!pane.closest(
    '.image-popout, .image-view, [data-pane="files"]',
  );
  popover.className = file
    ? "composer-box files-comment-composer report-comment-popover"
    : "menu form report-comment-popover";
  popover.classList.toggle("editing", !!draft.edit);
  popoverInput.className = file ? "composer-input" : "text-field";
  popoverInput.rows = file ? 1 : 3;
  popoverInput.style.height = "";
  popoverLabel.className = "sr-only";
  popoverLabel.textContent = draft.edit
    ? "Edit comment"
    : draft.box
      ? "Comment on selected area"
      : "Comment on selected text";
  popoverComment.textContent = draft.edit ? "Save" : "Comment";
  popoverComment.disabled = !!draft.edit && !popoverInput.value.trim();
  popover.hidden = false;
  popover.style.maxHeight = "";
  popover.style.overflowY = "";
  if (file) resizeTextarea(popoverInput);
  const viewport =
    draft.box && visualViewport && visualViewport.scale > 1
      ? visualViewport
      : null;
  const x = viewport?.offsetLeft ?? 0,
    y = viewport?.offsetTop ?? 0;
  const right = x + (viewport?.width ?? innerWidth);
  const bottom = y + (viewport?.height ?? innerHeight);
  popover.style.maxWidth = viewport ? `${viewport.width - 16}px` : "";
  const paneRight = draft.edit
    ? Math.min(right, pane.getBoundingClientRect().right)
    : right;
  const width = popover.offsetWidth;
  const height = popover.offsetHeight;
  const left = Math.max(x + 8, Math.min(rect.right + 8, paneRight - width - 8));
  const review = pane
    .querySelector(".doc-reviewed:not([inert])")
    ?.getBoundingClientRect();
  const limit =
    review?.height && left < review.right && left + width > review.left
      ? Math.min(review.top, bottom)
      : bottom;
  const below = rect.bottom + 8;
  const top = Math.max(
    y + 8,
    below + height <= limit - 8
      ? below
      : Math.min(rect.top, limit) - height - 8,
  );
  popover.style.left = `${left}px`;
  popover.style.top = `${top}px`;
  if (viewport || limit !== innerHeight) {
    popover.style.maxHeight = `${Math.max(0, limit - top - 8)}px`;
    popover.style.overflowY = "auto";
  }
}
interface SelectionSnapshot {
  range: Range;
  root: Element;
  source: SelectionSource;
}
let selectionGeneration = 0;
function sourceIsCurrent(source: SelectionSource): boolean {
  return source.active && source.doc === document;
}
function selectionRange(
  source: SelectionSource,
  editor?: EventTarget | null,
): SelectionSnapshot | null {
  const pane = commentMount.current,
    displayed = pane && displayedInfo(pane);
  if (!pane || !displayed || !sourceIsCurrent(source)) return null;
  const selection = source.doc.defaultView?.getSelection();
  const root = reportRoot(pane);
  if (
    !selection ||
    selection.isCollapsed ||
    !selection.rangeCount ||
    !root ||
    (root !== editor && root.closest(".doc-editing")) ||
    (root.matches(".cm-content") &&
      pane.querySelector("[data-document-header] ~ * .doc-edit-button"))
  )
    return null;
  const range = selectionCommentRange(selection, root);
  if (
    !root.contains(range.startContainer) ||
    !root.contains(range.endContainer) ||
    range.startContainer.parentElement?.closest(".slide-editor") ||
    !range.toString().trim()
  )
    return null;
  selectionRoot = root;
  return { range, root, source };
}
function sameRange(a: Range, b: Range): boolean {
  return (
    a.startContainer === b.startContainer &&
    a.startOffset === b.startOffset &&
    a.endContainer === b.endContainer &&
    a.endOffset === b.endOffset
  );
}
function createSelectionSource(
  doc: Document,
  agentId: string | null,
  artifactId: string | null,
  version: string | null,
): SelectionSource {
  return {
    doc,
    agentId,
    artifactId,
    version,
    generation: ++selectionGeneration,
    active: true,
    pointerIds: new Set(),
    interactionStarted: 0,
    touch: false,
    changed: false,
    rangeAtStart: null,
    blocked: false,
    blockedRange: null,
    offerToken: 0,
  };
}
export function editorHasChanges(pane?: CommentPane): boolean {
  return (
    !!selectionDraft &&
    (!pane || selectionDraft.pane === pane) &&
    popoverInput.value.trim() !==
      (selectionDraft.edit?.comment.text.trim() ?? "")
  );
}
function offerSelectionComment(
  source: SelectionSource,
  editor?: EventTarget | null,
): void {
  if (
    selectionDraft?.edit ||
    (selectionDraft?.pane !== commentMount.current && editorHasChanges())
  )
    return;
  const selected = selectionRange(source, editor),
    pane = commentMount.current,
    id = activeId();
  const displayed = pane && displayedInfo(pane);
  if (
    !selected &&
    selectionDraft?.textRange &&
    !editorHasChanges() &&
    document.activeElement === selectionDraft.root &&
    document.getSelection()?.isCollapsed &&
    document.getSelection()?.rangeCount
  ) {
    cancelSelectionComment(undefined, true);
    return;
  }
  // Invariant: A collapsed tap, a selection outside the current artifact, and a
  // stale selection are all inert. In particular, do not cancel a floating
  // draft or clear a composer caret just because selectionchange fired
  // elsewhere.
  if (!selected || !pane || !id || !displayed || pane._notes.deleting) return;
  const version = displayed.version;

  const code = codeSelections.get(selected.root)?.select(selected.range);
  const quote = normalizeQuote(code?.text ?? selected.range.toString()).slice(
    0,
    MAX_QUOTE_CHARS,
  );
  if (!quote) return;
  const previousPane = selectionDraft?.pane;
  const same =
    previousPane === pane &&
    selectionDraft?.key === id &&
    selectionDraft.version === version &&
    selectionDraft.root === selected.root &&
    selectionDraft.source === selected.source &&
    sameRange(selectionDraft.range, selected.range);
  if (!same) {
    selectionDraft?.mark?.remove();
    selectionDraft?.crop?.release();
    setSelectionDraft({
      pane,
      key: id,
      version,
      root: selected.root,
      source,
      range: selected.range.cloneRange(),
      textRange: code && {
        start: code.start,
        end: code.end,
        insideBlock: code.insideBlock,
        rendered: code.rendered,
      },
      quote,
    });
    popoverInput.value = "";
  }
  positionPopover();
  if (previousPane && previousPane !== pane)
    commentPanes.get(previousPane)!.renderBar(previousPane);
  commentPanes.get(pane)!.renderBar(pane);
}
function selectionInteractionActive(source: SelectionSource): boolean {
  return source.pointerIds.size > 0 || source.touch;
}
function scheduleSelectionOffer(source: SelectionSource): void {
  const token = ++source.offerToken,
    generation = source.generation;
  requestAnimationFrame(() =>
    setTimeout(() => {
      if (
        token === source.offerToken &&
        generation === source.generation &&
        source.active &&
        sourceIsCurrent(source) &&
        !selectionInteractionActive(source)
      ) {
        offerSelectionComment(source);
      }
    }, 0),
  );
}
export function commentOnSlide(pane: CommentPane, badge: HTMLElement) {
  const key = currentCommentKey(pane),
    version = displayedInfo(pane)?.version;
  if (
    !key ||
    version === undefined ||
    pane._notes.deleting ||
    !pane.contains(badge) ||
    !canReplaceDraft(() => commentOnSlide(pane, badge))
  )
    return;
  cancelSelectionComment();
  commentMount.current = pane;
  const range = document.createRange();
  range.selectNodeContents(badge);
  setSelectionDraft({
    pane,
    key,
    version,
    root: reportRoot(pane)!,
    source: mainSelectionSource,
    range,
    quote: "Slide " + badge.textContent,
  });
  positionPopover();
  popoverInput.focus({ preventScroll: true });
}

/** Offer the comment popover for a box just drawn as `mark` over `frame`. */
export function offerBoxComment(
  frame: Element,
  mark: HTMLElement,
  box: CommentBox,
): void {
  const pane = commentMount.current,
    id = activeId(),
    version = pane && displayedInfo(pane)?.version;
  if (
    !pane ||
    !id ||
    version === undefined ||
    pane._notes.deleting ||
    !pane.contains(frame) ||
    (selectionDraft?.pane !== pane && editorHasChanges())
  ) {
    mark.remove();
    return;
  }
  const parent = mark.parentNode;
  const retry = () => {
    parent?.appendChild(mark);
    offerBoxComment(frame, mark, box);
  };
  if (box.image && !canReplaceDraft(retry)) {
    mark.remove();
    return;
  }
  if (selectionDraft?.mark !== mark) cancelSelectionComment();
  const range = frame.ownerDocument.createRange();
  range.selectNode(mark);
  const alt = box.image
    ? frame.querySelector("img")?.alt.replace(/\s+/g, " ").trim().slice(0, 80)
    : null;
  setSelectionDraft({
    pane,
    key: id,
    version,
    root: frame,
    source: mainSelectionSource,
    range,
    quote: box.page
      ? `Box on page ${box.page}`
      : alt
        ? `Box on image: ${alt}`
        : "Box on image",
    box,
    crop: prepareCommentCrop(frame, box),
    mark,
  });
  positionPopover();
  popoverInput.focus({ preventScroll: true });
}
/** Artifact text comments use the floating editor for their pending entries. */
export function canEditPendingComment(
  pane: CommentPane,
  comment: Comment,
): boolean {
  return !!pane._notes.threads && !comment.box && !!displayedInfo(pane);
}

/** True with no typed changes; otherwise asks, and Discard closes the box, then `retry`. */
function canReplaceDraft(retry: () => void): boolean {
  if (!editorHasChanges()) return true;
  const original = selectionDraft;
  void askToConfirm({
    title: "Discard your comment?",
    keep: "Keep editing",
    confirm: "Discard",
  }).then((discard) => {
    if (original !== selectionDraft) return;
    if (!discard) return popoverInput.focus({ preventScroll: true });
    cancelSelectionComment();
    retry();
  });
  return false;
}

/** Open the same editor from the highlighted text or its pending card. */
export function editPendingComment(
  pane: CommentPane,
  cid: string,
  anchor: HTMLElement,
): boolean {
  const key = currentCommentKey(pane);
  const comment = key ? comments.get(key)?.get(cid) : undefined;
  if (
    !key ||
    !comment ||
    !(
      canEditPendingComment(pane, comment) ||
      (comment.box && anchor.matches("mark.report-cbox"))
    ) ||
    pane._notes.deleting ||
    comment.version !== displayedInfo(pane)?.version
  )
    return false;
  const same = selectionDraft?.edit?.comment === comment;
  if (!same && !canReplaceDraft(() => editPendingComment(pane, cid, anchor)))
    return true;
  const value = same ? popoverInput.value : comment.text;
  cancelSelectionComment();
  commentMount.current = pane;
  setSelectionDraft({
    pane,
    key,
    version: comment.version,
    root: pane,
    source: mainSelectionSource,
    range: document.createRange(),
    quote: comment.quote,
    edit: { comment, anchor },
  });
  if (anchor.matches("mark") && !anchor.hasAttribute("tabindex"))
    anchor.tabIndex = -1;
  popoverInput.value = value;
  commentPanes.get(pane)!.renderBar(pane);
  positionPopover();
  popoverInput.focus({ preventScroll: true });
  return true;
}
function isSendShortcut(event: KeyboardEvent): boolean {
  const mac = /Mac|iPhone|iPad/.test(navigator.platform);
  return (
    event.key === "Enter" &&
    !event.isComposing &&
    !event.altKey &&
    !event.shiftKey &&
    (mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey)
  );
}
/** Focused images own their keyboard actions, not the comment submit shortcut. */
export function handleCommentShortcut(
  event: KeyboardEvent,
  root: Element,
): void {
  if (!isSendShortcut(event) || event.target instanceof HTMLImageElement)
    return;
  const bar = root.querySelector(".report-bar");
  if (!bar) return;
  if (
    selectionDraft?.pane === root &&
    !stageSelectionForSend(selectionDraft.pane)
  )
    return;
  const button = bar.querySelector<HTMLButtonElement>(".report-sendbar-send");
  if (!button || button.disabled) return;
  event.preventDefault();
  event.stopPropagation();
  button.click();
}
function editHighlight(
  pane: CommentPane,
  event: MouseEvent | KeyboardEvent,
): void {
  if (
    event.defaultPrevented ||
    event.altKey ||
    event.ctrlKey ||
    event.metaKey ||
    event.shiftKey ||
    !(event.target instanceof Element)
  )
    return;
  const mark = event.target.closest<HTMLElement>(
    `.report-doc ${commentMarkers}[data-cid]`,
  );
  if (!mark || mark.closest(interactiveText)) return;
  if (event instanceof KeyboardEvent) {
    if (
      event.isComposing ||
      event.repeat ||
      event.target !== mark ||
      !mark.matches(highlightControl)
    )
      return;
  } else if (!window.getSelection()?.isCollapsed) return;
  const cid = mark.dataset.cid;
  if (cid && editPendingComment(pane, cid, mark)) {
    event.preventDefault();
    event.stopPropagation();
  }
}
const commentPanes = new WeakMap<Element, CommentRendering>();
function clearStaleCards(pane: CommentPane): void {
  const rendering = commentPanes.get(pane);
  const key = currentCommentKey(pane);
  if (
    rendering &&
    key &&
    !comments.get(key)?.size &&
    pane.querySelector(".report-comment:not(.comment-thread)")
  ) {
    unmarkAll(commentRoot(pane));
    rendering.renderComments(pane);
  }
}
/** Let the pane take comments on a press, or now if no other pane owns them. */
export function claimComments(
  pane: CommentPane,
  rendering: CommentRendering,
  signal?: AbortSignal,
): void {
  if (!commentPanes.has(pane)) {
    commentPanes.set(pane, rendering);
    signal?.addEventListener(
      "abort",
      () => {
        keepUnsentSelection(pane);
        if (commentMount.current === pane) {
          mainSelectionSource.pointerIds.clear();
          mainSelectionSource.touch = false;
          mainSelectionSource.rangeAtStart = null;
          invalidateSelectionSequence(mainSelectionSource);
          if (pane.contains(document.getSelection()?.anchorNode ?? null))
            document.getSelection()?.removeAllRanges();
          mainSelectionSource.blockedRange = null;
        }
        commentPanes.delete(pane);
      },
      {
        once: true,
      },
    );
    pane.addEventListener(
      "doc-comment",
      async (event) => {
        const root = reportRoot(pane);
        if (!root || root !== event.target) return;
        const save = saveBeforeComment.get(root);
        if (save) {
          const selection = document.getSelection();
          if (!selection?.rangeCount) return;
          const range = selection.getRangeAt(0).cloneRange();
          if (
            !(await save()) ||
            signal?.aborted ||
            document.activeElement !== root ||
            !selection.rangeCount ||
            !sameRange(range, selection.getRangeAt(0))
          )
            return;
        }
        if (editorHasChanges()) {
          keepUnsentSelection();
          if (editorHasChanges()) return;
        }
        commentMount.current = pane;
        offerSelectionComment(mainSelectionSource, event.target);
        if (selectionDraft?.root === event.target && !popover.hidden)
          popoverInput.focus({ preventScroll: true });
      },
      { signal },
    );
    const interactive = pane.matches("[data-comment-threads], .image-view");
    pane.addEventListener(
      "keydown",
      (event) => {
        handleCommentShortcut(event, pane);
        if (interactive && (event.key === "Enter" || event.key === " "))
          editHighlight(pane, event);
      },
      { signal },
    );
    if (interactive)
      pane.addEventListener("click", (event) => editHighlight(pane, event), {
        signal,
      });
  }
  clearStaleCards(pane);
  if (!commentMount.current?.isConnected) commentMount.current = pane;
}
function onSelectionPointerDown(
  source: SelectionSource,
  event: PointerEvent,
): void {
  for (
    let node = event.target instanceof Element ? event.target : null;
    node;
    node = node.parentElement
  )
    if (commentPanes.has(node)) {
      commentMount.current = node as CommentPane;
      break;
    }
  beginSelectionInteraction(source, event);
  source.pointerIds.add(event.pointerId);
}
function currentSelectionRange(source: SelectionSource): Range | null {
  const selection = source.doc.getSelection();
  return selection?.rangeCount ? selection.getRangeAt(0) : null;
}
function beginSelectionInteraction(
  source: SelectionSource,
  event: Event,
): void {
  if (!selectionInteractionActive(source)) {
    source.changed = false;
    source.rangeAtStart = currentSelectionRange(source)?.cloneRange() ?? null;
  }
  source.interactionStarted = event.timeStamp;
  source.blocked = false;
  source.blockedRange = null;
  source.offerToken++;
}
function onSelectionPointerUp(
  source: SelectionSource,
  event: PointerEvent,
): void {
  source.pointerIds.delete(event.pointerId);
  finishSelectionInteraction(source);
}
function finishSelectionInteraction(
  source: SelectionSource,
  cancelled = false,
): void {
  if (selectionInteractionActive(source)) return;
  const range = cancelled ? currentSelectionRange(source) : null;
  const changed = cancelled
    ? range &&
      !range.collapsed &&
      (!source.rangeAtStart || !sameRange(range, source.rangeAtStart))
    : source.changed;
  source.changed = false;
  source.rangeAtStart = null;
  if (changed && !source.blocked) scheduleSelectionOffer(source);
  else if (cancelled) invalidateSelectionSequence(source);
}
function invalidateSelectionSequence(source: SelectionSource): void {
  source.changed = false;
  source.blocked = true;
  source.blockedRange = currentSelectionRange(source)?.cloneRange() ?? null;
  source.offerToken++;
}
function onSelectionPointerCancel(
  source: SelectionSource,
  event: PointerEvent,
): void {
  if (!source.pointerIds.delete(event.pointerId)) return;
  if (event.pointerType !== "touch") return invalidateSelectionSequence(source);
  source.touch = false;
  finishSelectionInteraction(source, true);
}
function onSelectionTouchStart(source: SelectionSource, event: Event): void {
  beginSelectionInteraction(source, event);
  source.touch = true;
}
function onSelectionTouchEnd(source: SelectionSource, cancelled = false): void {
  if (!source.touch) return;
  source.touch = false;
  finishSelectionInteraction(source, cancelled);
}
function onSelectionScroll(source: SelectionSource, event: Event): void {
  const target = event.target;
  const anchor = currentSelectionRange(source)?.startContainer;
  if (
    event.timeStamp < source.interactionStarted ||
    (target instanceof Node && popover.contains(target)) ||
    // Chat or another pane scrolling beside the selection leaves it in place.
    (target instanceof Element &&
      !(anchor && target.contains(anchor)) &&
      !(commentMount.current && target.contains(commentMount.current)))
  )
    return;
  invalidateSelectionSequence(source);
  positionPopover();
}
function installSelectionInteractions(source: SelectionSource): void {
  const { doc } = source;
  const onChange = () => {
    if (!source.active) return;
    if (selectionInteractionActive(source)) {
      source.changed = true;
      return;
    }
    if (source.blocked) {
      const range = currentSelectionRange(source);
      if (range && source.blockedRange && sameRange(range, source.blockedRange))
        return;
      source.blocked = false;
      source.blockedRange = null;
      source.offerToken++;
      if (!range) return;
    }
    scheduleSelectionOffer(source);
  };
  const onPointerDown = (event: Event) =>
    onSelectionPointerDown(source, event as PointerEvent);
  const onPointerUp = (event: Event) =>
    onSelectionPointerUp(source, event as PointerEvent);
  const onPointerCancel = (event: Event) =>
    onSelectionPointerCancel(source, event as PointerEvent);
  const onTouchStart = (event: Event) => onSelectionTouchStart(source, event);
  const onTouchEnd = () => onSelectionTouchEnd(source);
  const onTouchCancel = () => onSelectionTouchEnd(source, true);
  const onScroll = (event: Event) => onSelectionScroll(source, event);
  doc.addEventListener("selectionchange", onChange);
  doc.addEventListener("pointerdown", onPointerDown, true);
  doc.addEventListener("pointerup", onPointerUp, true);
  doc.addEventListener("pointercancel", onPointerCancel, true);
  doc.addEventListener("touchstart", onTouchStart, true);
  doc.addEventListener("touchend", onTouchEnd, true);
  doc.addEventListener("touchcancel", onTouchCancel, true);
  doc.addEventListener("scroll", onScroll, true);
}
const mainSelectionSource = createSelectionSource(document, null, null, null);
installSelectionInteractions(mainSelectionSource);
addEventListener(
  "scroll",
  (event) => onSelectionScroll(mainSelectionSource, event),
  true,
);
addEventListener("resize", () => positionPopover());
for (const type of ["resize", "scroll"])
  visualViewport?.addEventListener(type, () => {
    if (selectionDraft?.box) positionPopover();
  });
/** Before leaving a Doc with a typed, unsent comment, ask to discard it; `retry` runs after Discard. */
export function guardUnsentComment(
  pane: HTMLElement,
  retry: () => void,
): boolean {
  return (
    selectionDraft?.pane !== pane ||
    !usesThreads(selectionDraft.pane) ||
    !popoverInput.value.trim() ||
    canReplaceDraft(retry)
  );
}
export function keepUnsentSelection(owner?: HTMLElement): void {
  if (!selectionDraft || (owner && selectionDraft.pane !== owner)) return;
  if (!popoverInput.value.trim() || !editorHasChanges())
    cancelSelectionComment();
  else if (owner || !usesThreads(selectionDraft.pane))
    stageSelectionComment({
      focusCard: false,
      leaving: usesThreads(selectionDraft.pane),
    });
}

function stageSelectionComment({
  allowEmpty = false,
  focusCard = true,
  leaving = false,
} = {}): void {
  const draft = selectionDraft;
  if (!draft) return;
  const { pane } = draft;
  const id = leaving ? draft.key : currentCommentKey(pane);
  const note = popoverInput.value.trim();
  const displayed = displayedInfo(pane);
  if (!leaving && draftDetached(draft)) {
    cancelSelectionComment();
    return;
  }
  if (
    !id ||
    (!leaving &&
      (draft.key !== id ||
        pane._notes.deleting ||
        !sourceIsCurrent(draft.source) ||
        !displayed ||
        draft.version !== displayed.version))
  )
    return;
  if (!note && allowEmpty && !draft.box && !draft.edit) {
    cancelSelectionComment();
    return;
  }
  if (!note && (!allowEmpty || draft.edit)) {
    popoverInput.focus();
    return;
  }
  if (draft.edit) {
    const { comment, anchor } = draft.edit;
    const inEditor = anchor.closest(".doc-editing");
    if (comments.get(id)?.get(comment.cid) === comment) comment.text = note;
    cancelSelectionComment();
    notifyCommentChange(pane);
    commentPanes.get(pane)!.renderComments(pane);
    if (focusCard) {
      const target = inEditor
        ? pane.querySelector<HTMLElement>(
            `.report-comment[data-cid="${comment.cid}"] .report-comment-edit`,
          )
        : anchor;
      target?.focus({ preventScroll: true });
    }
    return;
  }
  const cid = newCommentId();
  const comparison = comparisonSources.get(draft.root);
  const sourceRange =
    comparison && !draft.box && !draft.textRange
      ? uniqueQuoteOffsets(comparison, draft.quote)
      : undefined;
  const textRange = draft.box
    ? undefined
    : (sourceRange ??
      draft.textRange ??
      textOffsets(draft.range, commentRoot(pane)));
  if (
    textRange &&
    (displayed?.markdownPreview || comparison) &&
    !sourceRange &&
    !draft.textRange
  )
    textRange.rendered = true;
  const posted: Comment = {
    cid,
    ...draft.target,
    version: draft.version ?? "",
    quote: draft.quote,
    textRange:
      textRange && textRange.start < textRange.end ? textRange : undefined,
    text: note,
    box: draft.box,
    crop: draft.crop,
  };
  if (usesThreads(pane)) {
    const image = draft.box?.image && boxImageIdentity(draft.root);
    if (image) posted.box = { ...draft.box!, ...image };
    return postComment(draft, posted, leaving);
  }
  const marks = draft.mark
    ? [draft.mark]
    : draft.textRange
      ? []
      : markRange(draft.range, cid);
  if (draft.mark) bindBox(pane, draft.mark, cid, draft.quote);
  draft.mark = undefined;
  if (!draft.textRange && !marks.length) {
    cancelSelectionComment();
    return;
  }
  cmap(id).set(cid, posted);
  draft.crop = undefined;
  cancelSelectionComment();
  commentPanes.get(pane)!.renderComments(pane);
  notifyCommentChange(pane);
  if (focusCard)
    pane
      .querySelector<HTMLElement>(
        `.report-comment[data-cid="${cid}"] :is(textarea, .report-comment-edit)`,
      )
      ?.focus({ preventScroll: true });
}
/** Artifact comments become the reader's drafts at once; a refusal keeps the editor open with the reason. */
function postComment(
  draft: SelectionDraft,
  note: Comment,
  leaving: boolean,
): void {
  const posted =
    draft.pane._notes.threads?.post(draft.pane, note, leaving) ??
    "Comments aren’t available here.";
  if (typeof posted === "string") {
    popoverError.textContent = posted;
    return positionPopover();
  }
  cancelSelectionComment();
  posted();
}
function bindBox(
  pane: CommentPane,
  mark: HTMLElement,
  cid: string,
  quote: string,
) {
  mark.dataset.cid = cid;
  if (pane.matches("[data-comment-threads], .image-view"))
    makeHighlightFocusable([mark], quote);
}
/** Re-place or hide the open popover after the shown document changed. */
export const syncSelectionDraft = (): void => positionPopover();
export function reanchor(
  pane: CommentPane,
  id: string,
  { pruneStale = false } = {},
): void {
  positionPopover();
  const key = commentKey(pane._notes.agentId, id, pane._notes.selectedPage);
  const map = key ? comments.get(key) : null;
  if (!map && !pruneStale) return;
  const roots = commentRoots(pane);
  const managed = roots.some((root) => codeSelections.has(root));
  if (pruneStale)
    for (const root of roots)
      for (const marker of root.querySelectorAll<HTMLElement>(
        `${commentMarkers}[data-cid]`,
      ))
        if (
          (!managed || marker.classList.contains("report-cbox")) &&
          !map?.has(marker.dataset.cid!)
        )
          unwrapMark(marker);
  if (!map || !key) return;
  const version = displayedInfo(pane)?.version;
  for (const comment of map.values()) {
    if (comment.version !== version || (managed && !comment.box)) continue;
    const marker = `mark[data-cid="${comment.cid}"]`;
    const editable = canEditPendingComment(pane, comment);
    if (roots.some((root) => root.querySelector(marker))) {
      if (editable) {
        const marks = roots.flatMap((root) => [
          ...root.querySelectorAll<HTMLElement>(marker),
        ]);
        if (!marks.some((mark) => mark.matches(highlightControl)))
          makeHighlightFocusable(marks, comment.quote);
      }
      continue;
    }
    const { box } = comment;
    if (box) {
      const frame = roots.map((root) => findBoxFrame(root, box)).find(Boolean);
      if (!frame) continue;
      if (!box.image)
        bindBox(pane, placeBox(frame, box), comment.cid, comment.quote);
      else
        void Promise.all([
          comment.crop?.inlineSource,
          inlineBoxSource(frame),
        ]).then(([saved, current]) => {
          if (
            saved &&
            saved === current &&
            pane.contains(frame) &&
            comments.get(key)?.get(comment.cid) === comment &&
            displayedInfo(pane)?.version === comment.version &&
            !frame.querySelector(marker)
          )
            bindBox(pane, placeBox(frame, box), comment.cid, comment.quote);
        });
      continue;
    }
    for (const doc of roots) {
      const range = findQuote(doc, comment);
      if (range) {
        const marks = markRange(range, comment.cid);
        if (editable) makeHighlightFocusable(marks, comment.quote);
        break;
      }
    }
  }
}
