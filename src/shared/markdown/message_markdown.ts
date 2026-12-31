// Message prose escapes HTML tokens, never raw input, to preserve Markdown.
// Reply previews and local image checks read the same rendered Markdown.
import {
  markdownComplexity,
  nestingLimit,
  tooDeep,
} from "../markdown_budget.js";
import { Marked, type Links, type Token, type MarkedExtension } from "marked";
import { escapedHtml, mathExtension } from "./markdown_math.js";
import { strikethrough } from "./markdown_strikethrough.js";

const notebooks = new Marked({ gfm: true }, mathExtension, nestingLimit);
export const documentParser = (...extra: MarkedExtension[]) =>
  new Marked(
    { gfm: true },
    mathExtension,
    strikethrough,
    nestingLimit,
    ...extra,
  );
const documents = documentParser();
const messages = documentParser({
  breaks: true,
  renderer: { html: escapedHtml },
  extensions: [
    {
      name: "br",
      level: "inline",
      tokenizer(src) {
        const raw = /^<br(?: ?\/)?>/i.exec(src)?.[0];
        return raw ? { type: "br", raw } : undefined;
      },
    },
  ],
  tokenizer: {
    html(src) {
      // A break on its own line must not start a raw HTML block.
      return /^ {0,3}<br(?: ?\/)?>/i.test(src) ? undefined : false;
    },
    def(src) {
      // A note is prose in replies, not a reference link to its definition.
      return /^ {0,3}\[\^/.test(src) ? undefined : false;
    },
  },
});

// A disclosure and its surrounding reply share reference definitions. Keep
// definitions found while re-lexing an HTML slice local to that slice.
function lex(parser: Marked, text: string, links?: Links) {
  if (!links) return parser.lexer(text);
  const lexer = new parser.Lexer(parser.defaults);
  Object.assign(lexer.tokens.links, links);
  return lexer.lex(text);
}

function parseMarkdown(
  parser: Marked,
  text: string,
  block?: Token,
  links?: Links,
): string {
  if (!markdownComplexity(text, parser.defaults))
    try {
      return parser.parser(block ? [block] : lex(parser, text, links));
    } catch (error) {
      if (!tooDeep(error)) throw error;
    }
  return `<small class="markdown-notice">Too complex to format</small><code class="markdown-plain">${escapedHtml(text)}</code>`;
}

export const documentMarkdownComplexity = (text: string) =>
  markdownComplexity(text, documents.defaults);

export function lexDocumentMarkdown(
  text: string,
  parser = documents,
  links?: Links,
) {
  if (markdownComplexity(text, parser.defaults)) return null;
  try {
    return lex(parser, text, links);
  } catch (error) {
    if (!tooDeep(error)) throw error;
    return null;
  }
}

export const lexMessageMarkdown = (text: string, links?: Links) =>
  lexDocumentMarkdown(text, messages, links);
export const parseMessageMarkdown = (
  text: string,
  block?: Token,
  links?: Links,
) => parseMarkdown(messages, text, block, links);
export const lexNotebookMarkdown = (text: string) =>
  lexDocumentMarkdown(text, notebooks);
export const parseNotebookMarkdown = (text: string) =>
  parseMarkdown(notebooks, text);
export const parseDocumentMarkdown = (text: string, block?: Token) =>
  parseMarkdown(documents, text, block);
