import { DOMParser, DOMSerializer } from "prosemirror-model";
import {
  lexMessageMarkdown,
  lexNotebookMarkdown,
  parseDocumentMarkdown,
} from "../../src/shared/markdown/index.js";
import { parseMarkdown, schema } from "../../web/markdown-editor/markdown.js";
import { lexDoc } from "../../web/document-lexer.js";
import { block, staticMarkdown } from "../../web/markdown-model/index.js";
import { renderNodes } from "../../web/markdown-model/dom.js";
import { finishStatic } from "../../web/markdown-model/static.js";
import { renderMarkdown } from "../../web/markdown-fragment.js";

const serializer = DOMSerializer.fromSchema(schema);
function html(fragment: DocumentFragment | HTMLElement) {
  const target = fragment.ownerDocument.createElement("div");
  target.append(fragment);
  return target.innerHTML;
}

export function compare() {
  const common = [
    "# Survey **bold *nested* and `inline`**\n\n> Coast  \n> ~~marsh~~ &amp; mud",
    "4. Area\n5. Count\n\n- [x] Salt\n- [ ] Sand\n  - Dune",
    "Field | Count\n:--- | ---:\nMarsh | 3\nCove\nBay | 2 | excess",
    '[absolute](/files/report?a=1&amp;b=2 "A & B") and [phone](tel:+15551234567)',
    "```ts\nconst limit = 2 < 3\n```",
    "[source][survey] and https://example.test. [blocked](javascript:blocked)\n\n[survey]: https://example.test/report",
    "Measure \\(x\\) and **\\(y\\)**.",
    "Measure $x$ and **$y$**.\n\n$$x+y$$",
  ].join("\n\n");
  const soft = common.replace("Coast  \n", "Coast\n");
  const source = common + "\n\nNote.[^site]\n\n[^site]: Offshore";
  function editorHtml(text: string) {
    const content = lexDoc(text)!
      .filter((t) => t.type !== "space")
      .map((token) => block(token, { doc: document }));
    const model = schema.nodeFromJSON({ type: "doc", content });
    model.check();
    const doc = document.createDocumentFragment();
    serializer.serializeFragment(model.content, {}, doc);
    return html(finishStatic(doc));
  }
  const raw = parseMarkdown(
    "<details open><summary><strong>Results</strong></summary>\n\nBody\n\n</details>\n\n<div>Raw & untrusted</div>",
  );
  const paste = document.createElement("div");
  paste.innerHTML = parseDocumentMarkdown("---\n\n<u>x</u>");
  const pasted = DOMParser.fromSchema(schema).parse(paste);
  const fragment = document.createDocumentFragment();
  renderNodes(fragment, [...raw.toJSON().content, ...pasted.toJSON().content]);
  const complex = "<>".repeat(5000);
  const inert = document.createElement("template").content.ownerDocument;
  const image =
    '![Salt &amp; sand](coast.png "North") ![A](javascript:blocked) ![B](vbscript:blocked)';
  const rawHtml = "<div>Raw & untrusted</div>\n\nInline <u>literal</u>";
  return {
    images: [lexDoc, lexMessageMarkdown, lexNotebookMarkdown].map((lex) =>
      html(staticMarkdown(image, inert, { lex })!),
    ),
    literal: html(staticMarkdown(rawHtml, inert, { lex: lexMessageMarkdown })!),
    formatted: html(
      renderMarkdown("line<br>H<sub>2</sub>O <kbd>Tab</kbd>", lexDoc).fragment,
    ),
    chat: [common.replace("Coast  \n> ", "Coast<br>"), soft, complex].map(
      (text) => html(renderMarkdown(text, lexMessageMarkdown).fragment),
    ),
    shared: editorHtml(common),
    plain: [
      html(staticMarkdown(source, document, { lex: lexDoc })!),
      html(fragment),
      html(staticMarkdown(complex, document, { lex: lexDoc })!),
      html(staticMarkdown(soft, document, { lex: lexDoc })!),
    ],
    editor: [
      editorHtml(source),
      html(serializer.serializeFragment(raw.content.append(pasted.content))),
      parseDocumentMarkdown(complex),
      editorHtml(soft),
    ],
  };
}
