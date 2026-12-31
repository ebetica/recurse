// Marked can split one disclosure across several blocks or join adjacent HTML sections.
import type { Token } from "marked";
export function* toggleBlocks(tokens: Token[]): Generator<Token> {
  let parts: Token[] | undefined;
  for (const token of tokens) {
    if (token.type !== "html") {
      if (parts) parts.push(token);
      else yield token;
      continue;
    }
    for (const raw of token.raw.split(
      /(?=^ {0,3}<details\b)|(?<=<\/details>)(?=\n)/im,
    )) {
      const part = { ...token, raw };
      if (/^ {0,3}<details\b/i.test(raw)) {
        if (parts) yield* parts;
        parts = [];
      }
      if (!parts) yield part;
      else {
        parts.push(part);
        if (/<\/details>$/i.test(raw)) {
          yield { type: "toggle", raw: parts.map((p) => p.raw).join("") };
          parts = undefined;
        }
      }
    }
  }
  if (parts) yield* parts;
}

const details = /^ {0,3}<details(\s+open)?\s*>\s*/i;
const summary = "<summary>";
const nonBreakTag = /<(?!br(?: ?\/)?>)/i;

export function startsToggle(raw: string) {
  const opening = details.exec(raw);
  // A live chunk can end partway through either opening tag.
  if (!opening) return /^ {0,3}<details(?:\s+o(?:p(?:en?)?)?)?\s*$/i.test(raw);
  const after = opening[0].length;
  const heading = raw.slice(after, after + summary.length).toLowerCase();
  if (heading !== summary) return summary.startsWith(heading);
  const label = raw.slice(after + summary.length);
  const tag = label.search(nonBreakTag);
  if (tag < 0) return true;
  const tail = label.slice(tag, tag + 10).toLowerCase();
  return (
    "</summary>".startsWith(tail) ||
    "<br/>".startsWith(tail) ||
    "<br />".startsWith(tail)
  );
}

export function toggleParts(raw: string, reply = false) {
  const opening = details.exec(raw);
  if (!opening) return;
  const [tag, open] = opening;
  const match =
    /^(<summary>)([\s\S]*?)(<\/summary>\s*)([\s\S]*)(<\/details>)$/i.exec(
      raw.slice(tag.length),
    );
  if (!match) return;
  const [, heading, label, middle, text, end] = match;
  const start = tag + heading;
  if (
    /<\/?details\b/i.test(text!) ||
    (reply
      ? nonBreakTag
      : /<(?!\/?(?:strong|em|b|i|code|u|br)>|a href="[^"<>]*">|\/a>)/i
    ).test(label!)
  )
    return;
  return { start, open: !!open, label: label!, middle, text: text!, end };
}
