// A Doc image can outlive its original pane. Keep the revision and the positions of identical images.
import {
  createCommentState,
  displayedInfo,
  type CommentPane,
} from "./comment-state.js";
import { commentRendering } from "./comment-bar.js";
import { claimComments, commentRoot } from "./selection-comments.js";

export function docImageComments(
  image: HTMLImageElement,
): CommentPane["_notes"] | undefined {
  const pane = image.closest<CommentPane>("[data-comment-threads]");
  const frame = image.closest<HTMLElement>("[data-box-image]");
  const source = frame?.dataset.imageSource;
  if (!pane || !frame || source === undefined) return;
  const contentInfo = displayedInfo(pane);
  const { agentId, selId, selectedPage } = pane._notes;
  const root = commentRoot(pane);
  if (!agentId || !contentInfo || !root?.contains(frame)) return;
  const occurrences = [
    ...root.querySelectorAll<HTMLElement>("[data-box-image]"),
  ]
    .filter(
      (node) =>
        node.dataset.imageSource === source &&
        node.querySelector("img")?.alt === image.alt,
    )
    .map((node) => Number(node.dataset.boxImage));
  return {
    ...createCommentState(agentId),
    threads: pane._notes.threads,
    selId,
    selectedPage,
    contentInfo,
    docImage: {
      index: Number(frame.dataset.boxImage),
      source,
      alt: image.alt,
      occurrences,
    },
  };
}

export function showDocImageComments(
  body: HTMLElement,
  state: CommentPane["_notes"],
) {
  const pane = body as CommentPane;
  const frame = pane.querySelector<HTMLElement>(".files-image-frame");
  const doc = state.docImage!;
  if (!frame) return;
  pane._notes = state;
  frame.dataset.boxImage = String(doc.index);
  frame.dataset.imageSource = doc.source;
  frame.querySelector("img")!.alt = doc.alt;
  claimComments(pane, commentRendering);
  commentRendering.renderComments(pane);
}
