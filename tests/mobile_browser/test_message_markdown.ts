import {
  closeImageTab,
  filesSurface,
  openListedFile,
  showFilesList,
} from "./files_support";
import { expect } from "bun:test";
import { assertSchemeLinks } from "./document_links";
import { SCHEME_LINKS } from "./fixtures/reference_links";
import { expect as browserExpect, type Locator } from "playwright/test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  openPage,
  screenshot,
  postFixture,
  rootAgentId,
  runBrowserTests,
  type BrowserTest,
} from "./harness";
import { mockConversation, turn } from "./conversation_mock";
import { gotoRoot, waitForLayout, MERMAID_DIAGRAM } from "./app_page";
import { expectHitCorners } from "./page_checks";
import { dispatchArtifactSelection } from "./artifact_support";

type TraversalObserver = Window & { diagramTraversals?: boolean[] };

async function expectReadableTables(content: Locator) {
  const tables = content.locator(".table-scroll");
  await browserExpect(tables).toHaveCount(2);
  await browserExpect(
    tables.first().getByText("The report is ready for a second reader."),
  ).toBeVisible();
  await tables
    .last()
    .getByText(
      "Tell the requester where to find the report and related files.",
      { exact: true },
    )
    .waitFor();
  const [narrow, wide] = await tables.evaluateAll((wrappers) =>
    wrappers.map((wrapper) => {
      const lines = (element: Element) => {
        const range = document.createRange();
        range.selectNodeContents(element);
        return range.getClientRects().length;
      };
      const rows = wrapper.querySelector("table")!.rows;
      return {
        overflow: wrapper.scrollWidth - wrapper.clientWidth,
        headers: Array.from(rows[0]!.cells, lines),
        cells: Array.from(rows[1]!.cells, (cell) => ({
          lines: lines(cell),
          width: Math.round(cell.getBoundingClientRect().width),
          minimum: Math.round(12 * parseFloat(getComputedStyle(cell).fontSize)),
        })),
        codeLines: rows[2] ? lines(rows[2].querySelector("code")!) : null,
      };
    }),
  );
  expect(narrow!.overflow).toBeLessThanOrEqual(0);
  expect(narrow!.cells[0]!.lines).toBe(1);
  expect(narrow!.cells[1]!.lines).toBe(1);
  expect(narrow!.cells[2]!.lines).toBeGreaterThan(1);
  expect(narrow!.codeLines).toBeGreaterThan(1);
  expect(wide!.overflow).toBeGreaterThan(0);
  expect(wide!.headers[0]).toBeGreaterThan(1);
  expect(wide!.cells).toHaveLength(8);
  for (const cell of wide!.cells) {
    expect(cell.width).toBeGreaterThanOrEqual(cell.minimum);
    expect(cell.lines).toBeGreaterThan(1);
  }
  return tables;
}

async function expectTableScrolls(wrapper: Locator) {
  await wrapper.hover();
  const start = await wrapper.evaluate((element) => element.scrollLeft);
  await wrapper.page().mouse.wheel(120, 0);
  await browserExpect
    .poll(() => wrapper.evaluate((element) => element.scrollLeft))
    .toBeGreaterThan(start);
}

