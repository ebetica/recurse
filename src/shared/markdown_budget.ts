// Bound expansion before inline parsing; sanitizing HTML is too late.
import {
  Lexer,
  Tokenizer,
  type MarkedExtension,
  type MarkedOptions,
} from "marked";

const MAX_INLINE = 8_192;
const MAX_TABLE_CELLS = 40_000;
const MAX_REFERENCE_WORK = 2_000_000;
const MAX_NESTING = 64;
const MAX_EMPHASIS_MARKERS = 256;

export function markdownComplexity(
  text: string,
  options: MarkedOptions,
): string | null {
  let cells = 0,
    width = 0,
    inTable = false,
    inList = false;
  let brackets = 0,
    run = 0,
    square = 0,
    round = 0,
    emphasis = 0;
  for (const [line] of text.matchAll(/[^\r\n]*(?:\r\n?|\n|$)/g)) {
    if (/^[ \t]*(?:\r?\n|\r)?$/.test(line)) {
      width = run = square = round = emphasis = 0;
      inTable = inList = false;
      continue;
    }
    const heading = /^ {0,3}#{1,6}(?:[ \t\r\n]|$)/.test(line);
    const item = /^[ \t]*(?:[-+*]|\d{1,9}[.)])([ \t])/.exec(line);
    inList = !!item && (item[1] === " " || run === 0 || inList);
    if (heading || inList || inTable) run = square = round = emphasis = 0;
    if (item || /^[ \t]*>/.test(line)) emphasis = 0;
    run += line.length;
    if (run > MAX_INLINE) return "shorten the paragraph";
    if (line.includes("-") && /[|:]/.test(line)) {
      let columns = 1;
      for (const char of line) if (char === "|") columns++;
      width = Math.max(width, columns);
      if (/^[ \t|:-]+(?:\r?\n|\r)?$/.test(line)) inTable = true;
    }
    cells += width;
    if (cells > MAX_TABLE_CELLS) return "reduce the number of table cells";

    for (const char of line) {
      if (char === "[") {
        brackets++;
        square++;
      }
      if (char === "(") round++;
      if (char === "]" && square) square--;
      if (char === ")" && round) round--;
      if (square > MAX_NESTING || round > MAX_NESTING)
        return "reduce inline link nesting";
      if (char === "*" || char === "_" || char === "~") {
        if (++emphasis > MAX_EMPHASIS_MARKERS)
          return "reduce emphasis markers in one paragraph";
      }
    }
    if (heading) run = square = round = emphasis = 0;
  }
  if (brackets * text.length > MAX_REFERENCE_WORK && text.includes("]:")) {
    const lexer = new Lexer({ ...options });
    try {
      lexer.blockTokens(text.replace(/\r\n?/g, "\n"));
    } catch (error) {
      if (!tooDeep(error)) throw error;
      return "reduce quote or list nesting";
    }
    const links = Object.values(lexer.tokens.links);
    let work = links.length;
    for (const { href, title } of links)
      work = Math.max(work, href.length + (title?.length ?? 0));
    if (brackets * work > MAX_REFERENCE_WORK)
      return "shorten or reduce reference links";
  }
  return null;
}

class TooDeep extends Error {}
let depth = 0;

// Quotes and lists nest by recursion: count it while lexing, which is synchronous.
// Each level also tries both tokenizers on its content, one level further down.
function nested<T>(tokenize: () => T): T {
  try {
    if (++depth > MAX_NESTING + 1) throw new TooDeep();
    const token = tokenize();
    if (token && depth > MAX_NESTING) throw new TooDeep();
    return token;
  } finally {
    depth--;
  }
}

/** Throws `TooDeep` for quotes or lists nested past the budget. */
export const nestingLimit: MarkedExtension = {
  tokenizer: {
    blockquote(this: Tokenizer, src: string) {
      return nested(() => Tokenizer.prototype.blockquote.call(this, src));
    },
    list(this: Tokenizer, src: string) {
      return nested(() => Tokenizer.prototype.list.call(this, src));
    },
  },
};

export const tooDeep = (error: unknown) => error instanceof TooDeep;
