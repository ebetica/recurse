// Finds where an Artifact comment belongs in the shown document, whichever version it was made on:
// its saved text range while that still holds the quote, else the quote's occurrence nearest that
// range. A quote that is gone keeps a collapsed place at its old offset, so its card stays nearby.
import { boxImageIdentity, findBoxFrame, placeBox } from "./box/index.js";
import {
  textOf,
  quoteIndex,
  MAX_QUOTE_CHARS,
  normalizeQuote,
} from "./selection-text/index.js";
import type { CommentPane } from "./comment-state.js";
import type { ThreadComment } from "./thread-store.js";

export interface Anchor {
  /** The quoted text, a box's image frame, or (when `gone`) a collapsed place. */
  range: Range;
  gone: boolean;
  box?: HTMLElement;
}

/** Each start of `quote` in `full` with whitespace runs collapsed, as [start, end) in `full`. */
function occurrences(full: string, quote: string): [number, number][] {
  const { text, offsets } = quoteIndex(full, true);
  const found: [number, number][] = [];
  for (let at = text.indexOf(quote); at >= 0; at = text.indexOf(quote, at + 1))
    found.push([offsets[at]!, offsets[at + quote.length - 1]! + 1]);
  return found;
}

function rangeAt(
  root: Element,
  { nodes }: ReturnType<typeof textOf>,
  start: number,
  end: number,
) {
  const locate = (offset: number) => {
    for (let i = nodes.length - 1; i >= 0; i--)
      if (nodes[i]!.start <= offset)
        return { node: nodes[i]!.node, offset: offset - nodes[i]!.start };
    return null;
  };
  const first = locate(start),
    last = locate(end);
  const range = root.ownerDocument.createRange();
  if (!first || !last) {
    range.selectNodeContents(root);
    range.collapse(true);
    return range;
  }
  range.setStart(first.node, Math.min(first.offset, first.node.length));
  range.setEnd(last.node, Math.min(last.offset, last.node.length));
  return range;
}

/** The frame showing a box's image in `version`: the same authored image, else none. */
function imageFrame(
  root: Element,
  { box, version: made }: ThreadComment,
  version: string | undefined,
): Element | null {
  if (!box?.image || box.src === undefined)
    return !box?.image || made === version ? findBoxFrame(root, box!) : null;
  if (root.matches(".files-image-frame")) {
    const doc = root.closest<CommentPane>(".image-view")?._notes.docImage;
    const image = boxImageIdentity(root);
    if (!doc || image?.src !== box.src || image.alt !== (box.alt ?? ""))
      return null;
    const nearest = doc.occurrences.reduce((a, b) =>
      Math.abs(a - box.image!) <= Math.abs(b - box.image!) ? a : b,
    );
    return nearest === doc.index ? root : null;
  }
  let best: Element | null = null;
  let distance = Infinity;
  for (const frame of root.querySelectorAll(
    ".report-box-frame[data-box-image]",
  )) {
    const image = boxImageIdentity(frame);
    if (image?.src !== box.src || image.alt !== (box.alt ?? "")) continue;
    const away = Math.abs(
      Number((frame as HTMLElement).dataset.boxImage) - box.image,
    );
    if (away < distance) [best, distance] = [frame, away];
  }
  return best;
}

/** Where `comment` belongs in `root` as shown at `version`; boxes are drawn on their image frame. */
export function anchorIn(
  root: Element,
  comment: ThreadComment,
  version?: string,
): Anchor {
  if (comment.box) {
    const frame = imageFrame(root, comment, version);
    const range = root.ownerDocument.createRange();
    if (!frame) {
      range.selectNodeContents(root);
      range.collapse(true);
      return { range, gone: true };
    }
    range.selectNode(frame);
    const current = frame.querySelector<HTMLElement>(
      `mark.report-cbox[data-thread="${CSS.escape(comment.id)}"]`,
    );
    const box = placeBox(frame, comment.box, current ?? undefined);
    box.classList.remove("report-cmark");
    box.dataset.thread = comment.id;
    box.setAttribute("role", "button");
    box.setAttribute(
      "aria-label",
      `Open comment: ${comment.text.slice(0, 80)}`,
    );
    box.tabIndex = 0;
    return { range, gone: false, box };
  }
  const text = textOf(root);
  const saved = comment.text_range;
  if (
    saved &&
    saved.end <= text.full.length &&
    normalizeQuote(text.full.slice(saved.start, saved.end)).slice(
      0,
      MAX_QUOTE_CHARS,
    ) === comment.quote
  )
    return { range: rangeAt(root, text, saved.start, saved.end), gone: false };
  const near = saved?.start ?? 0;
  const found = comment.quote
    ? occurrences(text.full, comment.quote).sort(
        (a, b) => Math.abs(a[0] - near) - Math.abs(b[0] - near),
      )[0]
    : undefined;
  if (found)
    return { range: rangeAt(root, text, found[0], found[1]), gone: false };
  const place = Math.min(near, text.full.length);
  return { range: rangeAt(root, text, place, place), gone: true };
}

/** Remove the boxes drawn for comment threads. */
export function clearAnchors(
  root: Element | null,
  keep?: Set<HTMLElement>,
): void {
  for (const box of root?.querySelectorAll<HTMLElement>(
    "mark.report-cbox[data-thread]",
  ) ?? [])
    if (!keep?.has(box)) box.remove();
}
