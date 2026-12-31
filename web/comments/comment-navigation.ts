// Resolving a comment removes its card and can reflow the document. Follow the order at the visit.
import type { Comment, CommentPane } from "./comment-state.js";
import { commentRoot, currentCommentKey } from "./selection-comments.js";
import type { Thread } from "./thread-message.js";

type Item = Thread | Comment;
const id = (item: Item) => ("root" in item ? item.root.id : item.cid);
interface Visit {
  doc: string | null;
  id: string;
  order: string[];
  scroll: number;
  passage?: Range;
}
const visits = new WeakMap<CommentPane, Visit>();

function scroller(pane: CommentPane) {
  let node = commentRoot(pane) ?? pane;
  while (
    node.parentElement &&
    !/auto|scroll/.test(getComputedStyle(node).overflowY)
  )
    node = node.parentElement;
  return node;
}

export function visitComment(pane: CommentPane, key: string, items: Item[]) {
  const item = items.find((item) => id(item) === key);
  if (!item) return;
  visits.set(pane, {
    doc: currentCommentKey(pane),
    id: key,
    order: items.map(id),
    scroll: scroller(pane).scrollTop,
    passage: "anchor" in item ? item.anchor.range : undefined,
  });
}

export function stepComment<T extends Item>(
  pane: CommentPane,
  items: T[],
  by: -1 | 1,
): T {
  const node = scroller(pane);
  const view = node.getBoundingClientRect();
  const root = commentRoot(pane);
  const anchor = (item: Item) =>
    "anchor" in item
      ? (item.anchor.box ?? item.anchor.range)
      : root?.querySelector(`mark[data-cid="${item.cid}"]`);
  const order = by > 0 ? items : items.toReversed();
  const first = order[0]!;
  const last = visits.get(pane);
  if (last?.doc === currentCommentKey(pane)) {
    const index = order.findIndex((item) => id(item) === last.id);
    const visible = (target?: Range | Element | null) => {
      const rect = target?.getBoundingClientRect();
      return rect && rect.top < view.bottom && rect.bottom > view.top;
    };
    const key = CSS.escape(last.id);
    const card = `.report-comments :is([data-thread="${key}"],[data-cid="${key}"])`;
    if (
      node.scrollTop === last.scroll ||
      visible(index < 0 ? last.passage : anchor(order[index]!)) ||
      visible(pane.querySelector(card))
    ) {
      if (index >= 0) return order[index + 1] ?? first;
      const open = new Map(items.map((item) => [id(item), item]));
      const saved = by > 0 ? last.order : last.order.toReversed();
      for (const key of saved.slice(saved.indexOf(last.id) + 1)) {
        const next = open.get(key);
        if (next) return next;
      }
      return first;
    }
  }
  return (
    order.find((item) => {
      const rect = anchor(item)?.getBoundingClientRect();
      return rect && (by > 0 ? rect.top >= view.top : rect.top < view.top);
    }) ?? first
  );
}
