// Bind selection drafts, marks and cards to the file in the visible reading view.
import {
  claimComments,
  commentKey,
  commentRendering,
  createCommentState,
  reanchor,
  syncSelectionDraft,
  type CommentPane,
} from "../comments/index.js";
import { commentMount } from "../comments/selection-draft/index.js";
import { highlightSource } from "../source-preview.js";
import { cachedEntry } from "./collection.js";
import { diffPending } from "./diff-preview.js";
import type { SessionFile } from "./model.js";
import type { FilePreviewElement } from "./preview.js";

export interface FileCommentElement extends HTMLElement {
  _notes?: CommentPane["_notes"];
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
  if (!file.id && file.storage === "published" && file.image_url) {
    const url = new URL(file.image_url, location.href);
    const artifact =
      /^\/api\/(?:backends\/[^/]+\/)?artifacts\/([^/]+)\/file$/.exec(
        url.pathname,
      )?.[1];
    const version = url.searchParams.get("version");
    const path = url.searchParams.get("path");
    if (url.origin === location.origin && artifact && version && path)
      return {
        noun: "file" as const,
        id: `${artifact}/${version}/${path}`,
        title: file.name,
        version,
      };
  }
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
  gallery?: {
    files: SessionFile[];
    open(file: SessionFile): FilePreviewElement | null;
  },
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
      if (!info) return [];
      const open = async () => {
        const target = gallery.open(item);
        const preview = target?._preview;
        // The tab exists before the viewer has mounted its marks and cards.
        await preview?.mounted;
        if (!target?.isConnected || !preview?.ready || preview.ready.aborted)
          return null;
        const pane = target as CommentPane;
        return pane._notes?.selId === info.id ? pane : null;
      };
      return [{ ...info, open }];
    }),
  );
}

/** Bind only after the visible document has its final text for this paint. */
function bindFileComments(
  element: FileCommentElement,
  cid: string,
  contentInfo: CommentPane["_notes"]["contentInfo"],
  galleryDocs?: CommentPane["_notes"]["galleryDocs"],
) {
  const id = contentInfo?.id ?? null;
  // Invariant: an in-flight send clears flags on the object it started with.
  element._notes ??= createCommentState(cid);
  Object.assign(element._notes, {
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
