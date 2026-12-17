// Marked queues inline parsing until all blocks (including later definitions) are known.
import type { Lexer } from "marked";
import {
  documentParser,
  lexDocumentMarkdown,
} from "../src/shared/markdown/index.js";

const notes = new WeakMap<Lexer, Map<string, number>>();
const parser = documentParser({
  extensions: [
    {
      name: "note-definition",
      level: "block",
      tokenizer(src) {
        const hit =
          /^ {0,3}\[\^([^\]\s]+)\]:[ \t]+([^\n]+)((?:\n(?: {4}|\t)[^\n]+)*)\n*/.exec(
            src,
          );
        if (!hit) return;
        const label = hit[1]!;
        let ids = notes.get(this.lexer);
        if (!ids) notes.set(this.lexer, (ids = new Map()));
        if (ids.has(label)) return;
        const note = ids.size + 1;
        ids.set(label, note);
        const text = hit[2] + hit[3]!.replace(/\n(?: {4}|\t)/g, "\n");
        return {
          type: "paragraph",
          raw: hit[0],
          note,
          text,
          tokens: this.lexer.inline(text),
        };
      },
    },
    {
      name: "note-reference",
      level: "inline",
      tokenizer(src) {
        const hit = /^\[\^([^\]\s]+)\]/.exec(src);
        const note = hit && notes.get(this.lexer)?.get(hit[1]!);
        if (!note) return;
        const text = String(note);
        return {
          type: "link",
          raw: hit[0],
          note,
          href: `#fn-${note}`,
          text,
          tokens: [{ type: "text", raw: text, text }],
        };
      },
    },
  ],
});

export function lexDoc(text: string) {
  return lexDocumentMarkdown(text, parser);
}
