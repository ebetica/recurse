import { expect } from "bun:test";
import { copyFile, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import {
  expect as browserExpect,
  type Route,
  type Page,
  type Locator,
} from "playwright/test";
import { expectEditorBytes, openExplorer } from "./explorer_support";
import { surveyNotes, surveyNote } from "./document_links";
import {
  openPage,
  postFixture,
  runBrowserTests,
  screenshot,
  type BrowserTest,
} from "./harness";
import { answerDialog, expectHitCorners } from "./page_checks";

async function formatBlock(pane: Locator, label: string) {
  const page = pane.page();
  await page.keyboard.press("Alt+F10");
  await pane
    .getByRole("combobox", {
      name: label.endsWith("list") ? "Lists" : "Block type",
    })
    .click();
  await page.keyboard.type(
    label.endsWith("list") ? label[0]!.toLowerCase() : label.toLowerCase(),
  );
  await page.keyboard.press("Enter");
}

async function editing(
  page: Page,
  base: string,
  data: string,
  width: number,
  doc: boolean,
  markdown: string,
) {
  const activate = (el: Locator) => (width === 412 ? el.tap() : el.click());
  let file: string;
  if (doc) {
    const { agent, id, repo } = await postFixture(base, "seed-doc-editor", {
      markdown,
    });
    file = join(repo, "index.md");
    await page.goto(`${base}#agent=${agent}&artifact=${id}`);
  } else {
    const workdir = await mkdtemp(join(data, "data", "selection-"));
    file = join(workdir, "survey.md");
    await writeFile(file, markdown);
    const { agent } = await postFixture(base, "seed-file-edit", {
      agent: basename(workdir),
      workdir,
    });
    await page.goto(`${base}#agent=${agent}`);
    await openExplorer(page, width);
    await activate(page.locator('.explorer-row[data-path="survey.md"]'));
  }
  const button = (name: string) =>
    page.getByRole("button", { name, exact: true });
  await activate(button("Edit"));
  const body = page.getByRole("textbox", {
    name: doc ? "Doc text" : "File text",
  });
  async function save() {
    await page.keyboard.press("Control+s");
    if (doc)
      await browserExpect(page.locator(".doc-mode [role=status]")).toHaveText(
        "Saved",
      );
    else await page.getByText("Saved.", { exact: true }).waitFor();
    return readFile(file, "utf8");
  }
  return { body, activate, button, save };
}
export const tests: BrowserTest[] = [
  // Regression: #4128 Linking emphasized letters inside a word inserted spaces around them.
  async function test_intraword_marks(browser, base) {
    const { agent, id, repo } = await postFixture(base, "seed-doc-editor", {
      markdown: "# Notes\n\nDraft\n",
    });
    const { context, page, errors } = await openPage(browser, {
      viewport: { width: 1280, height: 844 },
    });
    try {
      const url = `${base}#agent=${agent}&artifact=${id}`;
      const body = page.getByRole("textbox", { name: "Doc text" });
      const edit = page.getByRole("button", { name: "Edit", exact: true });
      await page.goto(url);
      await edit.click();
      await body.getByText("Draft").click({ clickCount: 3 });
      const words = "Check Check Check Check Check Check";
      await page.keyboard.type(words);
      const key = (key: string) => page.keyboard.press(key);
      for (const [i, mark] of ["b", "i", "e", "b", "i", "b"].entries()) {
        await key("Home");
        for (let j = 0; j < i * 6 + 1; j++) await key("ArrowRight");
        for (let j = 0; j < 3; j++) await key("Shift+ArrowRight");
        await key(`Control+${mark}`);
        if (i < 3) continue;
        if (i === 5) {
          await key("ArrowRight");
          await key("Shift+ArrowLeft");
          await key("Shift+ArrowLeft");
        }
        await key("Control+k");
        await browserExpect(
          page.getByRole("textbox", { name: "Link address" }),
        ).toBeFocused();
        await page.keyboard.type("https://example.org/");
        await key("Enter");
      }
      await key("Control+s");
      await browserExpect(page.locator(".doc-mode [role=status]")).toHaveText(
        "Saved",
      );
      expect(await readFile(join(repo, "index.md"), "utf8")).toBe(
        "# Notes\n\nC**hec**k C*hec*k C`hec`k C[**hec**](https://example.org/)k C[*hec*](https://example.org/)k C**h**[**ec**](https://example.org/)k\n",
      );
      await page.reload();
      const paragraph = page.locator(".report-doc p");
      await browserExpect(paragraph).toHaveText(words);
      await browserExpect(paragraph.locator("strong a,em a")).toHaveText([
        "hec",
        "hec",
        "ec",
      ]);
      await edit.click();
      await browserExpect(body.locator("p")).toHaveText(words);
      await browserExpect(body.locator("strong,em,code")).toHaveText(
        Array(6).fill("hec"),
      );
      await screenshot(page, "intraword");
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  },
  // Regression: #4207 Comment cleanup cleared the selection after formatting or saving.
  async function test_markdown_selection(browser, base, data) {
    const markdown = "# Agenda\n\nCheck counts today.\n";
    for (const doc of [true, false])
      for (const width of [1280, 412]) {
        const phone = width === 412;
        const { page, context, errors } = await openPage(browser, {
          touch: phone,
          viewport: { width, height: 844 },
        });
        try {
          const { body, activate, button, save } = await editing(
            page,
            base,
            data,
            width,
            doc,
            markdown,
          );
          await activate(body.getByText("Check counts today."));
          const key = (name: string) => page.keyboard.press(name);
          await key("Home");
          for (let i = 0; i < 5; i++) await key("Shift+ArrowRight");
          let replacement: string;
          if (doc) {
            await key("Control+b");
            expect(await save()).toBe(markdown.replace("Check", "**Check**"));
            await page.keyboard.type("Confirm");
            replacement = "**Confirm**";
          } else {
            await activate(button("Bold"));
            await browserExpect(body.locator("strong")).toHaveText("Check");
            if (phone) await activate(button("Italic"));
            await key("Control+k");
            await browserExpect(
              page.getByRole("textbox", { name: "Link address" }),
            ).toBeFocused();
            await page.keyboard.type("https://example.org/");
            await key("Enter");
            const mark = phone ? "***" : "**";
            replacement = mark + "[Check](https://example.org/)" + mark;
          }
          expect(await save()).toBe(markdown.replace("Check", replacement));
          await screenshot(page, `selection-${doc ? "doc" : "file"}-${width}`);
          expect(errors).toEqual([]);
        } finally {
          await context.close();
        }
      }
  },
  // Regression: #4207 Rotating the phone moved typing to the heading or took focus from the document.
  async function test_markdown_rotation(browser, base, data) {
    const markdown =
      "# Agenda\n\n" + "A page of notes.\n\n".repeat(26) + "Last paragraph.\n";
    for (const doc of [false, true]) {
      const { page, context, errors } = await openPage(browser, {
        touch: true,
        viewport: { width: 412, height: 844 },
      });
      try {
        const { body, save } = await editing(
          page,
          base,
          data,
          412,
          doc,
          markdown,
        );
        const last = body.locator("p").last();
        async function rotate() {
          await page.setViewportSize({ width: 844, height: 412 });
          await page.locator("#dock .ProseMirror").waitFor();
          await browserExpect(last).toBeInViewport();
          await page.setViewportSize({ width: 412, height: 844 });
          await page.locator("#panes.overlay .ProseMirror").waitFor();
          await browserExpect(body).toBeFocused();
          await browserExpect(last).toBeInViewport();
        }
        await last.tap();
        await page.keyboard.press("End");
        await page.keyboard.type(" Before");
        await rotate();
        await page.keyboard.type(" after");
        expect(await save()).toBe(markdown.trimEnd() + " Before after\n");
        await screenshot(page, doc ? "rotate-doc" : "rotate-file");
        const title = body.getByText("Agenda", { exact: true });
        await page.setViewportSize({ width: 844, height: 412 });
        await page.locator("#dock .ProseMirror").waitFor();
        await page.keyboard.type(".");
        const touch = await context.newCDPSession(page);
        async function swipe(from: number, to: number) {
          for (let i = 0; i <= 8; i++)
            await touch.send("Input.dispatchTouchEvent", {
              type: i ? "touchMove" : "touchStart",
              touchPoints: [{ x: 160, y: from + ((to - from) * i) / 8 }],
            });
          await touch.send("Input.dispatchTouchEvent", {
            type: "touchEnd",
            touchPoints: [],
          });
        }
        for (let i = 0; i < 5; i++) await swipe(140, 380);
        await browserExpect(title).toBeInViewport();
        await page.setViewportSize({ width: 412, height: 844 });
        await page.locator("#panes.overlay .ProseMirror").waitFor();
        await browserExpect(body).toBeFocused();
        await browserExpect(title).toBeInViewport();
        await title.tap();
        await browserExpect(title).toBeInViewport();
        await swipe(650, 190);
        await swipe(650, 190);
        await browserExpect(last).toBeInViewport();
        await rotate();
        expect(errors).toEqual([]);
      } finally {
        await context.close();
      }
    }
  },
  // Regression: #4227 A closing disclosure tag appeared as a focusable “Edit Markdown block” after the last paragraph.
  async function test_markdown_hidden_tags(browser, base) {
    const markdown =
      '# Waiting on you\n\n_Updated 2026-12-14 20:35 UTC._\n\n## Open questions\n\n<details open>\n<summary>20:35: <a href="https://example.org/survey">Shoreline survey</a> — publish the counts?</summary>\n\nThe review covered two sites.\n- **Lake**: checked\n- **Marsh**: pending\n\nReply: **publish** or **wait**.\n</details>\n\n## In progress\n\n<details>\n<summary>19:38: Field notes — photos added</summary>\n\nThe first report is ready.\n</details>\n\n<!-- reviewer note -->\n';
    for (const width of [1280, 412]) {
      const { agent, id } = await postFixture(base, "seed-doc-editor", {
        markdown,
      });
      const { context, page, errors } = await openPage(browser, {
        viewport: { width, height: 844 },
        touch: width === 412,
      });
      try {
        await page.goto(`${base}#agent=${agent}&artifact=${id}`);
        const placeholder = page.getByText("Edit Markdown block", {
          exact: true,
        });
        await browserExpect(
          page.locator('.doc-toggle-summary:has([aria-expanded="true"])'),
        ).toContainText("Shoreline survey");
        await browserExpect(placeholder).toHaveCount(0);
        await page.getByRole("button", { name: "Edit", exact: true }).click();
        const editor = page.getByRole("textbox", { name: "Doc text" });
        await editor.getByText("Reply:", { exact: false }).waitFor();
        await browserExpect(placeholder).toHaveCount(0);
        await browserExpect(editor.locator(".doc-toggle-summary")).toHaveCount(
          2,
        );
        await browserExpect(editor.locator(".doc-hidden-block")).toHaveCount(1);
        await screenshot(page, `toggle-questions-${width}`);
        const hidden = editor.getByRole("button", { name: "Hidden Markdown" });
        await expectHitCorners(hidden);
        if (width === 412) await hidden.tap();
        else await hidden.press("Enter");
        await browserExpect(
          editor.getByRole("textbox", { name: "Block Markdown" }),
        ).toHaveValue("<!-- reviewer note -->");
        expect(errors).toEqual([]);
      } finally {
        await context.close();
      }
    }
  },
  // Feature: #4227 Edit a disclosure summary and its body without replacing the section with raw HTML.
  async function test_markdown_toggles(browser, base, data) {
    for (const width of [1280, 412])
      for (const explorer of [false, true]) {
        const phone = width === 412;
        const compact = !phone && !explorer;
        const markdown = (
          "# Spring survey\n\n1. Record the date\n\n- Count nests\n\n<details>\n<summary>North shore</summary>" +
          (compact ? "" : "\n\n") +
          "Seven nests.\n\n- **Lake**: checked\n- **River**: pending\n\n</details>\n" +
          "<details open><summary>South shore</summary>\n\nNo nests.\n\n</details>\n\n<details><summary>New area</summary>\n\n</details>\n"
        ).replaceAll("\n", phone ? "\r\n" : "\n");
        const workdir = await mkdtemp(join(data, "data", "disclosures-"));
        const { agent, id, repo } = explorer
          ? await postFixture(base, "seed-file-edit", {
              agent: `toggle-${width}`,
              workdir,
            })
          : await postFixture(base, "seed-doc-editor", { markdown });
        const file = explorer
          ? join(workdir, "survey.md")
          : join(repo, "index.md");
        if (explorer) await writeFile(file, markdown);
        const { context, page, errors } = await openPage(browser, {
          viewport: { width, height: 844 },
          touch: phone,
        });
        try {
          await page.goto(
            `${base}#agent=${agent}${explorer ? "" : `&artifact=${id}`}`,
          );
          if (explorer) {
            await openExplorer(page, width);
            await page.locator('.explorer-row[data-path="survey.md"]').click();
          }
          const activate = (item: import("playwright").Locator) =>
            phone ? item.tap() : item.click();
          const button = (name: string) =>
            page.getByRole("button", { name, exact: true });
          await activate(button("Edit"));
          const editor = page.getByRole("textbox", {
            name: explorer ? "File text" : "Doc text",
          });
          const toggle = button("Expand North shore");
          await browserExpect(editor.getByText("Seven nests.")).toBeHidden();
          await browserExpect(editor.getByText("No nests.")).toBeVisible();
          await expectHitCorners(toggle, {
            horizontalInset: 1,
            verticalInset: 1,
          });
          await activate(toggle);
          await browserExpect(editor.locator("li strong").first()).toHaveText(
            "Lake",
          );
          await browserExpect(editor.locator("textarea")).toHaveCount(0);
          if (!explorer) {
            await screenshot(page, `toggle-list-${width}`);
            const session = await context.newCDPSession(page);
            const { documents, strings } = await session.send(
              "DOMSnapshot.captureSnapshot",
              { computedStyles: [] },
            );
            await session.detach();
            const { layout, nodes } = documents[0]!;
            const line = (text: string) =>
              layout.nodeIndex.findIndex(
                (id) => strings[nodes.nodeValue![id]!] === text,
              );
            const marker = (name: string, row: number) => {
              const index = layout.nodeIndex.findLastIndex(
                (id, i) =>
                  i < row &&
                  strings[nodes.nodeName![id]!] === name &&
                  layout.bounds[i]![2]! > 0,
              );
              const [x, , width] = layout.bounds[index]!;
              return x! + width! / 2;
            };
            const bullet = line("Count nests");
            const summary = line("North shore");
            expect(
              Math.abs(
                marker("::before", summary) - marker("::marker", bullet),
              ),
            ).toBeLessThanOrEqual(1);
            for (const row of [
              bullet,
              line("Record the date"),
              line("Seven nests."),
            ])
              expect(
                Math.abs(layout.bounds[summary]![0]! - layout.bounds[row]![0]!),
              ).toBeLessThanOrEqual(1);
          }
          await button("Collapse North shore").press("Enter");
          await browserExpect(editor.getByText("Seven nests.")).toBeHidden();
          await activate(button("Source"));
          await expectEditorBytes(page.locator(".cm-content"), markdown);
          await activate(button("Formatted"));
          if (explorer) await browserExpect(button("Save")).toBeDisabled();
          await activate(button("Expand New area"));
          await activate(editor.getByText("New area", { exact: true }));
          await page.keyboard.press("End");
          await page.keyboard.press("Enter");
          await page.keyboard.press("Backspace");
          await browserExpect(button("Collapse New area")).toBeVisible();
          const north = editor.getByText("North shore", { exact: true });
          if (phone) {
            const position = await north.evaluate((el) => ({
              x: parseFloat(getComputedStyle(el).paddingInlineStart) + 1,
              y: el.clientHeight / 2,
            }));
            await north.tap({ position });
            await page.keyboard.type("A");
            await browserExpect(button("Expand ANorth shore")).toBeVisible();
          } else await north.click();
          await page.keyboard.press("End");
          await page.keyboard.type(" ");
          await page.keyboard.press("Control+i");
          await page.keyboard.type("survey");
          await browserExpect(editor.locator("em")).toHaveText("survey");
          await page.keyboard.press("Enter");
          await page.keyboard.press("End");
          await page.keyboard.type(" In ");
          await page.keyboard.press("Control+b");
          await page.keyboard.type("May");
          await browserExpect(editor.locator("p strong").first()).toHaveText(
            "May",
          );
          await screenshot(
            page,
            `toggle-rich-${explorer ? "file" : "doc"}-${width}`,
          );
          const summary = phone ? "ANorth shore" : "North shore";
          const edited = markdown
            .replace("North shore", `${summary} <em>survey</em>`)
            .replace(
              "Seven nests.",
              (compact ? "\n\n" : "") + "Seven nests. In **May**",
            );
          await activate(button("Source"));
          await expectEditorBytes(page.locator(".cm-content"), edited);
          await activate(button(explorer ? "Save" : "Done"));
          await browserExpect.poll(() => readFile(file, "utf8")).toBe(edited);
          if (!explorer) {
            await activate(
              page.locator(".doc-toggle-summary", {
                hasText: `${summary} survey`,
              }),
            );
            await browserExpect(
              page.locator(".doc-toggle-body p strong").first(),
            ).toHaveText("May");
          }
          expect(errors).toEqual([]);
        } finally {
          await context.close();
        }
      }
  },
  // Feature: #4128 edit formatted Markdown in Explorer without changing how files are saved.
  async function test_markdown_editor(browser, base, data) {
    const survey =
      "# Spring survey\na@b.co https://a.co North shore\n\nSeven nests were active.\n\n| Station | Date | Record |\n| :--- | :---: | ---: |\n| Lake | Monday morning before the spring rainfall survey | 7 |\n| South marsh observation point | Friday | Fourteen active nests and one empty nest |\n\n" +
      "## Field notes\n\n> Approach from the trail to avoid disturbing the birds.\n\n[site]:\nLagoon\n\nLagoon\n\n" +
      "- Bring binoculars.\n- Record each sighting.\n\n### Recording\n\n1. Mark the station.\n2. Add the count.\n\n" +
      "#### Station codes\n\nUse `L` for the lake.\n\n##### Example\n\n```text title=counts.csv\nL,7\n```\n\n###### Archive ###\n\n[Copy notes](https://example.org/) to the shared log.\n\n" +
      "1. Prepare files\n   - [x] Check counts\n   - [ ] Attach [Methods](methods.md)\n2. Submit report\n\n" +
      "~~~~csv title=stations.csv\nL,Lake\n~~~~\n\n<!-- Observer copy -->\n\n" +
      "Keep <kbd>Shift</kbd> held.  \nSelect the last row.\\\nRelease the key.\n\n" +
      surveyNotes +
      surveyNote;
    for (const [colorScheme, theme] of [
      ["light", "GitHub Light"],
      ["dark", "Material Dark"],
    ] as const)
      for (const width of [1280, 412]) {
        const phone = width === 412;
        const markdown = phone ? survey.replaceAll("\n", "\r\n") : survey;
        const workdir = await mkdtemp(join(data, "data", "markdown-"));
        const file = join(workdir, "survey.md");
        await writeFile(file, markdown);
        const { agent } = await postFixture(base, "seed-file-edit", {
          agent: `markdown-${colorScheme}-${width}`,
          workdir,
        });
        const { context, page, errors } = await openPage(browser, {
          viewport: { width, height: 844 },
          touch: phone,
        });
        try {
          const pane = page.locator(
            phone ? '.pane-col[data-pane="explorer"]' : ".pane-col.file-tab",
          );
          const body = pane.getByRole("textbox", { name: "File text" });
          const tools = pane.getByRole("toolbar", {
            name: "Markdown formatting",
          });
          const source = pane.getByRole("button", {
            name: /^(Source|Formatted)$/,
          });
          const raw = pane.locator(".cm-content");
          const chosen = await page.request.post(`${base}api/settings/theme`, {
            data: { theme },
          });
          expect(chosen.ok()).toBeTrue();
          await page.goto(`${base}#agent=${agent}`);
          await openExplorer(page, width);
          await page.locator('.explorer-row[data-path="survey.md"]').click();
          const stage = !phone && colorScheme === "dark";
          if (stage) {
            await pane
              .getByText("Seven nests were active.", { exact: true })
              .click({ clickCount: 3 });
            await page
              .locator("#report-selection-comment")
              .fill("Check this shore");
            await page.locator(".report-comment-popover-submit").click();
          }
          await page.getByRole("button", { name: "Edit", exact: true }).click();
          await body.waitFor();
          if (stage) {
            await browserExpect(body.locator("mark.report-cmark")).toHaveText(
              "Seven nests were active.",
            );
            await pane.locator(".report-sendbar-clear").click();
          }
          expect(
            await body.evaluate((el) => {
              const sample = el.ownerDocument.createElement("span");
              sample.style.color = "var(--text)";
              el.ownerDocument.body.append(sample);
              const text = getComputedStyle(sample).color;
              sample.remove();
              return [
                ...el.querySelectorAll(
                  "h1,h2,h3,h4,h5,h6,p,ul,ol,li,pre,code,blockquote,th,td",
                ),
              ]
                .filter((node) => getComputedStyle(node).color !== text)
                .map((node) => node.tagName);
            }),
          ).toEqual([]);
          const line = body.getByText("Seven nests were active.", {
            exact: true,
          });
          if (phone) await line.tap();
          else await line.click();
          await page.keyboard.press("Home");
          await page.keyboard.press("Shift+End");
          await browserExpect(tools).toBeVisible();
          if (!phone)
            expect(
              (await pane.locator(".doc-toolbar").boundingBox())!.x,
            ).toBeGreaterThanOrEqual((await body.boundingBox())!.x);
          await expectHitCorners(source, { scroll: false });
          await screenshot(page, `markdown-${width}-${colorScheme}`);
          if (!phone) await page.keyboard.press("Escape");
          const heading = body.locator(":scope > h1");
          const position = { x: 15, y: 15 };
          if (phone) await heading.tap({ position });
          else await heading.click({ position });
          if (phone) {
            for (const button of await tools
              .locator("button:visible,select:visible")
              .all())
              await expectHitCorners(button, { scroll: false });
            const type = tools.getByRole("combobox", { name: "Block type" });
            await type.tap();
            await page.keyboard.press("q");
            await page.keyboard.press("Enter");
            await browserExpect(body.locator("blockquote h1")).toHaveText(
              "Spring survey",
            );
            await type.tap();
            await page.keyboard.press("q");
            await page.keyboard.press("Enter");
            await browserExpect(body.locator(":scope > h1")).toHaveText(
              "Spring survey",
            );
          } else {
            await formatBlock(pane, "Text");
            await source.click();
            await expectEditorBytes(
              raw,
              survey.replace("# Spring survey\n", "Spring survey\n\n"),
            );
            await source.click();
            await body.press("Control+z");
          }
          await source.click();
          await expectEditorBytes(raw, markdown);
          await expectHitCorners(source, { scroll: false });
          await source.click();
          const lake = body.getByRole("cell", { name: "Lake", exact: true });
          await lake.click();
          await page.keyboard.press("Tab");
          await page.keyboard.press("Tab");
          await page.keyboard.press("End");
          await page.keyboard.type("2");
          async function caretVisible(name: string) {
            const cell = body.getByRole("cell", { name, exact: true });
            await browserExpect
              .poll(() =>
                cell.evaluate((td) => {
                  const range = getSelection()?.getRangeAt(0);
                  if (!range?.collapsed || !td.contains(range.startContainer))
                    return false;
                  const { x, y, height } = range.getBoundingClientRect();
                  return td.contains(
                    document.elementFromPoint(x, y + height / 2),
                  );
                }),
              )
              .toBe(true);
          }
          await caretVisible("72");
          if (phone)
            expect(
              await body
                .locator(".table-scroll")
                .evaluate((wrapper) => wrapper.scrollLeft),
            ).toBeGreaterThan(0);
          await screenshot(page, `last-cell-${width}-${colorScheme}`);
          await page.keyboard.press("Shift+Tab");
          await page.keyboard.press("Shift+Tab");
          await page.keyboard.press("End");
          await page.keyboard.type(" | shore");
          await caretVisible("Lake | shore");
          await screenshot(page, `first-cell-${width}-${colorScheme}`);
          const link = body.getByText("Copy notes", { exact: true });
          if (phone) await link.tap();
          else await link.click();
          await page.keyboard.press("Control+k");
          const address = pane.getByRole("textbox", { name: "Link address" });
          await browserExpect(address).toHaveValue("https://example.org/");
          const remove = pane.getByRole("button", { name: "Remove link" });
          await expectHitCorners(remove, { scroll: false });
          await screenshot(page, `edit-link-${width}-${colorScheme}`);
          if (phone) await remove.tap();
          else await remove.click();
          await browserExpect(
            body.getByText("Copy notes to the shared log.", { exact: true }),
          ).toBeVisible();
          await page.keyboard.press("Home");
          for (const _ of "Copy notes")
            await page.keyboard.press("Shift+ArrowRight");
          await page.keyboard.press("Control+k");
          await browserExpect(address).toHaveValue("");
          await address.press("Escape");
          await browserExpect(address).toBeHidden();
          await browserExpect(body).toBeFocused();
          await browserExpect
            .poll(() => page.evaluate(() => String(getSelection())))
            .toBe("Copy notes");
          await page.keyboard.press("Control+k");
          await address.fill("www.example.com/");
          await address.press("Enter");
          await browserExpect(link).toBeVisible();
          await body.getByText("Lagoon", { exact: true }).click();
          await page.keyboard.press("End");
          await page.keyboard.type(" site");
          await body.getByText("North shore").click();
          await page.keyboard.press("End");
          await page.keyboard.type(" in ");
          await page.keyboard.press("Control+b");
          await page.keyboard.type("May");
          await page.keyboard.press("Control+b");
          await page.keyboard.type(" at ");
          if (!phone) await page.keyboard.press("Alt+F10");
          await tools.getByRole("button", { name: "Italic" }).click();
          await page.keyboard.type("dawn");
          await browserExpect(body.locator("strong")).toHaveText("May");
          await browserExpect(body.locator("em")).toHaveText("dawn");
          if (stage) {
            await page.keyboard.press("Control+Shift+ArrowLeft");
            await tools
              .getByRole("button", { name: "Comment", exact: true })
              .click();
            await page
              .locator("#report-selection-comment")
              .fill("Confirm the start time");
            await page.locator(".report-comment-popover-submit").click();
            await browserExpect(
              pane.locator(".report-comment-input"),
            ).toHaveValue("Confirm the start time");
            await browserExpect(
              pane.getByRole("button", {
                name: "Submit comments",
                exact: true,
              }),
            ).toBeEnabled();
            await pane.locator(".report-sendbar-clear").click();
          }
          const formatted = markdown
            .replace("| 7 |", "| 72 |")
            .replace("| Lake |", "| Lake \\| shore |")
            .replace("https://example.org/", "https://www.example.com/")
            .replace(/Lagoon(?=\r?\n\r?\n- Bring)/, "Lagoon site")
            .replace("North shore", "North shore in **May** at *dawn*");
          await page
            .getByRole("button", {
              name: phone ? "Back to files" : "Close survey.md",
              exact: true,
            })
            .click();
          await answerDialog(page, "Keep editing");
          expect(await readFile(file, "utf8")).toBe(markdown);
          const done = pane.getByRole("button", { name: "Done", exact: true });
          await expectHitCorners(done, { scroll: false });
          if (phone) await done.tap();
          else await done.click();
          await browserExpect(body).toHaveCount(0);
          await browserExpect(pane.locator(".explorer-markdown em")).toHaveText(
            "dawn",
          );
          expect(await readFile(file, "utf8")).toBe(markdown);
          const save = pane.getByRole("button", { name: "Save", exact: true });
          await browserExpect(save).toBeEnabled();
          if (phone) await save.tap();
          else await page.keyboard.press("Control+s");
          await pane.getByText("Saved.", { exact: true }).waitFor();
          expect(await readFile(file, "utf8")).toBe(formatted);
          await pane.getByRole("button", { name: "Edit", exact: true }).click();
          await browserExpect
            .poll(async () =>
              JSON.stringify(
                (await postFixture(base, "file-edit-captures", { agent }))
                  .providerRequests,
              ),
            )
            .toContain(`I edited ${file}`);
          await source.click();
          const updated = formatted.replace("Seven nests", "Eight nests");
          await raw.press("Control+a");
          await page.evaluate(
            (value) => navigator.clipboard.writeText(value),
            updated,
          );
          await raw.press("Control+v");
          await source.click();
          await browserExpect(body).toContainText("Eight nests");
          await writeFile(file, "A concurrent change\n");
          await pane.getByRole("button", { name: "Save", exact: true }).click();
          await browserExpect(pane.getByRole("alert")).toContainText(
            "The file changed on disk",
          );
          expect(await readFile(file, "utf8")).toBe("A concurrent change\n");
          await browserExpect(body).toContainText("Eight nests");
          await pane.getByRole("button", { name: "Overwrite" }).click();
          await pane.getByText("Saved.", { exact: true }).waitFor();
          expect(await readFile(file, "utf8")).toBe(updated);
          expect(errors).toEqual([]);
        } finally {
          await context.close();
        }
      }

    const workdir = await mkdtemp(join(data, "data", "notes-"));
    const file = join(workdir, "field-notes.md");
    await copyFile(
      join(import.meta.dir, "../web/fixtures/field-notes.md"),
      file,
    );
    const original = await readFile(file, "utf8");
    const { agent } = await postFixture(base, "seed-file-edit", {
      agent: "field-notes",
      workdir,
    });
    const { context, page, errors } = await openPage(browser, {
      viewport: { width: 1280, height: 844 },
    });
    try {
      await page.goto(`${base}#agent=${agent}`);
      await openExplorer(page, 1280);
      await page.locator('.explorer-row[data-path="field-notes.md"]').click();
      await page.getByRole("button", { name: "Edit", exact: true }).click();
      const pane = page.locator(".pane-col.file-tab");
      const save = pane.getByRole("button", { name: "Save", exact: true });
      const body = pane.getByRole("textbox", { name: "File text" });
      await body.getByText("At dawn the air was still.").click();
      await page.keyboard.press("Home");
      await page.keyboard.press("Shift+End");
      await page.keyboard.type("By midday the wind had picked up.");
      const delivery = Promise.withResolvers<Route>();
      await page.route("**/api/conversations/*/deliver", delivery.resolve, {
        times: 1,
      });
      await save.click();
      const held = await delivery.promise;
      const first = original.replace(
        "At dawn the air was still.",
        "By midday the wind had picked up.",
      );
      expect(await readFile(file)).toEqual(Buffer.from(first));
      await body.getByText("Survey notes").click();
      await formatBlock(pane, "Text");
      await page.keyboard.press("End");
      await page.keyboard.type(" for June");
      await held.continue();
      await browserExpect(save).toBeEnabled();
      await browserExpect(body).toContainText("Survey notes for June");
      expect(await readFile(file)).toEqual(Buffer.from(first));
      await body.getByText("Review totals", { exact: true }).click();
      await page.keyboard.press("End");
      await page.keyboard.type(" twice");
      let expected = first
        .replace("# Survey notes", "Survey notes for June")
        .replace("Review totals", "Review totals twice");
      for (const [label, addition] of [
        ["South transect", " at dusk"],
        ["before leaving.", " Bring water."],
      ] as const) {
        await body.getByText(label).click();
        const block = pane.getByRole("textbox", { name: "Block Markdown" });
        await block.press("Control+End");
        await page.keyboard.type(addition);
        await block.press("Escape");
        expected = expected.replace(label, label + addition);
      }
      await save.click();
      await pane.getByText("Saved.", { exact: true }).waitFor();
      expect(await readFile(file)).toEqual(Buffer.from(expected));
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  },
  // Regression: #4128 Switching Markdown views lost the caret, focus and earlier undo steps.
  async function test_markdown_mode_history(browser, base, data) {
    for (const doc of [true, false]) {
      const markdown =
        "---\r\nstatus: active\r\n---\r\n# Agenda\r\n\r\nLast item.\r\n";
      const { page, context, errors } = await openPage(browser, {
        viewport: { width: 1280, height: 844 },
      });
      try {
        let file: string;
        if (doc) {
          const { agent, id, repo } = await postFixture(
            base,
            "seed-doc-editor",
            { markdown },
          );
          file = join(repo, "index.md");
          await page.goto(`${base}#agent=${agent}&artifact=${id}`);
        } else {
          const workdir = await mkdtemp(join(data, "data", "modes-"));
          file = join(workdir, "notes.md");
          await writeFile(file, markdown);
          const { agent } = await postFixture(base, "seed-file-edit", {
            agent: "switch-modes",
            workdir,
          });
          await page.goto(`${base}#agent=${agent}`);
          await openExplorer(page, 1280);
          await page.locator('.explorer-row[data-path="notes.md"]').click();
        }
        const button = (name: string) =>
          page.getByRole("button", { name, exact: true });
        await button("Edit").click();
        const body = page.getByRole("textbox", {
          name: doc ? "Doc text" : "File text",
        });
        const raw = page.locator(".cm-content");
        const key = (name: string) => page.keyboard.press(name);
        const line = body.locator("p").last();
        await line.click();
        await key("End");
        await key("ArrowLeft");
        await page.keyboard.type(" A");
        await button("Source").click();
        await browserExpect(raw).toBeFocused();
        await page.keyboard.type(" B");
        await browserExpect(raw).toContainText("Last item A B.");
        await button("Formatted").click();
        await browserExpect(body).toBeFocused();
        await page.keyboard.type(" C");
        await browserExpect(line).toHaveText("Last item A B C.");
        for (const suffix of [" A B", " A", ""]) {
          await key("Control+z");
          await browserExpect(line).toHaveText(`Last item${suffix}.`);
        }
        for (const suffix of [" A", " A B", " A B C"]) {
          await key("Control+Shift+z");
          await browserExpect(line).toHaveText(`Last item${suffix}.`);
        }
        await key("Control+s");
        if (doc)
          await browserExpect(
            page.locator(".doc-mode [role=status]"),
          ).toHaveText("Saved");
        else await page.getByText("Saved.", { exact: true }).waitFor();
        expect(await readFile(file, "utf8")).toBe(
          markdown.replace("item.", "item A B C."),
        );
        await screenshot(page, doc ? "doc-modes" : "file-modes");
        await button("Source").click();
        await browserExpect(raw).toBeFocused();
        await key("Control+Home");
        await key("ArrowDown");
        await button("Formatted").click();
        await browserExpect(body).toBeFocused();
        await button("Source").click();
        await browserExpect(raw).toBeFocused();
        await browserExpect(page.locator(".code-status")).toContainText(
          "Ln 1,",
        );
        expect(errors).toEqual([]);
      } finally {
        await context.close();
      }
    }
  },
  // Regression: #4128 wrapping lost separators, list edits changed line endings and discarded saves reopened blank drafts.
  async function test_markdown_discard_during_save(browser, base, data) {
    const workdir = await mkdtemp(join(data, "data", "schedule-"));
    const itinerary =
      "# Schedule\r\n\r\n- One\n- Two\n- Three\n\n\n\nFirst\n\n\n\nSecond\n\n\n\nThird\n";
    const schedule = join(workdir, "schedule.md");
    await writeFile(schedule, itinerary);
    const { agent } = await postFixture(base, "seed-file-edit", {
      agent: "schedule",
      workdir,
    });
    const { context, page, errors } = await openPage(browser, {
      viewport: { width: 1280, height: 844 },
    });
    try {
      await page.goto(`${base}#agent=${agent}`);
      await openExplorer(page, 1280);
      await page.locator('.explorer-row[data-path="schedule.md"]').click();
      await page.getByRole("button", { name: "Edit", exact: true }).click();
      const pane = page.locator(".pane-col.file-tab");
      const save = pane.getByRole("button", { name: "Save", exact: true });
      const body = pane.getByRole("textbox", { name: "File text" });
      await body.getByText("Three", { exact: true }).click();
      await page.keyboard.press("End");
      await page.keyboard.type(" stops");
      await body.getByText("First", { exact: true }).click();
      await formatBlock(pane, "Quote");
      await body.getByText("Third", { exact: true }).click();
      await formatBlock(pane, "Bulleted list");
      const submitted = itinerary
        .replace("Three", "Three stops")
        .replace("First", "> First")
        .replace("Third", "- Third");
      const put = Promise.withResolvers<Route>();
      await page.route("**/tree/file?*", put.resolve, { times: 1 });
      await save.click();
      const request = await put.promise;
      expect(request.request().method()).toBe("PUT");
      await page
        .getByRole("button", { name: "Close schedule.md", exact: true })
        .click();
      await answerDialog(page, "Discard");
      await pane.waitFor({ state: "detached" });
      await request.continue();
      await request.request().response();
      await page.locator('.explorer-row[data-path="schedule.md"]').click();
      await page.getByRole("button", { name: "Edit", exact: true }).click();
      expect(await readFile(schedule)).toEqual(Buffer.from(submitted));
      await browserExpect(body).toContainText("Three stops");
      await body.getByText("First", { exact: true }).click();
      await formatBlock(pane, "Quote");
      await body.getByText("Third", { exact: true }).click();
      await formatBlock(pane, "Bulleted list");
      await body.getByText("Second", { exact: true }).click();
      await page.keyboard.press("End");
      await page.keyboard.type(" stop");
      await save.click();
      await pane.getByText("Saved.", { exact: true }).waitFor();
      expect(await readFile(schedule)).toEqual(
        Buffer.from(
          itinerary
            .replace("Three", "Three stops")
            .replace("Second", "Second stop"),
        ),
      );
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  },
  // Regression: #4128 Markdown shortcuts and plain Markdown paste left literal syntax or lost formatting when saved.
  async function test_markdown_input(browser, base, data) {
    const workdir = await mkdtemp(join(data, "data", "itinerary-"));
    const file = join(workdir, "itinerary.md");
    const { agent } = await postFixture(base, "seed-file-edit", {
      agent: "itinerary",
      workdir,
    });
    const plan =
      "## Itinerary\n\n**Monday**\n\n- Book rooms\n- Reserve rail\n\n[Details](https://example.org)";
    for (const width of [1280, 412]) {
      await writeFile(file, "River Road\n");
      const { context, page, errors } = await openPage(browser, {
        viewport: { width, height: 844 },
        touch: width === 412,
      });
      try {
        await page.goto(`${base}#agent=${agent}`);
        await openExplorer(page, width);
        await page.locator('.explorer-row[data-path="itinerary.md"]').click();
        await page.getByRole("button", { name: "Edit", exact: true }).click();
        const pane = page.locator(
          width === 412
            ? '.pane-col[data-pane="explorer"]'
            : ".pane-col.file-tab",
        );
        const body = pane.getByRole("textbox", { name: "File text" });
        await body.getByText("River Road").click();
        const keyboard = page.keyboard;
        await keyboard.press("End");
        await keyboard.press("Shift+Enter");
        await keyboard.type("London");
        await browserExpect(body.locator("p br")).toHaveCount(1);
        await keyboard.press("Control+z");
        await browserExpect(body).not.toContainText("London");
        await keyboard.press("Control+y");
        await browserExpect(body).toContainText("London");
        for (const level of [4, 5, 6]) {
          await keyboard.press("Enter");
          await keyboard.type("#".repeat(level) + ` Day ${level}`);
          await browserExpect(body.locator(`h${level}`)).toHaveText(
            `Day ${level}`,
          );
        }
        await keyboard.press("Enter");
        await keyboard.type("- [ ] Send [itinerary](trip.md)");
        const task = body.getByRole("checkbox", { name: "Send itinerary" });
        await browserExpect(task).not.toBeChecked();
        await browserExpect(body.locator("li .doc-link")).toHaveText(
          "itinerary",
        );
        await keyboard.press("Enter");
        await keyboard.press("Enter");
        await keyboard.type("```");
        await context.grantPermissions(["clipboard-read", "clipboard-write"]);
        const paste = async (text: string) => {
          await page.evaluate((s) => navigator.clipboard.writeText(s), text);
          await keyboard.press("Control+v");
        };
        await paste("# Summary");
        await browserExpect(body.locator("pre code")).toHaveText("# Summary");
        await keyboard.press("Enter");
        await keyboard.type("```");
        await paste(plan);
        await browserExpect(body.locator("h2")).toHaveText("Itinerary");
        await browserExpect(body.locator("strong")).toHaveText("Monday");
        await browserExpect(body.locator("li")).toHaveText([
          "Send itinerary",
          "Book rooms",
          "Reserve rail",
        ]);
        await browserExpect(body.locator(".doc-link").last()).toHaveText(
          "Details",
        );
        await screenshot(page, `input-${width}`);
        await pane.getByRole("button", { name: "Save", exact: true }).click();
        await pane.getByText("Saved.", { exact: true }).waitFor();
        expect(await readFile(file, "utf8")).toBe(
          [
            "River Road\\\nLondon",
            "#### Day 4",
            "##### Day 5",
            "###### Day 6",
            "- [ ] Send [itinerary](trip.md)",
            "```\n# Summary\n```",
            plan,
          ].join("\n\n") + "\n",
        );
        await task.click();
        await browserExpect(task).toBeFocused();
        await browserExpect(task).toBeChecked();
        await body.getByText("Monday", { exact: true }).click();
        await keyboard.press("Control+a");
        await keyboard.press("Control+c");
        await keyboard.press("Control+v");
        await browserExpect(task).toBeChecked();
        await body.getByText("London").click();
        await keyboard.press("End");
        await keyboard.press("Enter");
        await keyboard.press("Control+e");
        await keyboard.type("#### Example: ");
        await paste("# Day 7");
        await browserExpect(body.locator("p code")).toHaveText(
          "#### Example: # Day 7",
        );
        expect(errors).toEqual([]);
      } finally {
        await context.close();
      }
    }
  },
  // Regression: #4128 input rules replaced the first block and collapsed the untouched gap before the second.
  async function test_markdown_formatting_boundaries(browser, base, data) {
    const workdir = await mkdtemp(join(data, "data", "boundaries-"));
    const gap = "\n\n\n\nSecond";
    const original = "First" + gap;
    await writeFile(join(workdir, "breaks.md"), original);
    const { agent } = await postFixture(base, "seed-file-edit", {
      agent: "breaks",
      workdir,
    });
    const { context, page, errors } = await openPage(browser, {
      viewport: { width: 1280, height: 844 },
    });
    try {
      await page.goto(`${base}#agent=${agent}`);
      await openExplorer(page, 1280);
      await page.locator('.explorer-row[data-path="breaks.md"]').click();
      await page.getByRole("button", { name: "Edit", exact: true }).click();
      const pane = page.locator(".pane-col.file-tab");
      const body = pane.getByRole("textbox", { name: "File text" });
      const tools = pane.getByRole("toolbar", { name: "Markdown formatting" });
      const source = pane.getByRole("button", { name: /^(Source|Formatted)$/ });
      const raw = pane.locator(".cm-content");
      await body.press("Control+End");
      await page.keyboard.press("Enter");
      await page.keyboard.type("/");
      await page.getByRole("menuitem", { name: "Heading 6" }).click();
      await page.keyboard.type("Last");
      await browserExpect(body.locator("h6")).toHaveText("Last");
      await source.click();
      await raw.press("Control+a");
      await page.keyboard.insertText(original);
      await source.click();
      for (const [command, formatted] of [
        ["Bold", "**First**"],
        ["Italic", "*First*"],
        ["Inline code", "`First`"],
        ["Link…", "[First](https://example.org/)"],
        ["Bulleted list", "- First"],
        ["Numbered list", "1. First"],
        ["Quote", "> First"],
        ["Heading 1", "# First"],
        ["Heading 2", "## First"],
        ["Heading 3", "### First"],
        ["Heading 4", "#### First"],
        ["Heading 5", "##### First"],
        ["Heading 6", "###### First"],
        ["Text", "First"],
        ["# ", "# First"],
        ["- ", "- First"],
        ["1. ", "1. First"],
        ["> ", "> First"],
        ["```", "```\nFirst\n```"],
        ["`word`", "`word`First"],
        ["**word**", "**word**First"],
        ["*word*", "*word*First"],
      ] as const) {
        await body.press("Control+Home");
        if (
          command.startsWith("Heading") ||
          command === "Text" ||
          command.endsWith("list") ||
          command === "Quote"
        ) {
          if (command === "Text") await formatBlock(pane, "Heading 1");
          await formatBlock(pane, command);
        } else if (/^[A-Z]/.test(command)) {
          await page.keyboard.press("Shift+End");
          await browserExpect
            .poll(() => page.evaluate(() => window.getSelection()?.toString()))
            .toBe("First");
          await tools
            .getByRole("button", { name: command, exact: true })
            .click();
          if (command === "Link…") {
            const address = pane.getByRole("textbox", { name: "Link address" });
            await address.fill("https://example.org/");
            await address.press("Enter");
          }
        } else await page.keyboard.type(command);
        await source.click();
        await expectEditorBytes(raw, formatted + gap);
        await raw.press("Control+a");
        await page.evaluate(
          (value) => navigator.clipboard.writeText(value),
          original,
        );
        await raw.press("Control+v");
        await source.click();
      }
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  },
  // Regression: #4207 Rotating a phone squeezed the editor into a narrow dock column and clipped its controls.
  async function test_markdown_landscape(browser, base, data) {
    for (const doc of [true, false]) {
      const markdown =
        "# Agenda\n\n" +
        "Check the date.\n\n".repeat(20) +
        "Final paragraph.\n";
      const { page, context, errors } = await openPage(browser, {
        viewport: { width: 412, height: 844 },
        touch: true,
      });
      try {
        if (doc) {
          const { agent, id } = await postFixture(base, "seed-doc-editor", {
            markdown,
          });
          await page.goto(`${base}#agent=${agent}&artifact=${id}`);
        } else {
          const workdir = await mkdtemp(join(data, "data", "landscape-"));
          await writeFile(join(workdir, "agenda.md"), markdown);
          const { agent } = await postFixture(base, "seed-file-edit", {
            agent: "landscape",
            workdir,
          });
          await page.goto(`${base}#agent=${agent}`);
          await openExplorer(page, 412);
          await page.locator('.explorer-row[data-path="agenda.md"]').tap();
        }
        const button = (name: string) =>
          page.getByRole("button", { name, exact: true });
        const body = page.getByRole("textbox", {
          name: doc ? "Doc text" : "File text",
        });
        await button("Edit").tap();
        await body.waitFor();
        const kind = doc ? "doc" : "file";
        await screenshot(page, `${kind}-portrait`);
        await page.setViewportSize({ width: 844, height: 412 });
        await page.locator("#dock .ProseMirror").waitFor();
        await browserExpect
          .poll(async () => (await body.boundingBox())?.width)
          .toBeGreaterThan(650);
        const last = body.locator("p").last();
        await last.tap();
        await page.keyboard.press("End");
        for (const height of [412, 200]) {
          await page.setViewportSize({ width: 844, height });
          await browserExpect(last).toBeInViewport({ ratio: 0.9 });
          await browserExpect(button("Bold")).toBeVisible();
          await expectHitCorners(last, { scroll: false });
          for (const control of await page
            .locator(".doc-tools :is(button, select):visible")
            .all())
            await expectHitCorners(control, { scroll: false });
          await expectHitCorners(button("Done"), { scroll: false });
          await expectHitCorners(button("Source"), { scroll: false });
          await screenshot(page, `${kind}-landscape-${height}`);
        }
        await page.keyboard.type(" Ready");
        await browserExpect(last).toHaveText("Final paragraph. Ready");
        await page.keyboard.press("Control+s");
        if (doc)
          await browserExpect(
            page.locator(".doc-mode [role=status]"),
          ).toHaveText("Saved");
        else await page.getByText("Saved.", { exact: true }).waitFor();
        await button("Source").tap();
        await page.locator(".cm-content").waitFor();
        await expectHitCorners(button("Done"), { scroll: false });
        await expectHitCorners(button("Formatted"), { scroll: false });
        await screenshot(page, `${kind}-landscape-source`);
        await button("Done").tap();
        await browserExpect(button("Edit")).toBeVisible();
        const full = page.locator(".pane-col.fullscreen");
        await browserExpect(full).toHaveCount(0);
        await page.setViewportSize({ width: 844, height: 412 });
        await button("Edit").tap();
        await browserExpect(full).toBeVisible();
        await page.setViewportSize({ width: 412, height: 844 });
        await page.locator("#panes.overlay .ProseMirror").waitFor();
        await browserExpect(full).toHaveCount(0);
        await page.setViewportSize({ width: 1280, height: 844 });
        await page.locator("#dock .ProseMirror").waitFor();
        await browserExpect(full).toHaveCount(0);
        await screenshot(page, `${kind}-desktop`);
        expect(errors).toEqual([]);
      } finally {
        await context.close();
      }
    }
  },
  // Regression: #4244 The formatting bar covered the next table row and Submit comments.
  async function test_markdown_bar_clearance(browser, base, data) {
    for (const width of [412, 1280]) {
      const phone = width === 412;
      const { context, page, errors } = await openPage(browser, {
        viewport: { width, height: 844 },
        touch: phone,
      });
      try {
        const { body, activate, button } = await editing(
          page,
          base,
          data,
          width,
          false,
          "Counts\n\nStation|Count\n:------|----:\nLake|7\nSouth|8\n\nSurvey notes\n",
        );
        const notes = body.getByText("Survey notes", { exact: true });
        await activate(notes);
        await page.keyboard.press("Home");
        await page.keyboard.press("Shift+End");
        await browserExpect(button("Comment")).toBeEnabled();
        await activate(button("Comment"));
        await page
          .locator("#report-selection-comment")
          .fill("Check these counts");
        await activate(page.locator(".report-comment-popover-submit"));
        const submit = button("Submit comments");
        await browserExpect(submit).toBeEnabled();
        if (phone) {
          await button("Source").tap();
          await button("Formatted").tap();
          await notes.tap();
        } else {
          const header = body.getByRole("columnheader");
          const start = (await header.first().boundingBox())!;
          const end = (await header.last().boundingBox())!;
          await page.mouse.move(start.x + 4, start.y + start.height / 2);
          await page.mouse.down();
          await page.mouse.move(end.x + end.width - 4, end.y + end.height / 2, {
            steps: 12,
          });
          await page.mouse.up();
          await browserExpect
            .poll(() => page.evaluate(() => String(getSelection())))
            .toMatch(/Station\s+Count/);
        }
        await browserExpect(button("Bold")).toBeVisible();
        await screenshot(page, `bar-clearance-${width}`);
        for (const cell of await body.locator("th, td").all())
          await expectHitCorners(cell, { scroll: false });
        await expectHitCorners(submit, { scroll: false });
        await activate(submit);
        await browserExpect(submit).toBeHidden();
        expect(errors).toEqual([]);
      } finally {
        await context.close();
      }
    }
  },
  // Regression: #4128 quoting a multiline Markdown block lost quote prefixes and doubled carriage returns.
  async function test_markdown_quote_table(browser, base, data) {
    const workdir = await mkdtemp(join(data, "data", "quote-"));
    const file = join(workdir, "quote.md");
    const table = "Station|_Count_\r\n:------|----:\r\nLake|  7\r\nSouth|  8";
    await writeFile(file, `Counts\r\n\r\n\r\n\r\n${table}\r\n`);
    const { agent } = await postFixture(base, "seed-file-edit", {
      agent: "table-quote",
      workdir,
    });
    const { context, page, errors } = await openPage(browser, {
      viewport: { width: 1280, height: 844 },
    });
    try {
      await page.goto(`${base}#agent=${agent}`);
      await openExplorer(page, 1280);
      await page.locator('.explorer-row[data-path="quote.md"]').click();
      await page.getByRole("button", { name: "Edit", exact: true }).click();
      const pane = page.locator(".pane-col.file-tab");
      const body = pane.getByRole("textbox", { name: "File text" });
      await body.getByRole("columnheader", { name: "Station" }).click();
      await page.keyboard.press("Home");
      await page.keyboard.press("Shift+End");
      await page.keyboard.press("Shift+ArrowRight");
      await page.keyboard.press("Shift+ArrowRight");
      await page.keyboard.press("Delete");
      await browserExpect(body.getByRole("columnheader")).toHaveText([
        "Station",
        "Count",
      ]);
      await body.getByText("Lake", { exact: true }).click();
      await page.keyboard.press("Home");
      await page.keyboard.press("Shift+End");
      await context.grantPermissions(["clipboard-read", "clipboard-write"]);
      await page.evaluate(() => navigator.clipboard.writeText("# Heading"));
      await page.keyboard.press("Control+v");
      await browserExpect(body.getByRole("cell").first()).toHaveText(
        "# Heading",
      );
      await page.keyboard.press("End");
      await page.keyboard.type(" Pond");
      await browserExpect(
        body.getByRole("cell", { name: "# Heading Pond" }),
      ).toBeVisible();
      await body.getByRole("cell", { name: "South" }).click();
      await page.keyboard.press("Home");
      await page.keyboard.press("Shift+End");
      await page.evaluate(() => navigator.clipboard.writeText("1) First"));
      await page.keyboard.press("Control+v");
      const source = pane.getByRole("button", { name: /^(Source|Formatted)$/ });
      await source.click();
      const raw = pane.locator(".cm-content");
      await expectEditorBytes(
        raw,
        "Counts\r\n\r\n\r\n\r\nStation|_Count_\r\n:------|----:\r\n|\\# Heading Pond|  7\r\n|1) First|  8\r\n",
      );
      await source.click();
      await browserExpect(body.getByRole("cell").first()).toHaveText(
        "# Heading Pond",
      );
      await browserExpect(
        body.getByRole("cell", { name: "1) First" }),
      ).toBeVisible();
      await body.press("Control+a");
      await formatBlock(pane, "Quote");
      await pane.getByRole("button", { name: "Save", exact: true }).click();
      await pane.getByText("Saved.", { exact: true }).waitFor();
      expect(await readFile(file, "utf8")).toBe(
        "> Counts\r\n>\r\n> Station|_Count_\r\n> :------|----:\r\n> |\\# Heading Pond|  7\r\n> |1) First|  8\r\n",
      );
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  },
  // Regression: #4128 typing emphasis around a link erased its destination and heading shortcuts expanded a single newline.
  async function test_markdown_emphasis_around_link(browser, base, data) {
    const workdir = await mkdtemp(join(data, "data", "guide-"));
    const file = join(workdir, "guide.md");
    const sentence = "See [guide](https://example.org/) here";
    await writeFile(
      file,
      `First\n# Second #\nThird\r\n# Fourth\n\n## Fifth\nSixth\n\n${sentence}`,
    );
    const { agent } = await postFixture(base, "seed-file-edit", {
      agent: "guide",
      workdir,
    });
    const { context, page, errors } = await openPage(browser, {
      viewport: { width: 1280, height: 844 },
    });
    try {
      await page.goto(`${base}#agent=${agent}`);
      await openExplorer(page, 1280);
      await page.locator('.explorer-row[data-path="guide.md"]').click();
      await page.getByRole("button", { name: "Edit", exact: true }).click();
      const pane = page.locator(".pane-col.file-tab");
      const body = pane.getByRole("textbox", { name: "File text" });
      await body.press("Control+Home");
      await page.keyboard.type("# ");
      await body.getByText("Third", { exact: true }).click();
      await page.keyboard.press("Home");
      await page.keyboard.type("# ");
      await body.getByText("Fifth", { exact: true }).click();
      await formatBlock(pane, "Text");
      await body.press("Control+End");
      await page.keyboard.press("Home");
      await page.keyboard.type("*");
      await page.keyboard.press("End");
      await page.keyboard.type("*");
      await pane.getByRole("button", { name: "Save", exact: true }).click();
      await pane.getByText("Saved.", { exact: true }).waitFor();
      expect(await readFile(file, "utf8")).toBe(
        `# First\n# Second #\n# Third\r\n# Fourth\n\nFifth\n\nSixth\n\n*${sentence}*`,
      );
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  },
];
if (import.meta.main) await runBrowserTests([["markdown-editor", tests]]);
