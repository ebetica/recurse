// Order a document's drafts and compose one message with the shown passages and image crops.
import type { ThreadComment } from "./thread-store.js";
import type { CommentStore as Store } from "./comment-sync.js";
import type { CommentPane, Comment, displayedInfo } from "./comment-state.js";
import { anchorIn, type Anchor } from "./comment-anchors.js";
import { prepareCommentCrop, type PreparedCrop } from "./comment-crops.js";
import { prepareCommentMessage } from "./comment-message.js";
import type { Submission } from "./comment-outbox.js";
import { commentRoot, comparisonSources } from "./selection-comments.js";
import { uniqueQuoteOffsets } from "./selection-text/index.js";

export interface Thread {
  root: ThreadComment;
  replies: ThreadComment[];
  anchor: Anchor;
}

export const isDraft = (item: ThreadComment) =>
  item.mine && item.status === "draft";
export const visibleDrafts = (threads: Thread[]) =>
  threads.flatMap(({ root, replies }) => [root, ...replies].filter(isDraft));
/** The reader's drafts: those on the shown page in document order, then the rest oldest first. */
export function drafts(store: Store, threads: Thread[]): ThreadComment[] {
  const shown = visibleDrafts(threads);
  const ids = new Set(shown.map((item) => item.id));
  return [
    ...shown,
    ...store.comments
      .filter((item) => isDraft(item) && !ids.has(item.id))
      .sort((a, b) => a.created - b.created),
  ];
}

/** One chat message with every draft, composed from the shown passages; box drafts take a crop of their image. */
export function compose(
  pane: CommentPane,
  recipient: string,
  info: NonNullable<ReturnType<typeof displayedInfo>>,
  store: Store,
  items: ThreadComment[],
  threads: Thread[],
  submit: Submission,
) {
  const placed = new Map(threads.map((thread) => [thread.root.id, thread]));
  const shownRoot = commentRoot(pane);
  const source = shownRoot && comparisonSources.get(shownRoot);
  const page = pane._notes.selectedPage ?? undefined;
  const ranges = new Map<string, Range>();
  const labels = new Map<string, string>();
  const pages = new Map<string, Comment[]>();
  const crops: PreparedCrop[] = [];
  for (const item of items) {
    const root = (item.reply_to && byId(store, item.reply_to)) || item;
    const anchor = placed.get(root.id)?.anchor;
    const shown = shownRoot && !root.box && root.page === page;
    const passage = shown
      ? anchorIn(shownRoot, root, info.version ?? undefined)
      : null;
    if (passage && !passage.gone) ranges.set(item.id, passage.range);
    const textRange = !shown
      ? undefined
      : source
        ? uniqueQuoteOffsets(source, root.quote)
        : root.text_range;
    labels.set(
      item.id,
      item.reply_to
        ? `reply in comment thread ${item.reply_to}`
        : `comment ${item.id}`,
    );
    const box = item.reply_to ? undefined : root.box;
    const frame = box && anchor?.box?.isConnected && anchor.box.parentElement;
    const crop = frame ? prepareCommentCrop(frame, box) : undefined;
    if (crop) crops.push(crop);
    const group = root.page ?? "";
    pages.set(group, [
      ...(pages.get(group) ?? []),
      {
        cid: item.id,
        agentId: store.agent,
        artifactId: store.artifact,
        version: root.version,
        page: root.page,
        title: info.title,
        quote:
          root.author.kind === "agent" && item.reply_to
            ? `${root.quote}\nAgent comment: ${root.text}`
            : root.quote,
        textRange,
        text: item.text,
        box,
        crop,
      },
    ]);
  }
  const message = prepareCommentMessage(
    pane,
    recipient,
    [...pages].map(([page, notes]) => ({
      doc: { ...info, page: page || undefined },
      notes,
    })),
    { ranges, labels, submit },
  );
  return {
    send: message.send,
    cancel: () => {
      message.cancel();
      for (const crop of crops) crop.release();
    },
  };
}

export const byId = (store: Store, id: string) =>
  store.comments.find((item) => item.id === id);
