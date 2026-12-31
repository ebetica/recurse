// Document viewers supply what is on screen; the page owns selection, drafts and delivery.
import { registerCommentSource } from "../comments.js";
import { state } from "../state.js";
import { commentMount, selectionDraft } from "./selection-draft/index.js";
import { installBoxComments } from "./box/index.js";
import { registerStore, type ThreadStore } from "./thread-store.js";
import { resumeStore, commentsStale } from "./comment-sync.js";
import {
  createCommentState,
  type CommentDoc,
  type CommentPane,
} from "./comment-state.js";
import {
  dismissResolution,
  post,
  renderThreads,
  renderThreadBar,
  threadPanes,
  releaseThreads,
  refreshStore,
} from "./comment-threads.js";
import { commentRendering, renderBar, renderComments } from "./comment-bar.js";
import {
  commentRoots,
  unmarkAll,
  claimComments,
  stagedNotes,
  editorHasChanges,
  keepUnsentSelection,
  dropAllComments,
  currentCommentKey,
  pendingFor,
  pendingCommentVersion,
  cancelSelectionComment,
  guardUnsentComment,
  commentOnSlide,
  reanchor,
  comparisonSources,
  saveBeforeComment,
} from "./selection-comments.js";

registerCommentSource({
  count: () => stagedNotes(state.selectedId).length,
  preview: () =>
    stagedNotes(state.selectedId)
      .map((note) =>
        [note.title, note.page, note.quote, note.text]
          .filter(Boolean)
          .join("\n"),
      )
      .join("\n\n"),
  editing: editorHasChanges,
  stage: keepUnsentSelection,
  discard: () => dropAllComments(state.selectedId),
});

/** Register a document store until replaced or aborted. Waiting work resumes on registration. */
export function threads(options: ThreadStore) {
  const store = registerStore(options);
  const refresh = () => refreshStore(store.name);
  store.signal.addEventListener("abort", refresh, { once: true });
  setTimeout(() => {
    if (store.signal.aborted) return;
    resumeStore(store);
    refresh();
  }, 0);
  return { changed: () => commentsStale(store) };
}

interface View {
  agent: string | null;
  id: string | null;
  page?: string | null;
  document: CommentDoc | null;
  disabled?: boolean;
}

/** Attach to a viewer with a .report-doc, .report-bar and .report-comments. */
export function comments(
  body: HTMLElement,
  options: {
    view(): View;
    /** The name used in threads(). Omit for local notes with no server threads. */
    store?: string;
    afterChange?(): void;
    signal?: AbortSignal;
  },
) {
  const pane = body as CommentPane;
  const { view, store, afterChange, signal } = options;
  signal?.throwIfAborted();
  pane._notes = {
    ...createCommentState(""),
    threads: store
      ? {
          name: store,
          post,
          renderComments(target) {
            renderThreads(target);
            if (target === pane) afterChange?.();
          },
          renderBar(target) {
            renderThreadBar(target);
            if (target === pane) afterChange?.();
          },
        }
      : undefined,
    get agentId() {
      return view().agent;
    },
    get selId() {
      return view().id;
    },
    get selectedPage() {
      return view().page;
    },
    get contentInfo() {
      const doc = view().document;
      return doc?.version === null ? { ...doc, version: "" } : doc;
    },
    get deleting() {
      return !!view().disabled;
    },
  };
  body.toggleAttribute("data-comment-threads", !!store);
  installBoxComments(
    body.querySelector<HTMLElement>(".report-doc") ?? body,
    signal,
  );
  function attach() {
    if (signal?.aborted) return;
    if (store) threadPanes.add(pane);
    claimComments(pane, commentRendering, signal);
  }
  function detach() {
    if (!signal?.aborted) keepUnsentSelection(pane);
    threadPanes.delete(pane);
    if (commentMount.current === pane) commentMount.current = null;
  }
  attach();
  signal?.addEventListener(
    "abort",
    () => {
      detach();
      pane.removeAttribute("data-comment-threads");
      releaseThreads(pane);
      for (const root of commentRoots(pane)) unmarkAll(root);
    },
    { once: true },
  );
  return {
    attach,
    detach,
    draw({
      anchor,
      pruneStale = false,
    }: { anchor?: string | null; pruneStale?: boolean } = {}) {
      if (signal?.aborted) return;
      if (
        store &&
        selectionDraft?.pane === pane &&
        (selectionDraft.key !== currentCommentKey(pane) ||
          selectionDraft.version !== pane._notes.contentInfo?.version)
      )
        keepUnsentSelection(pane);
      if (anchor) reanchor(pane, anchor, { pruneStale });
      renderComments(pane);
    },
    clearMarks() {
      for (const root of commentRoots(pane)) unmarkAll(root);
    },
    bar: () => renderBar(pane),
    loading: () => renderThreadBar(pane),
    dismissResolution: () => dismissResolution(pane),
    pending() {
      const key = currentCommentKey(pane);
      return {
        count: pendingFor(key),
        version: pendingCommentVersion(pane),
        editing: editorHasChanges(pane),
      };
    },
    guard: (retry: () => void) => guardUnsentComment(pane, retry),
    cancel: () => cancelSelectionComment(pane),
    stage: () => keepUnsentSelection(pane),
    commentOn: (badge: HTMLElement) => commentOnSlide(pane, badge),
    source(root: Element, text?: string) {
      if (text === undefined) comparisonSources.delete(root);
      else comparisonSources.set(root, text);
    },
    beforePost(root: Element, save?: () => Promise<boolean>) {
      if (save) saveBeforeComment.set(root, save);
      else saveBeforeComment.delete(root);
    },
  };
}
