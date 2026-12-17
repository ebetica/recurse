// Tokenize TeX before Markdown escaping and emit inert render placeholders.
import type { MarkedExtension, Tokens } from "marked";

export const MAX_TEX_LENGTH = 8_192;
const CLOSE_SCAN_LIMIT = MAX_TEX_LENGTH + 2;
export const MATH_PLACEHOLDER_ATTR = "data-math-placeholder";

type MathToken = Tokens.Generic & {
  type: "math-block" | "math-inline";
  text: string;
  displayMode: boolean;
  literal?: boolean;
};

export function escapedHtml(text: string): string {
  return text.replace(
    /[&<>"']/g,
    (char) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        char
      ]!,
  );
}

function mathPlaceholder(math: MathToken): string {
  return `<span ${MATH_PLACEHOLDER_ATTR}="${escapedHtml(
    JSON.stringify({
      tex: math.text,
      displayMode: math.displayMode,
      raw: math.raw,
    }),
  )}"></span>`;
}

function isEscaped(text: string, index: number): boolean {
  let slashes = 0;
  for (let i = index - 1; i >= 0 && text[i] === "\\"; i--) slashes++;
  return slashes % 2 === 1;
}

function closingDelimiter(
  source: string,
  start: number,
  close: string,
): number {
  const limit = Math.min(
    source.length - close.length,
    start + CLOSE_SCAN_LIMIT,
  );
  for (let i = start; i <= limit; i++) {
    if (source.startsWith(close, i) && !isEscaped(source, i)) return i;
  }
  return -1;
}

function literal(opener: string): MathToken {
  return {
    type: "math-inline",
    raw: opener,
    text: opener,
    displayMode: false,
    literal: true,
  };
}

function inlineMath(src: string): MathToken | undefined {
  const opener = src.startsWith("\\(")
    ? "\\("
    : src.startsWith("\\[")
      ? "\\["
      : undefined;
  if (!opener) return undefined;
  const close = opener === "\\(" ? "\\)" : "\\]";
  const end = closingDelimiter(src, opener.length, close);
  if (end < 0) return literal(opener);
  const raw = src.slice(0, end + close.length);
  const text = src.slice(opener.length, end);
  if (text.length > MAX_TEX_LENGTH) return literal(opener);
  return {
    type: "math-inline",
    raw,
    text,
    displayMode: opener === "\\[",
  };
}

function blockMath(src: string): MathToken | undefined {
  const opener = /^ {0,3}\\\[/.exec(src);
  if (!opener) return undefined;
  const start = opener[0].length;
  const end = closingDelimiter(src, start, "\\]");
  if (end < 0) return undefined;
  const text = src.slice(start, end);
  if (text.length > MAX_TEX_LENGTH) return undefined;
  let rawEnd = end + 2;
  while (rawEnd < src.length && src[rawEnd] === "\n") rawEnd++;
  return {
    type: "math-block",
    raw: src.slice(0, rawEnd),
    text,
    displayMode: true,
  };
}

function dollarDisplay(src: string, block: boolean): MathToken | undefined {
  const start = block ? /^ {0,3}\$\$/.exec(src)?.[0].length : 2;
  if (!start) return;
  const end = closingDelimiter(src, start, "$$");
  if (end <= start || end - start > MAX_TEX_LENGTH) return;
  const text = src.slice(start, end);
  if (text.includes("`") || !text.trim()) return;
  let rawEnd = end + 2;
  if (/\d/.test(src.charAt(rawEnd))) return;
  if (block) {
    const tail = /^[ \t]*(?=\n|$)/.exec(src.slice(rawEnd));
    if (!tail) return;
    rawEnd += tail[0].length;
  }
  return {
    type: block ? "math-block" : "math-inline",
    raw: src.slice(0, rawEnd),
    text,
    displayMode: true,
  };
}

function findBlockStart(src: string): number | undefined {
  const boundary = /\n[ \t]*\n|^ {0,3}\\\[/m.exec(
    src.slice(0, CLOSE_SCAN_LIMIT),
  );
  return boundary?.[0].endsWith("\\[") ? boundary.index : undefined;
}

const render = (token: Tokens.Generic): string => {
  const math = token as MathToken;
  return math.literal ? escapedHtml(math.text) : mathPlaceholder(math);
};

export const mathExtension: MarkedExtension = {
  extensions: [
    {
      name: "dollar-block",
      level: "block",
      start(src) {
        const line = /\n {0,3}\$\$/.exec(src.slice(0, MAX_TEX_LENGTH));
        return line ? line.index + 1 : undefined;
      },
      tokenizer(src) {
        return dollarDisplay(src, true);
      },
    },
    {
      name: "dollar-inline",
      level: "inline",
      start(src) {
        return src.indexOf("$");
      },
      tokenizer(src) {
        if (!src.startsWith("$")) return;
        if (src.startsWith("$$"))
          return dollarDisplay(src, false) ?? literal("$$");
        const hit = /^\$(?!\s)((?:\\.|[^\\$`\n])+?)(?<!\s)\$(?![\w{(])/.exec(
          src.slice(0, MAX_TEX_LENGTH + 3),
        );
        if (!hit || hit[1]!.length > MAX_TEX_LENGTH) return;
        return {
          type: "math-inline",
          raw: hit[0],
          text: hit[1],
          displayMode: false,
        };
      },
    },
    {
      name: "math-block",
      level: "block",
      start(src) {
        return findBlockStart(src);
      },
      tokenizer(src) {
        return blockMath(src);
      },
      renderer: render,
    },
    {
      name: "math-inline",
      level: "inline",
      tokenizer(src) {
        return inlineMath(src);
      },
      renderer: render,
    },
  ],
};
