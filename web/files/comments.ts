// Files and Explorer bind selection drafts, marks and cards to the visible reading view.
import {
  claimComments,
  commentKey,
  commentRendering,
  createCommentState,
  reanchor,
  syncSelectionDraft,
  type CommentPane,
} from "../artifacts/index.js";
import { commentMount } from "../comments/selection-draft/index.js";
import { highlightSource } from "../source-preview.js";
import { cachedEntry } from "./collection.js";
import { diffPending } from "./diff-preview.js";
import type { SessionFile } from "./model.js";

export interface FileCommentElement extends HTMLElement {
  _rs?: CommentPane["_rs"];
}

let diffReady: (element: FileCommentElement, cid: string) => void;

export function configureFileComments(
  fileViews: ReadonlyMap<
    FileCommentElement,
    { cid: string; file: SessionFile }
  >,
  onDiffReady: typeof diffReady,
): void {
  diffReady = onDiffReady;
  document.addEventListener("recurse:comments-changed", (event) => {
    const key = (event as CustomEvent<string>).detail;
    for (const [element, { cid, file }] of fileViews) {
      if (
        element === event.target ||
        !element.isConnected ||
        !file.id ||
        key !== commentKey(cid, file.id)
      )
        continue;
      reanchor(element as CommentPane, file.id, { pruneStale: true });
      commentRendering.renderComments(element as CommentPane);
    }
  });
}

function fileDoc(file: SessionFile) {
  const id =
    file.storage === "path" ? file.path && "explorer:" + file.path : file.id;
  return id
    ? {
        noun: "file" as const,
        id,
        title: file.name,
        path: file.storage === "path" ? file.path : undefined,
        version: file.key,
      }
    : null;
}

// Spec: A shown text preview takes selection comments exactly like an Artifact
// version: staged in the comment bar, submitted to this conversation.
export function syncComments(
  element: FileCommentElement,
  cid: string,
  file: SessionFile | null,
  gallery?: { files: SessionFile[]; open(file: SessionFile): void },
) {
  const pending = file && diffPending(cachedEntry(cid)?.previews.get(file.key));
  if (pending) void pending.then(() => diffReady(element, cid));
  const doc = element.querySelector(".report-doc") ? file : null;
  const contentInfo = doc && fileDoc(doc);
  const source = element.querySelector(".files-source");
  if (source && doc) highlightSource(source, doc.name);
  bindFileComments(
    element,
    cid,
    contentInfo,
    gallery?.files.flatMap((item) => {
      const info = fileDoc(item);
      return info && info.id !== contentInfo?.id
        ? [{ ...info, open: () => gallery.open(item) }]
        : [];
    }),
  );
}

/** Bind only after the visible document has its final text for this paint. */
export function bindFileComments(
  element: FileCommentElement,
  cid: string,
  contentInfo: CommentPane["_rs"]["contentInfo"],
  galleryDocs?: CommentPane["_rs"]["galleryDocs"],
) {
  const id = contentInfo?.id ?? null;
  // Invariant: an in-flight send clears flags on the object it started with.
  element._rs ??= createCommentState(cid);
  Object.assign(element._rs, {
    agentId: cid,
    selId: id,
    contentInfo,
    galleryDocs,
  });
  const pane = element as CommentPane;
  if (!id) {
    syncSelectionDraft();
    if (commentMount.current === pane) commentMount.current = null;
    return;
  }
  claimComments(pane, commentRendering);
  reanchor(pane, id);
  commentRendering.renderComments(pane);
}