export const tests: BrowserTest[] = [
  // Feature: #4345 Render math in diagram labels.
  async function test_diagram_math(browser, base) {
    const markdown = [
      "```mermaid",
      "flowchart LR",
      'A["Area $$x^2 + y^2$$<br/>Ratio $$\\frac{a}{b}$$"] -->|"$$\\sqrt{x}$$"| B',
      "```",
      "",
      "```mermaid",
      "sequenceDiagram",
      "Alice->>Bob: Solve $$x^2 + y^2$$",
      "```",
    ].join("\n");
    const { agent } = await postFixture(base, "seed-markdown-reply", {
      markdown,
    });
    const { page, context, errors } = await openPage(browser, {
      viewport: { width: 412, height: 900 },
      touch: true,
    });
    try {
      await page.goto(`${base}#agent=${agent}`);
      await page.locator("#input:enabled").fill("Draw the equations.");
      await page.locator("#send").click();
      const diagrams = page.locator(".msg.assistant .mermaid-host");
      await browserExpect(diagrams.first().locator(".katex")).toHaveCount(3);
      await browserExpect(diagrams.nth(1).locator(".katex")).toBeVisible();
      const checkNode = async (root: Locator) => {
        const node = root.locator('.pele-node[data-id="A"]');
        await browserExpect(node.locator(".katex")).toHaveCount(2);
        expect(
          await node.evaluate((element) => {
            const box = element.querySelector("rect")!.getBoundingClientRect();
            return [...element.querySelectorAll(".katex")].every((math) => {
              const label = math.getBoundingClientRect();
              return (
                label.left >= box.left &&
                label.right <= box.right &&
                label.top >= box.top &&
                label.bottom <= box.bottom
              );
            });
          }),
        ).toBe(true);
      };
      await checkNode(diagrams.first());
      await diagrams
        .first()
        .getByRole("button", { name: "Open diagram" })
        .tap();
      const viewer = page.getByRole("dialog", { name: "Diagram viewer" });
      await viewer.getByRole("button", { name: "Zoom in" }).tap();
      await checkNode(viewer);
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  },
  // Regression: #4497 Streaming replaced the start of a long paragraph and broke it into separate blocks.
  async function test_streaming_keeps_the_start_of_a_paragraph(browser, base) {
    const paragraph =
      "First result. " +
      "The command ran in the work directory. ".repeat(24) +
      "Last result.";
    const code =
      "const first = 42;\nconst second = first + 1;\nconst last = 43;\n";
    const markdown = [
      paragraph,
      "- parent\n  - child\n- sibling",
      "|Key|Value|\n|---|---|\n|a|42|",
      "- first\n\n- second",
      "```ts\n" + code + "```",
      "Answer: $6 \\times 7 = 42$.",
    ].join("\n\n");
    const { agent } = await postFixture(base, "seed-markdown-reply", {
      markdown,
      pauseAfter: markdown.indexOf("const last"),
      tokensPerSecond: 100,
      stream: true,
    });
    const { page, context } = await openPage(browser, {
      permissions: ["clipboard-read", "clipboard-write"],
    });
    try {
      await page.goto(`${base}#agent=${agent}`);
      await page.locator("#input:enabled").fill("Show the results.");
      await page.locator("#send").click();
      const reply = page.locator(".msg.assistant .reveal-chunk p");
      const start = reply.filter({ hasText: "First result. The command" });
      await start.waitFor();
      const first = await start.evaluateHandle((node) => node.firstChild!);
      await browserExpect(start).toHaveText(paragraph);
      expect(await first.evaluate((node) => node.isConnected)).toBe(true);
      const content = page.locator(".msg.assistant .content");
      await content.locator("pre").scrollIntoViewIfNeeded();
      const numbers = content.locator("pre .hljs-number");
      const token = await numbers
        .filter({ hasText: "42" })
        .evaluateHandle((node) => node);
      await postFixture(base, "release", { agent, gate: "partial" });
      await content.locator(".reveal-chunk .katex").waitFor();
      await numbers.filter({ hasText: "43" }).waitFor();
      expect(await token.evaluate((node) => node.isConnected)).toBe(true);
      await content.getByRole("button", { name: "Copy code" }).click();
      await content.getByRole("button", { name: "Code copied" }).waitFor();
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
        code,
      );
      await postFixture(base, "release", { agent });
      const snapshot = async () => {
        await content
          .locator(".reveal-chunk")
          .first()
          .waitFor({ state: "detached" });
        await content.locator(".katex").waitFor();
        await content.locator("pre").scrollIntoViewIfNeeded();
        await numbers.filter({ hasText: "43" }).waitFor();
        return content.evaluate((el) =>
          Array.from(el.children, (node) => node.outerHTML),
        );
      };
      const settled = await snapshot();
      await page.reload();
      expect(await snapshot()).toEqual(settled);
    } finally {
      await context.close();
    }
  },
  // Regression: #4285 Literal disclosure tags in code and prose hid the rest of a streaming reply.
  async function test_streamed_details_example(browser, base) {
    for (const width of [1280, 412]) {
      const { agent } = await postFixture(base, "seed-markdown-reply", {
        markdown: [
          "```html\n\n<details><summary>Example</summary>\n```",
          "After the example.",
          "<details> is an HTML element.",
          "After the explanation.",
        ].join("\n\n"),
        stream: true,
      });
      const { page, context } = await openPage(browser, {
        viewport: { width, height: 900 },
        touch: width === 412,
      });
      try {
        await page.goto(`${base}#agent=${agent}`);
        await page.locator("#input:enabled").fill("Explain this tag.");
        await page.locator("#send").click();
        const live = page.locator(".msg.assistant .reveal-chunk");
        await browserExpect(live.getByText("After the example.")).toBeVisible();
        await browserExpect(
          live.getByText("After the explanation."),
        ).toBeVisible();
        await screenshot(page, `stream-details-${width}`);
      } finally {
        await postFixture(base, "release", { agent });
        await context.close();
      }
    }
  },
  // Regression: #4462 A section the reader closed reopened when the reply finished; #4294 (public issue ebetica/recurse#3) Dollar math appeared as text. Feature: #4285 Render an agent reply with Doc markup and copy its formatting.
  async function test_doc_reply(browser, base) {
    const shell =
      "$HOME/$USER/bin, cd $REPO/$NAME, $PATH:$HOME, ${HOME}/${USER}, echo $A$B, $HOME/$(pwd)";
    const literal = "$5 and $10, costs $5. $HOME, echo $PATH and $USER";
    const markdown = [
      "# Survey",
      "Triangle $a^2+b^2=c^2$. [^1] Also $$ v=t $$, where t is time.",
      "$$\\int_0^1 x\\,dx$$",
      literal,
      "`$$example$$` and `$code$`. Escaped \\$z\\$.",
      "---",
      shell,
      '<details open><summary>Survey<BR/>Results</summary>\n\nSee<br />[data](https://example.org/ "Details").\n\n</details>\nAfter **results**',
      "North<br>South\nEast <b>literal</b> <script>sample</script>",
      "~~Old~~ \\(x+y\\)",
      "- [x] Reviewed<br/>today",
      "```ts test\nlet x = 1\n$$code$$\n```",
      "|Key|Value|\n|---|---|\n|a|b<Br />c|\n|Site|The northern cove is accessible only at low tide. Walk past the dunes to find the entrance to the beach.|\n|c|",
      "[Report](/report) · [Call](tel:+15551234567) · ![Shore](https://example.org/shore.png)",
      "[^1]: Source",
      "<i>literal</i>",
      "Finish",
    ].join("\n\n");
    for (const width of [1280, 412]) {
      const { agent, id } = await postFixture(base, "seed-markdown-reply", {
        markdown,
        earlier:
          "<details open><summary>Survey<br>Results</summary>\n\nLast survey\n\n</details>",
        stream: true,
      });
      const { page, context, errors } = await openPage(browser, {
        viewport: { width, height: 900 },
        touch: width === 412,
        permissions: ["clipboard-read", "clipboard-write"],
      });
      await page.goto(`${base}#agent=${agent}`);
      await page.locator("#input:enabled").fill("Show the results.");
      await page.locator("#send").click();
      const earlier = page.getByText("Last survey", { exact: true });
      const reply = page.locator(".msg.assistant").last();
      const content = reply.locator(".content");
      const summary = content.locator(".doc-toggle-summary");
      const link = content.locator(".doc-toggle-body a");
      const streamed = content.locator(".reveal-chunk");
      await browserExpect(streamed.locator("hr")).toBeVisible();
      await browserExpect(content).not.toContainText("$a^2+b^2=c^2$");
      await browserExpect(content.locator(".katex")).toHaveCount(4);
      await browserExpect(content.locator(".katex-display .katex")).toHaveCount(
        2,
      );
      await browserExpect(content).toContainText(literal);
      await browserExpect(content).toContainText(
        "$$example$$ and $code$. Escaped $z$.",
      );
      expect(await content.locator("p code").first().textContent()).toBe(
        "$$example$$",
      );
      await browserExpect(content.locator("pre code")).toContainText(
        "$$code$$",
      );
      await browserExpect(
        content.getByText(shell, { exact: true }),
      ).toBeVisible();
      await browserExpect(streamed.filter({ hasText: "Finish" })).toBeVisible();
      expect(await summary.innerText()).toBe("Survey\nResults");
      expect(await streamed.locator("tbody td").nth(1).innerText()).toBe(
        "b\nc",
      );
      const visible = await content.innerText();
      expect(visible).toContain(
        "North\nSouth\nEast <b>literal</b> <script>sample</script>",
      );
      const toggle = () => (width === 412 ? summary.tap() : summary.click());
      await toggle();
      await browserExpect(link).toBeHidden();
      await postFixture(base, "release", { agent });
      await browserExpect(reply).toHaveAttribute("data-row-id", /^row:\d+$/);
      await browserExpect(streamed).toHaveCount(0);
      await browserExpect(link).toBeHidden();
      await browserExpect(earlier).toBeVisible();
      await toggle();
      await browserExpect(link).toBeVisible();
      await browserExpect(content).toHaveText(visible, { useInnerText: true });
      await browserExpect(content.locator("hr")).toBeVisible();
      await browserExpect(content.locator("b, script")).toHaveCount(0);
      await browserExpect(
        content.locator(".doc-toggle-body br, li br"),
      ).toHaveCount(2);
      const cells = content.locator("tbody tr").last().locator("td");
      await browserExpect(cells).toHaveText(["c", ""]);
      await browserExpect(cells.last()).toBeVisible();
      await browserExpect(
        content.locator('a[data-file-path="/report"]'),
      ).toHaveText("Report");
      await browserExpect(
        content.locator('a[href="tel:+15551234567"]'),
      ).toHaveText("Call");
      await browserExpect(
        content.getByRole("button", { name: "Show image from example.org" }),
      ).toBeVisible();
      await browserExpect(content.getByText("<i>literal</i>")).toBeVisible();
      await browserExpect(content.locator("strong")).toHaveText("results");
      await browserExpect(link).toHaveAttribute("href", "https://example.org/");
      await browserExpect(link).toHaveAttribute("title", "Details");
      await browserExpect(content.locator(".doc-task")).toBeChecked();
      await browserExpect(content.locator(".katex")).toHaveCount(4);
      await browserExpect(content.locator(".code-head .code-lang")).toHaveText(
        "TypeScript",
      );
      await content.evaluate((el) => getSelection()!.selectAllChildren(el));
      await page.keyboard.press("Control+c");
      const html = await page.evaluate(async () => {
        const [item] = await navigator.clipboard.read();
        return (await item!.getType("text/html")).text();
      });
      for (const part of [
        "<h1>Survey</h1>",
        "∫",
        '<a href="https://example.org/">data</a>',
        "<del>Old</del>",
        "[x]",
        "<pre><code>let x = 1",
        "North<br>South<br>East",
        "<td>b<br>c</td>",
        "Finish",
      ])
        expect(html).toContain(part);
      const text = await page.evaluate(() => navigator.clipboard.readText());
      expect(text).toContain("North\nSouth\nEast");
      expect(text).toContain("b\nc");
      expect(html).not.toMatch(
        /<button|\s(?:style|class|background|data-[\w-]+)=/i,
      );
      await page.evaluate(() => getSelection()!.removeAllRanges());
      await content.locator("h1").scrollIntoViewIfNeeded();
      await screenshot(page, `chat-doc-${width}`);
      if (width === 412) {
        await page.goto(`${base}#agent=${agent}&artifact=${id}&view=artifact`);
        const table = page.locator(".report-doc .table-scroll");
        await browserExpect(table.getByText(/The northern cove/)).toBeVisible();
        expect(
          await table.evaluate((el) => el.scrollWidth - el.clientWidth),
        ).toBe(0);
      }
      const refs = await postFixture(base, "seed-markdown-reply", {
        markdown: [
          "<details open><summary>S</summary>\n\nSee [x][r]\n\n</details>",
          "<details><summary><b>S</b></summary>\n\nSee [y][r]\n\n</details>",
          "[r]: https://r.test",
          [
            "Site|January|February|March|April|May|June|July|August|September|October|November|December",
            "---|".repeat(13),
            ...Array.from(
              { length: 36 },
              (_, i) => `Station ${i + 1}|` + "Within normal range|".repeat(12),
            ),
          ].join("\n"),
        ].join("\n\n"),
      });
      await page.goto("about:blank");
      await page.goto(`${base}#agent=${refs.agent}`);
      await page
        .locator("#input:enabled")
        .fill("Show the links and monthly readings.");
      await page.locator("#send").click();
      await browserExpect(summary).toHaveText("S");
      await browserExpect(
        content.locator('a[href="https://r.test"]'),
      ).toHaveText(["x", "y"]);
      const expand = content.getByRole("button", { name: "Expand table" });
      await expectHitCorners(
        expand,
        width === 412 ? { verticalInset: -8 } : {},
      );
      await screenshot(page, `chat-table-${width}`);
      if (width === 412) await expand.tap();
      else await expand.click();
      const viewer = page.getByRole("dialog", { name: "Table viewer" });
      await browserExpect(
        viewer.getByText("Station 1", { exact: true }),
      ).toBeVisible();
      await screenshot(page, `expanded-table-${width}`);
      const scroller = viewer.locator(".table-scroll");
      await expectTableScrolls(scroller);
      await page.mouse.wheel(0, 200);
      await browserExpect
        .poll(() => scroller.evaluate((el) => el.scrollTop))
        .toBeGreaterThan(0);
      if (width === 412) await page.goBack();
      else await page.keyboard.press("Escape");
      await browserExpect(expand).toBeFocused();
      expect(errors).toEqual([]);
      await context.close();
    }
  },
  // Feature: #4220 Copy Markdown formatting without copying theme colours.
  async function test_copy_rendered_markdown(browser, base) {
    const markdown =
      "# Survey\n\nA **bold** [`link`](https://example.com/)\n\n- *First*\n- [x] Second\n\n```js\nlet x = 1\n```\n\n|Key|Value|\n|---|---|\n|a|b|\n\nFinish";
    const { agent, id } = await postFixture(base, "seed-markdown-reply", {
      markdown,
    });
    const { page, context, errors } = await openPage(browser, {
      viewport: { width: 1280, height: 844 },
      permissions: ["clipboard-read", "clipboard-write"],
    });
    async function checkCopy(content: Locator) {
      const end = content.locator("p").filter({ hasText: "Finish" });
      await end.waitFor();
      await page.evaluate(() => navigator.clipboard.writeText(""));
      await content.locator("h1").dragTo(end, {
        sourcePosition: { x: 1, y: 12 },
        targetPosition: { x: 85, y: 10 },
      });
      await page.keyboard.press("Control+c");
      const [html, text] = await page.evaluate(async () => {
        const [item] = await navigator.clipboard.read();
        return Promise.all(
          ["text/html", "text/plain"].map(async (type) =>
            (await item!.getType(type)).text(),
          ),
        );
      });
      expect(html).not.toMatch(/\s(?:style|class|background|data-[\w-]+)=/i);
      for (const part of [
        "<h1>Survey</h1>",
        "<strong>bold</strong>",
        '<a href="https://example.com/"><code>link</code></a>',
        "<ul>",
        "[x]",
        "<em>First</em>",
        "<pre><code>let x = 1",
        "<table>",
        "<td>b</td>",
      ])
        expect(html).toContain(part);
      expect(text).toContain("A bold link");
      expect(text).toContain("Finish");
    }
    await postFixture(base, "publish-document-review", {
      agent: "copy-files",
      text: markdown,
    });
    const url = `${base}#agent=${agent}`;
    await page.goto(url);
    await page.locator("#input:enabled").fill("Show the report.");
    await page.locator("#send").click();
    await checkCopy(
      page.locator(".msg.assistant .content").filter({ hasText: "Finish" }),
    );
    await page.goto(`${url}&artifact=${id}&view=artifact`);
    await checkCopy(page.locator(".report-doc > .artifact-markdown"));
    await page.goto(`${url}&artifact=${id}`);
    await page.getByRole("button", { name: "Edit", exact: true }).click();
    await checkCopy(page.getByRole("textbox", { name: "Doc text" }));
    await page.goto(`${base}#agent=copy-files`);
    await page.locator('.rail-btn[data-pane="files"]').click();
    await openListedFile(page, "plan.md");
    await checkCopy(filesSurface(page).locator(".files-markdown"));
    expect(errors).toEqual([]);
    await context.close();
  },
  // Regression: #4135 bound expansion without refusing long tables and lists; Files changes froze comparing too-complex or long versions; quotes nested past the limit through HTML lines, and fenced minified HTML was refused.
  async function test_markdown_budget(browser, base) {
    const table = "| A | B |\n|---|---|\n" + "| 1 | 2 |\n".repeat(1000);
    const changelog = Array.from(
      { length: 1000 },
      (_, i) => `${i + 1}. Fixed bug`,
    ).join("\n");
    const tabbed = changelog.replaceAll(". ", ".\t");
    const bullets = "-\tFixed bug\n".repeat(1000);
    const normal =
      "Name | Value\n---|---\na | b\n\n- outer\n  - [inner][x]\n\n[x]: https://example.org/\n\n" +
      "- **Item**\n".repeat(65) +
      "\n" +
      "text `code` ".repeat(300) +
      "\\(x+y\\) and \\[z\\] ".repeat(65) +
      "\n\n" +
      "A short paragraph.\n\n".repeat(300) +
      "```html\n" +
      "<div><span>Minified</span></div>".repeat(40) +
      "\n```\n\n" +
      "Display math follows.\n\\[E = mc^2\\]";
    for (const [index, source] of [
      "<![CDATA[heading]]>" + ">".repeat(160) + "quote",
      `${">".repeat(60)}<?\n${`?>${">".repeat(59)}<?\n`.repeat(2)}?>quote`,
      "- ".repeat(65) + "item",
      "*".repeat(300) + "bold" + "*".repeat(300),
      "[".repeat(100) + "inner" + "](url)".repeat(100),
      `${"a|".repeat(500)}\n${"-|".repeat(500)}\n${"a\n".repeat(2000)}`,
      `[x]: / "${"'".repeat(3000)}"\n\n${"[x] ".repeat(1000)}`,
      "!".repeat(20000),
      "`code` ".repeat(3000),
      table,
      changelog,
      tabbed,
      bullets,
      normal,
    ].entries()) {
      const markdown = `${source}\n\n**End of report** <i>literal</i>`;
      const width = index === 0 ? 412 : 1280;
      const { page, context, errors } = await openPage(browser, {
        viewport: { width, height: 844 },
        touch: width === 412,
      });
      const { agent, id } = await postFixture(base, "seed-markdown-reply", {
        markdown,
      });
      await page.goto(`${base}#agent=${agent}`);
      await page.locator("#input:enabled").fill("Show the report.");
      await page.locator("#send").click();
      for (const selector of [
        ".msg.assistant .content",
        ".report-doc > .artifact-markdown",
      ]) {
        if (selector === ".report-doc > .artifact-markdown") {
          await page.goto(
            `${base}#agent=${agent}&artifact=${id}&view=artifact`,
          );
        }
        const content = page
          .locator(selector)
          .filter({ hasText: "End of report" })
          .last();
        await content.waitFor();
        if (source === table) {
          await browserExpect(content.locator("tbody tr")).toHaveCount(1000);
        } else if (source === changelog || source === tabbed) {
          await browserExpect(content.locator("ol li")).toHaveCount(1000);
        } else if (source === bullets) {
          await browserExpect(content.locator("ul li")).toHaveCount(1000);
        } else if (source === normal) {
          await content.getByRole("cell", { name: "a", exact: true }).waitFor();
          await content
            .locator("pre code", {
              hasText: "<div><span>Minified</span></div>",
            })
            .waitFor();
          await browserExpect(content.locator("li strong")).toHaveCount(65);
          await browserExpect(content.locator(".katex")).toHaveCount(131);
          await browserExpect(
            content.locator(".katex-display .katex"),
          ).toHaveCount(66);
          await content
            .locator("li li a[href='https://example.org/']")
            .waitFor();
        } else {
          await content
            .getByText("Too complex to format", { exact: true })
            .scrollIntoViewIfNeeded();
          expect(await content.textContent()).toContain(
            "**End of report** <i>literal</i>",
          );
          await screenshot(
            page,
            `markdown-${index}-${width}-${selector === ".report-doc > .artifact-markdown" ? "document" : "reply"}`,
          );
        }
      }
      expect(errors).toEqual([]);
      await context.close();
    }
    for (const [agent, text, notice] of [
      [
        "markdown-budget-changes",
        `${"a|".repeat(500)}\n${"-|".repeat(500)}\n${"a\n".repeat(2000)}`,
        "Too complex to format",
      ],
      [
        "markdown-budget-deep",
        `${">".repeat(65)} a|a|a|a\n\n\`\`\`html-embed\n<p>embedded</p>\n\`\`\`\n`,
        "Too complex to format",
      ],
      [
        "markdown-budget-diff",
        `${"a|".repeat(4000)}\n\n`.repeat(2),
        "Changes too large to highlight",
      ],
    ]) {
      await postFixture(base, "publish-document-review", { agent, text });
      const { page, context, errors } = await openPage(browser, {
        viewport: { width: 1280, height: 844 },
      });
      await page.goto(`${base}#agent=${agent}`);
      await page.locator('.rail-btn[data-pane="files"]').click();
      const pane = filesSurface(page);
      const doc = pane.locator(".files-markdown");
      await openListedFile(page, "plan.md");
      await doc
        .getByText(/a\|a\|a/)
        .first()
        .waitFor();
      await postFixture(base, "publish-document-review", {
        agent,
        text: text.replaceAll("a", "b"),
      });
      await showFilesList(page);
      await pane
        .locator('.files-card[aria-label="plan.md"]', { hasText: "2 versions" })
        .waitFor();
      await openListedFile(page, "plan.md");
      await pane.locator(".doc-changes").waitFor();
      await browserExpect
        .poll(() => doc.ariaSnapshot())
        .toContain(`- text: ${notice}`);
      await doc
        .getByText(/b\|b\|b/)
        .first()
        .waitFor();
      await browserExpect(doc.locator(".doc-diff-added")).toHaveCount(0);
      await browserExpect(doc.locator("iframe.report-embed")).toHaveCount(0);
      expect(errors).toEqual([]);
      await context.close();
    }
  },
  // Regression: #3568 wrap Markdown tables before scrolling; preserve #3550 diagram zoom and pan, #3737 ts syntax colours and #4171 Doc comments while zooming.
  async function test_mermaid_zoom_in_reply_and_document(browser, base) {
    const directory = process.env.RECURSE_BROWSER_SCREENSHOT_DIR;
    if (directory) await mkdir(directory, { recursive: true });
    const markdown = await Bun.file(
      join(import.meta.dir, "fixtures/wide_mermaid.md"),
    ).text();
    for (const width of [390, 1280]) {
      const phone = width === 390;
      const context = await browser.newContext({
        viewport: { width, height: 844 },
        isMobile: phone,
        hasTouch: phone,
        permissions: ["clipboard-read", "clipboard-write"],
      });
      const page = await context.newPage();
      if (phone)
        await page.addInitScript(() => {
          window.addEventListener("popstate", ({ state }) => {
            (window as TraversalObserver).diagramTraversals?.push(
              Boolean(state?.phoneViewer),
            );
          });
        });
      const shot = (name: string) =>
        directory &&
        page.screenshot({ path: `${directory}/${width}-${name}.png` });
      const themeUrl = `${base}api/settings/theme`;
      const originalTheme =
        phone && directory
          ? await (await page.request.get(themeUrl)).json()
          : null;
      if (originalTheme)
        await page.request.post(themeUrl, { data: { theme: "GitHub Light" } });
      const { agent } = await postFixture(base, "seed-mermaid-reply");
      if (phone) await page.goto(`${base}#agent=${agent}`);
      else {
        await gotoRoot(page, base);
        await page.locator(`.agent[data-id="${agent}"]`).click();
      }
      await page
        .locator("#input:enabled")
        .fill("Show how a request becomes a report.");
      await page.locator("#send").click();
      const content = page.locator(".msg.assistant .content");
      const reply = content.locator(".mermaid-host");
      await waitForLayout(page);
      const tables = await expectReadableTables(content);
      const typed = content.locator(".code-wrap pre code.language-ts");
      await typed.scrollIntoViewIfNeeded();
      await browserExpect(typed).toHaveAttribute(
        "data-source-syntax",
        "highlighted",
      );
      const colour = (locator: Locator) =>
        locator.evaluate((element) => getComputedStyle(element).color);
      expect(await colour(typed.locator(".hljs-keyword"))).not.toBe(
        await colour(typed),
      );
      const plain = content.locator(".code-wrap pre code").last();
      expect(await plain.textContent()).toBe("const plain = 1;\n");
      expect(await plain.locator(".source-token").count()).toBe(0);
      const typedWrap = content.locator(".code-wrap", {
        has: page.locator("code.language-ts"),
      });
      await typedWrap.getByRole("button", { name: "Copy code" }).click();
      await typedWrap.getByRole("button", { name: "Code copied" }).waitFor();
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
        "const answer = 42;\n",
      );
      if (directory) {
        await tables.first().scrollIntoViewIfNeeded();
        await shot("chat-tables");
      }
      await expectTableScrolls(tables.last());
      const svg = reply.locator(MERMAID_DIAGRAM);
      await svg.scrollIntoViewIfNeeded();
      expect(
        await svg.evaluate((element) => {
          const { right, top, height } = element.getBoundingClientRect();
          const hit = document.elementFromPoint(
            right - 18,
            top + Math.min(height / 2, 18),
          );
          return element.contains(hit);
        }),
      ).toBe(true);
      const copy = reply.getByRole("button", { name: "Copy code" });
      const open = reply.getByRole("button", { name: "Open diagram" });
      if (phone) {
        await expectHitCorners(copy);
        await expectHitCorners(open);
      }
      await shot("thread");
      await copy.click();
      await reply.getByRole("button", { name: "Code copied" }).waitFor();
      expect(
        await page.evaluate(() => navigator.clipboard.readText()),
      ).toContain("F[Validate request]");
      const priorHistoryLength = await page.evaluate(() => history.length);
      if (phone) await open.tap();
      else await open.press("Enter");
      const viewer = page.getByRole("dialog", { name: "Diagram viewer" });
      const canvas = viewer.getByRole("region", { name: "Diagram canvas" });
      const label = canvas.getByText("Validate request", { exact: true });
      const close = viewer.getByRole("button", { name: "Close diagram" });
      await label.waitFor();
      if (!phone)
        expect(await page.evaluate(() => history.length)).toBe(
          priorHistoryLength,
        );
      await browserExpect(close).toBeFocused();
      if (phone)
        for (const name of [
          "Zoom in",
          "Zoom out",
          "Fit diagram",
          "Close diagram",
        ])
          await expectHitCorners(viewer.getByRole("button", { name }));
      await shot("fit");
      const fit = (await label.boundingBox())!;
      const area = (await canvas.boundingBox())!;
      const x = area.x + area.width / 2;
      const y = area.y + area.height / 2;
      const touch = phone ? await context.newCDPSession(page) : undefined;
      const drag = async (start: number[], end: number[]) => {
        if (!touch) {
          await page.mouse.move(x, y);
          await page.mouse.down();
          await page.mouse.move(x + end[0]!, y, { steps: 3 });
          await page.mouse.up();
          return;
        }
        await touch.send("Input.dispatchTouchEvent", {
          type: "touchStart",
          touchPoints: start.map((dx, id) => ({ x: x + dx, y, id })),
        });
        await touch.send("Input.dispatchTouchEvent", {
          type: "touchMove",
          touchPoints: end.map((dx, id) => ({ x: x + dx, y, id })),
        });
        await touch.send("Input.dispatchTouchEvent", {
          type: "touchEnd",
          touchPoints: [],
        });
      };
      if (phone) await drag([-13, 13], [-100, 100]);
      else {
        await page.mouse.move(x, y);
        await page.mouse.wheel(0, -120);
      }
      await browserExpect
        .poll(async () => (await label.boundingBox())!.width)
        .toBeGreaterThan(fit.width * 2);
      await shot("zoomed");
      const zoomed = (await label.boundingBox())!;
      await drag([0], [-60]);
      await browserExpect
        .poll(async () => (await label.boundingBox())!.x)
        .toBeLessThan(zoomed.x);
      await page.keyboard.press("Escape");
      await viewer.waitFor({ state: "hidden" });
      await browserExpect(open).toBeFocused();
      await svg.waitFor();
      if (!phone) {
        await open.click();
        await viewer.waitFor();
        await page.goBack();
        await browserExpect(page).toHaveURL(`${base}#agent=${rootAgentId()}`);
        await viewer.waitFor({ state: "hidden" });
      }

      const owner = `${agent}-artifact`;
      const { id } = await postFixture(base, "publish-review-artifact", {
        agent: owner,
        markdown,
      });
      await page.goto("about:blank");
      await page.goto(`${base}#agent=${owner}&artifact=${id}`);
      const artifact = page.locator('.pane-col[data-pane="report"]');
      await artifact.getByRole("button", { name: "Edit", exact: true }).click();
      const doc = artifact.getByRole("textbox", { name: "Doc text" });
      const documentOpen = doc.getByRole("button", { name: "Open diagram" });
      await documentOpen.waitFor();
      await waitForLayout(page);
      const documentTables = await expectReadableTables(doc);
      if (directory && phone) {
        await documentTables.first().scrollIntoViewIfNeeded();
        await shot("artifact-tables");
      }
      const prompts: string[] = [];
      page.on("dialog", async (dialog) => {
        prompts.push(dialog.message());
        await dialog.dismiss();
      });
      const note = "Check the labels before sharing.";
      const checkThread = async () => {
        await artifact.getByRole("button", { name: "Next comment" }).tap();
        await browserExpect(
          artifact.locator(".comment-thread .report-comment-body"),
        ).toHaveText(note);
      };
      if (phone) {
        await artifact.getByRole("button", { name: "Done", exact: true }).tap();
        await dispatchArtifactSelection(
          page,
          "touch",
          "Follow the request from intake through delivery.",
          artifact.locator(".report-doc"),
        );
        const comment = page.locator(".report-comment-popover:not([hidden])");
        await comment.locator("textarea").fill(note);
        await comment.locator(".report-comment-popover-submit").click();
        await checkThread();
        await artifact.getByRole("button", { name: "Edit", exact: true }).tap();
      }
      await expectTableScrolls(documentTables.last());
      await documentOpen.click();
      await label.waitFor();
      const documentFit = (await label.boundingBox())!;
      const zoomIn = viewer.getByRole("button", { name: "Zoom in" });
      await zoomIn.press("Enter");
      const once = (await label.boundingBox())!.width;
      expect(once).toBeGreaterThan(documentFit.width);
      await zoomIn.press("Enter");
      const twice = (await label.boundingBox())!.width;
      expect(twice).toBeGreaterThan(once);
      await viewer.getByRole("button", { name: "Zoom out" }).click();
      const reduced = (await label.boundingBox())!;
      expect(reduced.width).toBeLessThan(twice);
      expect(reduced.width).toBeGreaterThan(documentFit.width);
      await canvas.press("ArrowRight");
      expect((await label.boundingBox())!.x).toBeLessThan(reduced.x);
      await viewer.getByRole("button", { name: "Fit diagram" }).click();
      const reset = (await label.boundingBox())!;
      for (const key of ["x", "y", "width", "height"] as const)
        expect(Math.abs(reset[key] - documentFit[key])).toBeLessThanOrEqual(1);
      if (phone) await page.goBack();
      else await close.click();
      await viewer.waitFor({ state: "hidden" });
      await browserExpect(documentOpen).toBeFocused();
      expect(prompts).toEqual([]);
      if (phone) {
        const traversals = await page.evaluateHandle(
          () => ((window as TraversalObserver).diagramTraversals = []),
        );
        await page.goForward();
        await browserExpect
          .poll(() => traversals.jsonValue())
          .toEqual([true, false]);
        await browserExpect(viewer).toBeHidden();
        await browserExpect(doc).toBeVisible();
        expect(prompts).toEqual([]);
        await artifact.getByRole("button", { name: "Done", exact: true }).tap();
        await checkThread();
      }
      if (originalTheme)
        await page.request.post(themeUrl, {
          data: {
            theme: originalTheme.theme,
            appearance: originalTheme.appearance,
          },
        });
      await context.close();
    }
  },
  // Regression: #2622 approximation tildes in real replies stay literal.
  async function test_approximation_tildes(browser, base) {
    const page = await browser.newPage({
      viewport: { width: 390, height: 844 },
      reducedMotion: "reduce",
    });
    const attempted: string[] = [];
    const executions: string[] = [];
    page.on("request", (request) => {
      if (/example\.invalid|javascript:|data:image/.test(request.url()))
        attempted.push(request.url());
    });
    const png = Buffer.from(
      await page.evaluate<string>(`(() => {
      const canvas = document.createElement('canvas');
      canvas.width = 320; canvas.height = 160;
      const context = canvas.getContext('2d');
      context.fillStyle = '#167d8d'; context.fillRect(0, 0, 320, 160);
      context.fillStyle = '#fff'; context.font = '24px sans-serif';
      context.fillText('Local image', 86, 88);
      return canvas.toDataURL('image/png').split(',')[1];
    })()`),
      "base64",
    );
    const workdir = await mkdtemp(join(tmpdir(), "reply-images-"));
    const absolute = join(workdir, "absolute.png");
    await writeFile(absolute, new Uint8Array(png));
    await writeFile(join(workdir, "relative.png"), new Uint8Array(png));
    await page.route("https://example.invalid/**", (route) =>
      route.fulfill({ contentType: "image/png", body: png }),
    );
    page.on("dialog", async (dialog) => {
      executions.push(dialog.message());
      await dialog.dismiss();
    });
    const fixture = await page.request.post(
      `${base}__browser-test/seed-files-pane`,
    );
    const { image } = (await fixture.json()) as { image: string };
    const safeImage = `/api/conversations/files-demo/attachments/${image}`;
    const reply =
      "~5 runs, ..., ~10 seconds; took ~5 min (~10 s each); (~5) and (~10); ~5-~10; ~5 runs.~10 s. ~~old~~ ~old~ **~~a~~** " +
      "[script link](javascript:alert(1)) ![script image](javascript:alert(2)) " +
      `![Absolute path](${absolute}) ![Relative path](./relative.png) ` +
      "![blocked](https://example.invalid/image.png) " +
      "![data image](data:image/png;base64,AAAA) " +
      `![vetted](${safeImage} '&quot; onerror=alert(3)') ` +
      "![attribute text](https://example.invalid/attribute.png onerror=alert(4)) " +
      "<https://example.invalid/autolink> <img src=https://example.invalid/raw.png onerror=alert(5)> " +
      `${SCHEME_LINKS.replace(/\n/g, " ")} Final **word**`;
    await page.request.post(
      `${base}__browser-test/seed-model-selection-error`,
      {
        data: { agent: "tilde-reply", model: "fauxordinary/faux-1", workdir },
      },
    );
    await page.goto(`${base}#agent=tilde-reply`);
    const input = page.locator("#input:enabled");
    await input.fill(`Reply only ${reply}`);
    await input.press("Enter");
    const content = page.locator(".msg.assistant .content").last();
    await content
      .filter({ hasText: "s each" })
      .waitFor()
      .catch(async (error) => {
        console.log(await page.locator("body").innerText());
        throw error;
      });
    await page
      .locator('#send[aria-label="Send message"]')
      .waitFor({ state: "attached" });
    await content.locator("p .turn-tail").waitFor();
    if (process.env.RECURSE_BROWSER_SCREENSHOT_DIR) {
      await mkdir(process.env.RECURSE_BROWSER_SCREENSHOT_DIR, {
        recursive: true,
      });
      await page.screenshot({
        path: `${process.env.RECURSE_BROWSER_SCREENSHOT_DIR}/message-tildes-phone.png`,
      });
    }
    expect(await content.locator("del").allTextContents()).toEqual([
      "old",
      "old",
      "a",
    ]);
    expect(await content.innerText()).toContain("took ~5 min (~10 s each)");
    expect(await content.locator("strong del").innerText()).toBe("a");
    await content.locator("p .turn-tail").waitFor();
    await browserExpect(
      content.getByRole("button", {
        name: "Show image from example.invalid",
        exact: true,
      }),
    ).toBeVisible();
    await browserExpect(content.locator(".artifact-failed-image")).toHaveCount(
      2,
    );
    for (const alt of ["Absolute path", "Relative path"]) {
      const local = content.locator(`img[alt="${alt}"]`);
      await local.scrollIntoViewIfNeeded();
      await local.evaluate((image: any) => image.decode());
      expect(await local.getAttribute("src")).toContain("/path-image?");
    }
    const vetted = content.locator('img[alt="vetted"]');
    expect(await vetted.count()).toBe(1);
    expect(await vetted.getAttribute("src")).toBe(`${safeImage}/thumbnail`);
    expect(await vetted.getAttribute("title")).toBe('" onerror=alert(3)');
    expect(
      await content.locator("[onerror], [onload], [onclick]").count(),
    ).toBe(0);
    expect(await content.locator('a[href^="javascript:"]').count()).toBe(0);
    expect(await content.innerText()).toContain("script link");
    await assertSchemeLinks(content);
    expect(await content.innerText()).toContain(
      "![attribute text](https://example.invalid/attribute.png onerror=alert(4))",
    );
    expect(await content.innerText()).toContain(
      "<img src=https://example.invalid/raw.png onerror=alert(5)>",
    );
    expect(
      await content
        .locator('a[href="https://example.invalid/autolink"]')
        .innerText(),
    ).toBe("https://example.invalid/autolink");
    await vetted.scrollIntoViewIfNeeded();
    await vetted.evaluate((image: any) => image.decode());
    expect(attempted).toEqual([]);
    expect(executions).toEqual([]);

    const filename = content.locator(
      '.thread-image:has(img[alt="vetted"]) .image-filename',
    );
    await browserExpect(filename).toHaveText("browser-image.png");
    expect(
      await filename.evaluate(
        (caption: any) => caption.scrollWidth <= caption.clientWidth,
      ),
    ).toBeTrue();
    const markup = await content.innerHTML();
    await page.request.post(
      `${base}__browser-test/seed-model-selection-error`,
      {
        data: { agent: "markdown-other", model: "fauxordinary/faux-1" },
      },
    );
    await page.locator("#input").blur();
    await page.locator("#menu-btn").click();
    await page.locator('.agent[data-id="markdown-other"]').click();
    await page.waitForFunction("!document.querySelector('.msg.assistant')");
    await page.locator("#menu-btn").click();
    await page.locator('.agent[data-id="tilde-reply"]').click();
    await content.locator("p .turn-tail").waitFor();
    await browserExpect(filename).toHaveText("browser-image.png");
    expect(await content.innerHTML()).toBe(markup);
    for (const width of [1280, 412]) {
      await page.setViewportSize({ width, height: 844 });
      await content
        .locator('img[alt="Absolute path"]')
        .scrollIntoViewIfNeeded();
      if (process.env.RECURSE_BROWSER_SCREENSHOT_DIR)
        await page.screenshot({
          path: `${process.env.RECURSE_BROWSER_SCREENSHOT_DIR}/path-images-${width}.png`,
        });
      for (const alt of ["Absolute path", "Relative path"]) {
        await content.locator(`img[alt="${alt}"]`).click();
        const viewer = page.locator(".image-view");
        await viewer.locator("img").evaluate((image: any) => image.decode());
        await browserExpect(
          viewer.getByRole("button", { name: "Download", exact: true }),
        ).toBeVisible();
        expect(await viewer.locator("img").getAttribute("src")).not.toContain(
          "thumbnail=",
        );
        await closeImageTab(page);
      }
    }
    const permission = content.getByRole("button", {
      name: "Show image from example.invalid",
      exact: true,
    });
    for (const width of [1280, 412]) {
      await page.setViewportSize({ width, height: 844 });
      await permission.scrollIntoViewIfNeeded();
      if (process.env.RECURSE_BROWSER_SCREENSHOT_DIR)
        await page.screenshot({
          path: `${process.env.RECURSE_BROWSER_SCREENSHOT_DIR}/external-before-${width}.png`,
        });
    }
    expect(attempted).toEqual([]);
    await permission.click();
    const external = content.locator('img[alt="blocked"]');
    await external.evaluate((image: any) => image.decode());
    expect(attempted).toEqual(["https://example.invalid/image.png"]);
    for (const width of [1280, 412]) {
      await page.setViewportSize({ width, height: 844 });
      await external.scrollIntoViewIfNeeded();
      if (process.env.RECURSE_BROWSER_SCREENSHOT_DIR)
        await page.screenshot({
          path: `${process.env.RECURSE_BROWSER_SCREENSHOT_DIR}/external-after-${width}.png`,
        });
    }
    await page.close();
    await rm(workdir, { recursive: true, force: true });
  },
  // Regression: #2250 angle-bracket placeholders stay literal
  async function test_message_placeholders(browser, base) {
    const page = await browser.newPage({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
    });
    let reply =
      'subagent rm ends with "Revive the agent via subagent revive <id>."\n\n' +
      'A cleared copy comes back as "<title> (before clear)".\n\n' +
      "- Continue with <path> and <cid>.\n\nThe final paragraph is still here.\n\n```text\ncopy this\n```\n\n- Final **word**";
    await mockConversation(page, base, "main", () => ({
      id: "main",
      title: "Angle placeholders",
      parent: null,
      status: "idle",
      turns: [turn("placeholders", "Explain <id> and <title>.", reply)],
    }));
    await gotoRoot(page, base);
    const content = page.locator(".msg.assistant .content").last();
    await content.waitFor();
    if (process.env.RECURSE_BROWSER_SCREENSHOT_DIR) {
      await mkdir(process.env.RECURSE_BROWSER_SCREENSHOT_DIR, {
        recursive: true,
      });
      await page.screenshot({
        path: `${process.env.RECURSE_BROWSER_SCREENSHOT_DIR}/message-placeholders-phone.png`,
      });
    }
    expect(await content.innerText()).toContain(
      'subagent rm ends with "Revive the agent via subagent revive <id>."',
    );
    expect(await content.innerText()).toContain(
      'A cleared copy comes back as "<title> (before clear)".',
    );
    expect(await content.innerText()).toContain(
      "Continue with <path> and <cid>.",
    );
    expect(await content.innerText()).toContain(
      "The final paragraph is still here.",
    );
    expect(
      await content.locator(":is(title, id, path, cid):not(svg *)").count(),
    ).toBe(0);
    expect(await content.locator(".code-wrap pre").innerText()).toBe(
      "copy this\n",
    );
    expect(await content.locator(".code-wrap .copy-btn").count()).toBe(1);
    expect(await content.locator("li .turn-tail").innerText()).toBe("word");
    expect(await page.locator(".msg.user").innerText()).toContain(
      "Explain <id> and <title>.",
    );
    const row = await page.locator(".msg.assistant").last().elementHandle();
    const identity = await row!.getAttribute("data-row-id");
    const offset = await row!.getAttribute("data-message-offset");
    expect(identity).not.toBeNull();
    expect(offset).not.toBeNull();
    reply += "\n\nRevision **fresh**";
    await content.locator("strong", { hasText: "fresh" }).waitFor();
    expect(await row!.evaluate((node) => node.isConnected)).toBe(true);
    expect(await row!.getAttribute("data-row-id")).toBe(identity);
    expect(await row!.getAttribute("data-message-offset")).toBe(offset);
    expect(await content.innerText()).toContain("Revision fresh");
    await page.close();
  },
];

if (import.meta.main) await runBrowserTests([["message-markdown", tests]]);
