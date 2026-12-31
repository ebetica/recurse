// The server checks a published Doc with the viewer's lexer and static DOM renderer.
import { parseHTML } from "linkedom";
import { parseDocumentMarkdown } from "../src/shared/markdown/index.js";
import { lexDoc } from "./document-lexer.js";
import { staticMarkdown } from "./markdown-model/index.js";

self.onmessage = ({
  data,
}: MessageEvent<{ bytes: Uint8Array; quote: string }>) => {
  const { document } = parseHTML("<html></html>");
  const root = document.createElement("div");
  const source = new TextDecoder().decode(data.bytes);
  for (const token of lexDoc(source) ?? []) {
    const block = staticMarkdown(token.raw, document, {
      lex: lexDoc,
      resolved: token,
    });
    if (block) root.append(block);
    else
      root.insertAdjacentHTML(
        "beforeend",
        parseDocumentMarkdown(token.raw, token).trimEnd(),
      );
  }
  for (const hidden of root.querySelectorAll(
    "script,style,iframe,svg,math,noscript,template",
  ))
    hidden.remove();
  // The static renderer adds a final newline that the Doc editor doesn't show.
  for (const code of root.querySelectorAll("pre > code"))
    code.textContent = code.textContent!.replace(/\n$/, "");
  const text = root.textContent!.replace(/\s+/g, " ");
  // Whitespace differences between views must not turn a second match into a unique one.
  const compact = text.replaceAll(" ", "");
  const quote = data.quote.replaceAll(" ", "");
  const first = compact.indexOf(quote);
  self.postMessage({
    found: text.includes(data.quote),
    candidates: first < 0 ? 0 : compact.indexOf(quote, first + 1) < 0 ? 1 : 2,
  });
};
