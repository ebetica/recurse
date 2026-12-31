// Match a saved quote to the document text, excluding transient box hints.
import type { Comment } from "../comment-state.js";
export const MAX_QUOTE_CHARS = 600;
export const normalizeQuote = (text: string): string =>
  text.replace(/\s+/g, " ").trim();
const boxHintSelector = ".files-box-hint";
export function textOffsets(
  range: Range,
  root: Element | null,
): Comment["textRange"] {
  if (!root?.contains(range.commonAncestorContainer)) return;
  const hints = root.querySelectorAll(boxHintSelector);
  const textLength = (part: Range) => {
    let length = part.toString().length;
    for (const hint of hints) {
      if (!part.intersectsNode(hint)) continue;
      const overlap = part.cloneRange();
      overlap.selectNodeContents(hint);
      if (overlap.compareBoundaryPoints(Range.START_TO_START, part) < 0)
        overlap.setStart(part.startContainer, part.startOffset);
      if (overlap.compareBoundaryPoints(Range.END_TO_END, part) > 0)
        overlap.setEnd(part.endContainer, part.endOffset);
      length -= overlap.toString().length;
    }
    return length;
  };
  const prefix = range.cloneRange();
  prefix.selectNodeContents(root);
  prefix.setEnd(range.startContainer, range.startOffset);
  const start = textLength(prefix);
  return { start, end: start + textLength(range) };
}

export function textOf(root: Element) {
  const walker = root.ownerDocument.createTreeWalker(
    root,
    NodeFilter.SHOW_TEXT,
  );
  const nodes: { node: Text; start: number }[] = [];
  let full = "";
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.parentElement?.closest(boxHintSelector)) continue;
    nodes.push({ node: node as Text, start: full.length });
    full += node.textContent ?? "";
  }
  return { full, nodes };
}

export function quoteIndex(full: string, space = false) {
  const chars: string[] = [];
  const offsets: number[] = [];
  for (let i = 0; i < full.length; i++) {
    const blank = /\s/.test(full[i]!);
    if (blank && space) continue;
    chars.push(blank ? " " : full[i]!);
    offsets.push(i);
    space = blank;
  }
  return { text: chars.join(""), offsets };
}

export function uniqueQuoteOffsets(
  full: string,
  quote: string,
): Comment["textRange"] {
  if (!quote || quote.length >= MAX_QUOTE_CHARS) return;
  const { text, offsets } = quoteIndex(full);
  const at = text.indexOf(quote);
  if (at < 0 || text.indexOf(quote, at + 1) >= 0) return;
  return { start: offsets[at], end: offsets[at + quote.length - 1] + 1 };
}

export function findQuote(
  doc: Element,
  { quote, textRange }: Pick<Comment, "quote" | "textRange">,
): Range | null {
  const { full, nodes } = textOf(doc);
  const verified =
    textRange &&
    textRange.end <= full.length &&
    normalizeQuote(full.slice(textRange.start, textRange.end)).slice(
      0,
      MAX_QUOTE_CHARS,
    ) === quote;
  const offsets = verified ? textRange : uniqueQuoteOffsets(full, quote);
  if (!offsets) return null;
  const locate = (offset: number) => {
    for (const segment of nodes)
      if (
        offset >= segment.start &&
        offset <= segment.start + segment.node.length
      )
        return { node: segment.node, offset: offset - segment.start };
    return null;
  };
  const first = locate(offsets.start),
    last = locate(offsets.end);
  if (!first || !last) return null;
  const range = doc.ownerDocument.createRange();
  range.setStart(first.node, first.offset);
  range.setEnd(last.node, last.offset);
  return range;
}
