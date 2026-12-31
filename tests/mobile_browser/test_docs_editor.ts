import { expect } from "bun:test";
import type { Browser, Locator } from "playwright";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect as browserExpect } from "playwright/test";
import {
  captureErrors,
  openPage,
  waitForJson,
  postFixture,
  runBrowserTests,
  screenshot,
  type BrowserTest,
} from "./harness";
import { checkedHitPoint, expectHitCorners } from "./page_checks";
import {
  commentHighlights,
  resolveArtifactComment,
  submitArtifactComments,
} from "./artifact_support";
import { surveyNotes, surveyNote } from "./document_links";

const unsent = "# Field report\n\nThree nests counted offline.\n";

async function offlineDraft(browser: Browser, base: string, agent: string) {
  const { id } = await postFixture(base, "publish-review-artifact", {
    agent,
    markdown: "# Field report\n",
  });
  const { context, page, errors } = await openPage(browser, {});
  const url = `${base}#agent=${agent}&artifact=${id}`;
  await context.route(`${base}api/artifacts/${id}/edit`, (route) =>
    route.abort(),
  );
  await page.goto(url);
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await page.getByRole("button", { name: "Source", exact: true }).click();
  await page
    .getByRole("textbox", { name: "Markdown source" })
    .press("Control+a");
  await page.keyboard.insertText(unsent);
  await page
    .locator(".doc-mode [role=status]", { hasText: "Offline" })
    .waitFor();
  await context.setOffline(true);
  await page.goto("about:blank");
  await page.close();
  await context.setOffline(false);
  expect(errors).toEqual([]);
  return { context, url, id };
}

async function openSource(browser: Browser, base: string, width: number) {
  const { agent, id } = await postFixture(base, "seed-doc-editor", {
    markdown:
      "# Spring survey\n\n" +
      "On the north shore we counted seven nesting pairs.\n\n".repeat(80),
  });
  const { context, page } = await openPage(browser, {
    viewport: { width, height: 844 },
    touch: width === 412,
  });
  await page.goto(`${base}#agent=${agent}&artifact=${id}`);
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await page.getByRole("button", { name: "Source", exact: true }).click();
  const editor = page.getByRole("textbox", { name: "Markdown source" });
  await editor.waitFor();
  return { context, page, editor };
}

export const tests: BrowserTest[] = [
  // Regression: #4262 A revision arriving during a press swallowed Source or Done.
  async function test_doc_source_during_refresh(browser, base) {
    for (const width of [1280, 412]) {
      const { agent, id } = await postFixture(base, "seed-doc-editor", {
        markdown: "Seven nests were active.\n",
      });
      const phone = width === 412;
      const { page, context, errors } = await openPage(browser, {
        viewport: { width, height: 844 },
        touch: phone,
      });
      try {
        await page.goto(`${base}#agent=${agent}&artifact=${id}`);
        const button = (name: string) =>
          page.getByRole("button", { name, exact: true });
        await button("Edit").click();
        const editor = page.getByRole("textbox", { name: "Markdown source" });
        const touch = phone ? await context.newCDPSession(page) : null;
        let savedVersion: string | undefined;
        for (const name of ["Source", "Done"]) {
          const target = button(name);
          await browserExpect(target).toBeEnabled();
          const release = Promise.withResolvers<void>();
          const file = (url: URL) =>
            url.pathname === `/api/artifacts/${id}/file` &&
            url.searchParams.get("version") !== savedVersion;
          await page.route(
            file,
            async (route) => {
              await release.promise;
              await route.continue();
            },
            { times: 1 },
          );
          if (touch) {
            const box = (await target.boundingBox())!;
            await touch.send("Input.dispatchTouchEvent", {
              type: "touchStart",
              touchPoints: [
                { x: box.x + box.width / 2, y: box.y + box.height / 2 },
              ],
            });
          } else {
            await target.hover();
            await page.mouse.down();
          }
          try {
            const request = page.waitForRequest((req) =>
              file(new URL(req.url())),
            );
            await postFixture(base, "revise-doc", { agent });
            await request;
            if (touch)
              await touch.send("Input.dispatchTouchEvent", {
                type: "touchEnd",
                touchPoints: [],
              });
            else await page.mouse.up();
            if (name === "Done") {
              await browserExpect(
                page.locator(".doc-mode [role=status]"),
              ).toHaveText("Refreshing…");
              await screenshot(page, `done-wait-${width}`);
            }
            await browserExpect(editor).toBeVisible();
          } finally {
            release.resolve();
          }
          if (name === "Source") {
            await browserExpect(editor).toContainText(
              "Eight nests were active.",
            );
            await screenshot(page, `source-refresh-${width}`);
            await editor.press("Control+End");
            const saved = page.waitForResponse(
              `${base}api/artifacts/${id}/edit`,
            );
            await page.keyboard.insertText("Notes.");
            savedVersion = (await (await saved).json()).version;
            await browserExpect(
              page.locator(".doc-mode [role=status]"),
            ).toHaveText("Saved");
          }
        }
        await browserExpect(button("Edit")).toBeVisible();
        await browserExpect(page.locator(".report-doc")).toContainText(
          "Nine nests were active.",
        );
        await browserExpect(page.locator(".report-doc")).toContainText(
          "Notes.",
        );
        await screenshot(page, `done-refresh-${width}`);
        expect(errors).toEqual([]);
      } finally {
        await context.close();
      }
    }
  },
  // Regression: #4238 Moving the caret down a long Doc left the typing line behind the phone formatting bar.
  async function test_doc_phone_caret(browser, base) {
    const { agent, id } = await postFixture(base, "seed-doc-editor", {
      markdown: Array.from({ length: 45 }, (_, i) => `Transect ${i + 1}`).join(
        "\n\n",
      ),
    });
    const { page, context } = await openPage(browser, {
      viewport: { width: 412, height: 844 },
      touch: true,
    });
    try {
      await page.goto(`${base}#agent=${agent}&artifact=${id}`);
      await page.getByRole("button", { name: "Edit", exact: true }).tap();
      const body = page.getByRole("textbox", { name: "Doc text" });
      await body.getByText("Transect 1", { exact: true }).tap();
      for (let i = 0; i < 27; i++) await page.keyboard.press("ArrowDown");
      await page.keyboard.press("End");
      await page.keyboard.type(" complete");
      const line = body.getByText("Transect 28 complete", { exact: true });
      await browserExpect(line).toBeVisible();
      await browserExpect
        .poll(() =>
          line.evaluate(
            (el) =>
              el.getBoundingClientRect().bottom <
              Math.min(
                document.querySelector(".doc-toolbar")!.getBoundingClientRect()
                  .top,
                document
                  .querySelector(".doc-edit-controls")!
                  .getBoundingClientRect().top,
              ),
          ),
        )
        .toBe(true);
      await screenshot(page, "selection-caret-412");
      const more = page.getByRole("combobox", { name: "More formatting" });
      await more.tap();
      await page.keyboard.type("undo");
      await page.keyboard.press("Enter");
      await browserExpect(
        body.getByText("Transect 28", { exact: true }),
      ).toBeVisible();
      await more.tap();
      await page.keyboard.type("redo");
      await page.keyboard.press("Enter");
      await browserExpect(line).toBeVisible();
      await browserExpect(page.locator(".doc-mode [role=status]")).toHaveText(
        "Saved",
      );
    } finally {
      await context.close();
    }
  },
  // Feature: #4238 Select text to format it or send feedback without leaving edit mode.
  async function test_doc_selection_bar(browser, base) {
    for (const width of [1280, 412]) {
      const phone = width === 412;
      const { agent, id } = await postFixture(base, "seed-doc-editor", {
        markdown:
          "# Spring survey\n\nApril 16 · Field notes\n\nNorth shore\n\nSeven nests were active near the water.\n\n## Next visit\n\nRecord the count again in May.\n",
      });
      const { page, context, errors } = await openPage(browser, {
        viewport: { width, height: 844 },
        touch: phone,
      });
      try {
        const activate = (el: Locator) => (phone ? el.tap() : el.click());
        const body = page.getByRole("textbox", { name: "Doc text" });
        const tools = page.getByRole("toolbar", {
          name: "Markdown formatting",
        });
        const line = body.getByText("North shore", { exact: true });
        for (const [scheme, theme] of [
          ["light", "GitHub Light"],
          ["dark", "Material Dark"],
        ]) {
          expect(
            (
              await page.request.post(`${base}api/settings/theme`, {
                data: { theme },
              })
            ).ok(),
          ).toBeTrue();
          if (scheme === "dark") await page.reload();
          else await page.goto(`${base}#agent=${agent}&artifact=${id}`);
          await activate(
            page.getByRole("button", { name: "Edit", exact: true }),
          );
          await line.waitFor();
          if (phone) {
            await line.tap();
            await page.keyboard.press("Home");
            await page.keyboard.press("Shift+End");
          } else {
            await browserExpect(tools).toBeHidden();
            const box = (await line.boundingBox())!;
            const y = box.y + box.height / 2;
            await page.mouse.move(box.x + 1, y);
            await page.mouse.down();
            await page.mouse.move(box.x + box.width - 1, y, { steps: 12 });
            await browserExpect(tools).toBeHidden();
            await page.mouse.up();
          }
          await browserExpect(tools).toBeVisible();
          await browserExpect(
            page.locator("#report-selection-comment"),
          ).toBeHidden();
          const rect = (await tools.boundingBox())!;
          if (phone)
            expect(rect.y).toBeGreaterThan((await line.boundingBox())!.y);
          else
            expect(rect.y + rect.height).toBeLessThan(
              (await line.boundingBox())!.y,
            );
          for (const control of await tools
            .locator("button:visible,select:visible")
            .all())
            await expectHitCorners(control, { scroll: false });
          await screenshot(page, `selection-doc-${width}-${scheme}`);
        }
        const saving = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        if (!phone) {
          await page.route(`${base}api/artifacts/${id}/edit`, async (route) => {
            saving.resolve();
            await release.promise;
            await route.continue();
          });
          await page.keyboard.press("Alt+F10");
          const type = tools.getByRole("combobox", { name: "Block type" });
          await browserExpect(type).toBeFocused();
          await page.keyboard.press("ArrowRight");
          await browserExpect(
            tools.getByRole("combobox", { name: "Lists" }),
          ).toBeFocused();
          await page.keyboard.press("Escape");
          await browserExpect(tools).toBeHidden();
          await browserExpect(body).toBeFocused();
          expect(await page.evaluate(() => String(window.getSelection()))).toBe(
            "North shore",
          );
          await page.keyboard.press("Alt+F10");
          await tools.getByRole("button", { name: "Bold" }).click();
          await browserExpect(body.locator("strong")).toHaveText("North shore");
          await type.click();
          await page.keyboard.type("heading 2");
          await page.keyboard.press("Enter");
          await browserExpect(body.locator("h2 strong")).toHaveText(
            "North shore",
          );
        }
        await activate(
          tools.getByRole("button", { name: "Comment", exact: true }),
        );
        const note = page.locator("#report-selection-comment");
        if (!phone) {
          await saving.promise;
          try {
            await browserExpect(note).toBeHidden();
          } finally {
            release.resolve();
          }
          await browserExpect(
            page.locator(".doc-mode [role=status]"),
          ).toHaveText("Saved");
        }
        await browserExpect(note).toBeFocused();
        await note.fill("Check the shoreline");
        const delivered = page.waitForRequest((req) =>
          req.url().endsWith(`/api/conversations/${agent}/deliver`),
        );
        await activate(page.locator(".report-comment-popover-submit"));
        await browserExpect(body).toBeEditable();
        await submitArtifactComments(page, phone ? "touch" : "mouse");
        expect((await delivered).postDataJSON().content).toContain(
          "> North shore\nCheck the shoreline",
        );
        expect(errors).toEqual([]);
      } finally {
        await context.close();
      }
    }
  },
  // Regression: #4258 Conflicting Doc versions showed Markdown instead of the reader's disclosure controls.
  async function test_doc_conflict_readers(browser, base) {
    const versionText = (place: string) =>
      `## ${place} shore\n\n<details><summary>${place} count</summary>\n\nNests at ${place}.\n\n</details>\n`;
    for (const width of [1280, 412]) {
      const phone = width === 412;
      const { agent, id, repo } = await postFixture(base, "seed-doc-editor", {
        markdown: "Survey pending.\n",
      });
      const { context, page, errors } = await openPage(browser, {
        viewport: { width, height: 844 },
        touch: phone,
      });
      try {
        const edit = `${base}api/artifacts/${id}/edit`;
        const activate = (el: Locator) => (phone ? el.tap() : el.click());
        const button = (name: string) =>
          page.getByRole("button", { name, exact: true });
        await page.goto(`${base}#agent=${agent}&artifact=${id}`);
        await activate(button("Edit"));
        await activate(button("Source"));
        const source = page.getByRole("textbox", { name: "Markdown source" });
        const held = Promise.withResolvers<void>();
        await page.route(
          edit,
          async (route) => {
            await held.promise;
            await route.continue();
          },
          { times: 1 },
        );
        try {
          const sent = page.waitForRequest(edit);
          await source.press("Control+a");
          await page.keyboard.insertText(versionText("East"));
          await source.press("Control+s");
          await sent;
          await postFixture(base, "publish-review-artifact", {
            agent,
            id,
            markdown: versionText("West"),
          });
        } finally {
          held.resolve();
        }
        const sides = page.locator(".doc-conflict .doc-side");
        await browserExpect(sides.locator(".doc-toggle-summary")).toHaveText([
          "East count",
          "West count",
        ]);
        await browserExpect(
          sides.getByRole("heading", { level: 2 }),
        ).toHaveText(["East shore", "West shore"]);
        for (const [index, place] of ["East", "West"].entries()) {
          const side = sides.nth(index);
          const text = side.getByText(`Nests at ${place}.`, { exact: true });
          await browserExpect(text).toBeHidden();
          await activate(side.locator(".doc-toggle-summary"));
          await browserExpect(text).toBeVisible();
        }
        await screenshot(page, `doc-conflict-readers-${width}`);
        const saved = page.waitForResponse(
          (response) => response.url() === edit && response.ok(),
        );
        await activate(button(phone ? "Use latest" : "Keep mine"));
        await saved;
        await browserExpect(sides).toHaveCount(0);
        await browserExpect(page.locator(".doc-mode [role=status]")).toHaveText(
          "Saved",
        );
        expect(await readFile(join(repo, "index.md"), "utf8")).toBe(
          versionText(phone ? "West" : "East"),
        );
        expect(errors).toEqual([]);
      } finally {
        await context.close();
      }
    }
  },
  // Regression: #4207 Tapping a disclosure opened the raw HTML editor instead of expanding the section.
  async function test_doc_read_toggle(browser, base) {
    for (const width of [1280, 412]) {
      const markdown =
        "# Spring survey\n\n<details><summary>North shore</summary>\n\nSeven nests were active.\n\n</details>\n\n<details><summary>South shore</summary>\n\nNo nests yet.\n\n</details>\n\n" +
        surveyNotes +
        "More observations.\n\n".repeat(35) +
        surveyNote;
      const { agent, id, repo } = await postFixture(base, "seed-doc-editor", {
        markdown,
      });
      const { context, page, errors } = await openPage(browser, {
        viewport: { width, height: 844 },
        touch: width === 412,
      });
      try {
        await page.goto(`${base}#agent=${agent}&artifact=${id}`);
        const pane = page.locator('.pane-col[data-pane="report"]');
        const summary = pane.locator(".doc-toggle-summary", {
          hasText: "North shore",
        });
        const text = pane.getByText("Seven nests were active.", {
          exact: true,
        });
        const toggle = () => (width === 412 ? summary.tap() : summary.click());
        await summary.waitFor();
        await browserExpect(text).toBeHidden();
        await toggle();
        await browserExpect(text).toBeVisible();
        await browserExpect(pane.getByRole("textbox")).toHaveCount(0);
        await screenshot(page, `toggle-${width}`);
        await toggle();
        await browserExpect(text).toBeHidden();
        for (const [name, path] of [
          ["https://example.org/field", "field"],
          ["Survey log", "log"],
        ] as const) {
          const link = pane.getByRole("link", { name, exact: true });
          await browserExpect(link).toHaveAttribute(
            "href",
            `https://example.org/${path}`,
          );
          await browserExpect(link).toHaveAttribute("target", "_blank");
        }
        await browserExpect(pane.locator("del")).toHaveText("Draft");
        await browserExpect(pane.locator(".katex")).toHaveCount(2);
        await browserExpect(
          pane.locator(".katex-display .katex"),
        ).toBeVisible();
        await browserExpect(pane.getByRole("checkbox")).toBeDisabled();
        await browserExpect(pane.getByRole("checkbox")).toBeChecked();
        await browserExpect(
          pane.getByText("(link blocked)", { exact: true }),
        ).toBeVisible();
        await browserExpect(
          pane.getByRole("link", { name: "Old log" }),
        ).toHaveCount(0);
        await screenshot(page, `doc-parity-${width}`);
        const note = pane.getByText(/Counts from the morning survey\./);
        await browserExpect(note).not.toBeInViewport();
        await pane.locator("sup a").click();
        await browserExpect(note).toBeInViewport();
        await pane.getByRole("button", { name: "Edit", exact: true }).click();
        await pane
          .getByRole("textbox", { name: "Doc text" })
          .locator("p:has(sup a)")
          .click({ position: { x: 8, y: 8 } });
        const raw = pane.getByRole("textbox", { name: "Block Markdown" });
        await raw.press("End");
        for (let i = 0; i < "$x^2$".length; i++) await raw.press("ArrowLeft");
        await page.keyboard.type("!");
        await raw.press("Escape");
        await browserExpect(pane.locator("p:has(sup a)")).toContainText(
          "Marsh & lake",
        );
        await browserExpect(pane.locator("p:has(sup a) .katex")).toBeVisible();
        await pane.getByRole("button", { name: "Done", exact: true }).click();
        await browserExpect(
          pane.getByRole("button", { name: "Edit", exact: true }),
        ).toBeVisible();
        const saved = markdown.replace("[^1]$", "[^1]!$");
        expect(await readFile(join(repo, "index.md"), "utf8")).toBe(saved);
        await pane.getByRole("button", { name: "Edit", exact: true }).click();
        await pane.getByRole("button", { name: "Source", exact: true }).click();
        await pane
          .getByRole("textbox", { name: "Markdown source" })
          .press("Control+a");
        await page.keyboard.insertText(
          saved.replace("example.org/log", "example.org/revised"),
        );
        await pane
          .getByRole("button", { name: "Formatted", exact: true })
          .click();
        await browserExpect(
          pane.getByRole("link", { name: "Survey log" }),
        ).toHaveAttribute("href", "https://example.org/revised");
        await browserExpect(pane.locator(".doc-mode [role=status]")).toHaveText(
          "Saved",
        );
        expect(errors).toEqual([]);
      } finally {
        await context.close();
      }
    }
  },
  // Regression: #4258 Acknowledging a save moved Formatted out from under a press.
  async function test_doc_save_during_mode_press(browser, base) {
    for (const width of [1280, 412]) {
      const { page, context, editor } = await openSource(browser, base, width);
      const saved = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      try {
        await page.route(
          "**/api/artifacts/*/edit",
          async (route) => {
            const response = await route.fetch();
            saved.resolve();
            await release.promise;
            await route.fulfill({ response });
          },
          { times: 1 },
        );
        const button = (name: string) =>
          page.getByRole("button", { name, exact: true });
        const formatted = button("Formatted");
        await expectHitCorners(formatted, { scroll: false });
        await expectHitCorners(button("Done"), { scroll: false });
        await screenshot(page, `doc-source-ready-${width}`);
        await editor.press("Control+Home");
        await editor.press("End");
        await page.keyboard.type(" results");
        await editor.press("Control+s");
        await saved.promise;
        const status = page.locator(".doc-mode [role=status]");
        await browserExpect(status).toHaveText("Saving…");
        await screenshot(page, `doc-saving-${width}`);
        const point = await checkedHitPoint(formatted, { x: 36, y: 6 });
        const touch = width === 412 ? await context.newCDPSession(page) : null;
        if (touch)
          await touch.send("Input.dispatchTouchEvent", {
            type: "touchStart",
            touchPoints: [point],
          });
        else {
          await page.mouse.move(point.x, point.y);
          await page.mouse.down();
        }
        release.resolve();
        await browserExpect(status).toHaveText("Saved");
        if (touch)
          await touch.send("Input.dispatchTouchEvent", {
            type: "touchEnd",
            touchPoints: [],
          });
        else await page.mouse.up();
        const body = page.getByRole("textbox", { name: "Doc text" });
        await browserExpect(body).toBeFocused();
        await browserExpect(button("Done")).toBeEnabled();
        await page.keyboard.type(" today");
        await browserExpect(body.locator("h1")).toHaveText(
          "Spring survey results today",
        );
        await browserExpect(status).toHaveText("Saved");
      } finally {
        release.resolve();
        await context.close();
      }
    }
  },
  // Regression: #4208 Doc Source stopped well above the bottom of its pane.
  async function test_doc_source_fills_pane(browser, base) {
    for (const width of [1280, 412]) {
      const { context, page } = await openSource(browser, base, width);
      try {
        const pane = page.locator('.pane-body[data-pane="report"]');
        await browserExpect
          .poll(() =>
            pane.evaluate((el) => {
              const box = el.getBoundingClientRect();
              return !!el.ownerDocument
                .elementFromPoint(box.left + box.width / 2, box.bottom - 4)
                ?.closest(".code-status");
            }),
          )
          .toBe(true);
      } finally {
        await context.close();
      }
    }
  },
  // Regression: #4258 Reading flattened disclosures and Edit replaced the visible document.
  async function test_doc_edit_in_place(browser, base) {
    const markdown = [
      "# Field notes",
      ...Array.from({ length: 32 }, (_, i) => `Trail ${i + 1}`),
      "<details><summary>In progress</summary>\n\nNorth shore\n\n</details>",
      "Census complete",
      ...Array.from({ length: 32 }, (_, i) => `Station ${i + 1}`),
    ].join("\n\n");
    for (const width of [1280, 412]) {
      const phone = width === 412;
      const { agent, id } = await postFixture(base, "seed-doc-editor", {
        markdown,
      });
      const { page, context, errors } = await openPage(browser, {
        viewport: { width, height: 844 },
        touch: phone,
      });
      try {
        const saves: string[] = [];
        const endpoint = `${base}api/artifacts/${id}/edit`;
        page.on("request", (r) => {
          if (r.url() === endpoint) saves.push(r.method());
        });
        const activate = (item: Locator) => (phone ? item.tap() : item.click());
        await page.goto(`${base}#agent=${agent}&artifact=${id}`);
        const root = page.locator(".report-doc > .artifact-markdown");
        const line = root.getByText("Census complete", { exact: true });
        await line.scrollIntoViewIfNeeded();
        const original = await root.elementHandle();
        const fold = root.getByRole("button", { name: "Expand In progress" });
        await browserExpect(fold).toBeVisible();
        await screenshot(page, `reading-closed-${width}`);
        await activate(fold);
        const detail = root.getByText("North shore", { exact: true });
        await browserExpect(detail).toBeVisible();
        await screenshot(page, `reading-open-${width}`);
        await activate(
          root.getByRole("button", { name: "Collapse In progress" }),
        );
        await browserExpect(detail).toBeHidden();
        const scroll = () =>
          page
            .locator(
              `${phone ? ".pane-col" : ".pane-body"}[data-pane="report"]`,
            )
            .evaluate((el) => el.scrollTop);
        const top = await scroll();
        expect(top).toBeGreaterThan(0);
        const before = await line.boundingBox();
        await activate(page.getByRole("button", { name: "Edit", exact: true }));
        await browserExpect(root).toHaveAttribute("contenteditable", "true");
        expect(await root.evaluate((el, node) => el === node, original)).toBe(
          true,
        );
        await browserExpect(root).toHaveClass(/ProseMirror/);
        expect(await line.boundingBox()).toEqual(before);
        expect(await scroll()).toBe(top);
        expect(saves).toEqual([]);
        await screenshot(page, `editing-${width}`);
        const position = { x: 1, y: 10 };
        if (phone) await line.tap({ position });
        else await line.click({ position });
        const saved = page.waitForResponse(
          (r) => r.url() === endpoint && r.ok(),
        );
        await page.keyboard.type("X");
        await activate(page.getByRole("button", { name: "Done", exact: true }));
        expect((await (await saved).json()).files["index.md"]).toBe(
          markdown.replace("Census", "XCensus"),
        );
        await browserExpect(root).toHaveAttribute("contenteditable", "false");
        expect(errors).toEqual([]);
      } finally {
        await context.close();
      }
    }
  },
  // Feature: #4207 Read, comment, edit and return to reading; #4416 #4421 Done reloaded the Doc and removed Edit.
  async function test_doc_edit_button(browser, base) {
    const markdown =
      "# Spring survey\n\nNorth shore\n\nSeven nests were active.\n\n" +
      Array.from(
        { length: 16 },
        (_, i) =>
          `## Station ${i + 1}\n\nRecord the count and check for changes.`,
      ).join("\n\n") +
      "\n\nEnd of the survey.\n";
    for (const width of [1280, 412]) {
      const phone = width === 412;
      const { agent, id, repo, version } = await postFixture(
        base,
        "seed-doc-editor",
        {
          markdown,
        },
      );
      const { context, page, errors } = await openPage(browser, {
        viewport: { width, height: 844 },
        touch: phone,
      });
      try {
        const activate = (button: Locator) =>
          phone ? button.tap() : button.click();
        const pane = page.locator('.pane-col[data-pane="report"]');
        const edit = pane.getByRole("button", { name: "Edit", exact: true });
        const done = pane.getByRole("button", { name: "Done", exact: true });
        const editor = pane.getByRole("textbox", { name: "Doc text" });
        await page.goto(`${base}#agent=${agent}&artifact=${id}`);
        await browserExpect(edit).toBeInViewport({ ratio: 1 });
        const loads: string[] = [];
        page.on("request", (request) => {
          if (
            request.resourceType() === "script" &&
            request.url().startsWith(`${base}static/plugins/artifacts/`)
          )
            loads.push(request.url());
        });
        await browserExpect(editor).toHaveCount(0);
        await browserExpect(
          pane.getByRole("button", { name: "Source", exact: true }),
        ).toHaveCount(0);
        await expectHitCorners(edit, { scroll: false });
        await screenshot(page, `read-${width}`);
        const last = pane.getByText("End of the survey.", { exact: true });
        await last.scrollIntoViewIfNeeded();
        await expectHitCorners(last, { scroll: false });
        await expectHitCorners(edit, { scroll: false });
        const first = pane.getByText("North shore", { exact: true });
        await first.scrollIntoViewIfNeeded();
        const box = (await first.boundingBox())!;
        const y = box.y + box.height / 2;
        await page.mouse.move(box.x + 1, y);
        await page.mouse.down();
        await page.mouse.move(box.x + box.width - 1, y, { steps: 12 });
        await page.mouse.up();
        const note = page.locator("#report-selection-comment");
        await note.fill("Confirm the location");
        await expectHitCorners(note, { scroll: false });
        await screenshot(page, `comment-${width}`);
        await activate(page.locator(".report-comment-popover-submit"));
        await browserExpect
          .poll(() => commentHighlights(page))
          .toEqual(["North shore"]);
        await expectHitCorners(edit, { scroll: false });
        expect(loads).toHaveLength(0);
        await activate(edit);
        await browserExpect(editor).toBeEditable();
        expect(loads.length).toBeGreaterThan(0);
        loads.length = 0;
        await browserExpect
          .poll(() =>
            editor.evaluate((root) =>
              [
                ...((globalThis as any).CSS.highlights.get(
                  "artifact-comment",
                ) ?? []),
              ]
                .filter((range: any) => root.contains(range.startContainer))
                .map((range: any) => range.toString()),
            ),
          )
          .toEqual(["North shore"]);
        await browserExpect(
          pane.locator(".artifact-shell .doc-mode"),
        ).toHaveCount(0);
        const actions = pane.locator(".doc-review-actions");
        const source = actions.getByRole("button", {
          name: "Source",
          exact: true,
        });
        await expectHitCorners(source, { scroll: false });
        await expectHitCorners(done, { scroll: false });
        await screenshot(page, `edit-${width}`);
        await activate(source);
        const formatted = actions.getByRole("button", {
          name: "Formatted",
          exact: true,
        });
        await browserExpect(
          pane.getByRole("textbox", { name: "Markdown source" }),
        ).toBeEditable();
        await expectHitCorners(formatted, { scroll: false });
        await activate(formatted);
        await browserExpect
          .poll(() => commentHighlights(page))
          .toEqual(["North shore"]);
        await activate(editor.getByText("Seven nests were active."));
        await page.keyboard.press("Home");
        await page.keyboard.press("Shift+End");
        expect(await page.evaluate(() => String(window.getSelection()))).toBe(
          "Seven nests were active.",
        );
        await browserExpect(note).toBeHidden();
        await page.keyboard.press("End");
        await page.keyboard.type(" Recheck in May.");
        const endpoint = `${base}api/artifacts/${id}/edit`;
        await page.route(`${base}api/artifacts/${id}/file?*`, () => {});
        const loading = page.waitForRequest(
          `${base}api/artifacts/${id}/file?*`,
        );
        await page.route(endpoint, async (route) => {
          const response = await route.fetch();
          await loading;
          await route.fulfill({ response });
        });
        const firstSave = page.waitForResponse(endpoint);
        await activate(done);
        await browserExpect(edit).toBeEnabled();
        await browserExpect(editor).toHaveCount(0);
        await browserExpect(
          pane.getByText("Seven nests were active. Recheck in May."),
        ).toBeVisible();
        expect(await readFile(join(repo, "index.md"), "utf8")).toBe(
          markdown.replace("active.", "active. Recheck in May."),
        );
        await browserExpect
          .poll(() => commentHighlights(page))
          .toEqual(["North shore"]);
        await expectHitCorners(edit, { scroll: false });
        await activate(edit);
        await browserExpect(editor).toBeEditable();
        await page.unroute(endpoint);
        const { version: saved } = await (await firstSave).json();
        const reading = Promise.withResolvers<void>();
        const secondSave = page.waitForResponse(endpoint);
        await page.route(
          `${base}api/artifacts?*`,
          async (route) => {
            const response = await route.fetch();
            reading.resolve();
            await secondSave;
            await route.fulfill({ response });
          },
          { times: 1 },
        );
        const latest = waitForJson(
          page,
          (r) => new URL(r.url()).pathname === "/api/artifacts",
          ({ artifacts }) => {
            const item = artifacts.find((a: { id: string }) => a.id === id);
            return !!item && ![version, saved].includes(item.version);
          },
        );
        await page.evaluate(
          (agentId) =>
            window.dispatchEvent(
              new CustomEvent("recurse:revision:artifacts", {
                detail: { agentId },
              }),
            ),
          agent,
        );
        await reading.promise;
        await activate(editor.getByText("Seven nests were active."));
        await page.keyboard.press("End");
        await page.keyboard.type(" Bring binoculars.");
        await activate(done);
        await latest;
        await expectHitCorners(edit, { scroll: false });
        await browserExpect(
          pane.getByText("Recheck in May. Bring binoculars."),
        ).toBeVisible();
        await activate(edit);
        await browserExpect(editor).toBeEditable();
        expect(loads).toHaveLength(0);
        expect(errors).toEqual([]);
      } finally {
        await context.close();
      }
    }
  },
  // Regression: #4208 A touch drag on Doc Source text could not scroll past the first screen.
  async function test_doc_source_touch_scroll(browser, base) {
    const { context, page, editor } = await openSource(browser, base, 412);
    try {
      const line = editor
        .locator(".cm-line", { hasText: "On the north shore" })
        .nth(3);
      const { x, y } = (await line.boundingBox())!;
      const session = await context.newCDPSession(page);
      for (let dy = 0; dy <= 160; dy += 20)
        await session.send("Input.dispatchTouchEvent", {
          type: dy ? "touchMove" : "touchStart",
          touchPoints: [{ x: x + 35, y: y + 10 - dy }],
        });
      await session.send("Input.dispatchTouchEvent", {
        type: "touchEnd",
        touchPoints: [],
      });
      await browserExpect
        .poll(() =>
          page
            .locator(".doc-source .cm-scroller")
            .evaluate((el) => el.scrollTop),
        )
        .toBeGreaterThan(0);
      expect(await page.evaluate(() => globalThis.scrollY)).toBe(0);
    } finally {
      await context.close();
    }
  },
  // Regression: #4151 Oversized Doc fixtures failed #4135; #4188 reading methods.md during checkout failed with ENOENT.
  async function test_docs_editor(browser, base) {
    const markdown =
      "# Spring survey\n\nNorth shore\n\nSeven nests were active.\n\n[Methods](methods.md)\n\n| Station | Count |\n| --- | ---: |\n| Lake | 7 |\n\n" +
      "## Field notes\n\n> Approach from the trail to avoid disturbing the birds.\n\n" +
      "- [ ] Bring binoculars.\n- [x] Record each sighting.\n\n### Recording\n\n1. Mark the station.\n2. Add the count.\n\n" +
      "#### Station codes\n\nUse `L` for the lake.\n\n##### Example\n\n```text\nL,7\n```\n\n###### Archive\n\nCopy notes to the shared log.\n";
    for (const width of [1280, 412]) {
      const phone = width === 412;
      const { agent, id, repo, version } = await postFixture(
        base,
        "seed-doc-editor",
        { markdown },
      );
      const { context, page, errors } = await openPage(browser, {
        viewport: { width, height: 844 },
        touch: phone,
      });
      try {
        const edit = `${base}api/artifacts/${id}/edit`;
        const url = `${base}#agent=${agent}&artifact=${id}`;
        const body = page.getByRole("textbox", { name: "Doc text" });
        const tools = page.getByRole("toolbar", {
          name: "Markdown formatting",
        });
        const source = page.getByRole("button", {
          name: /^(Source|Formatted)$/,
        });
        const raw = page.getByRole("textbox", { name: "Markdown source" });
        async function replaceSource(value: string) {
          await raw.press("Control+a");
          await page.keyboard.insertText(value);
        }
        async function readSource() {
          await raw.press("Control+a");
          await raw.press("Control+c");
          return page.evaluate(() => navigator.clipboard.readText());
        }
        await context.grantPermissions(["clipboard-read", "clipboard-write"]);
        const status = page.locator(".doc-mode [role=status]");
        const disk = () => readFile(join(repo, "index.md"), "utf8");
        for (const [colorScheme, theme] of [
          ["light", "GitHub Light"],
          ["dark", "Material Dark"],
        ] as const) {
          const chosen = await page.request.post(`${base}api/settings/theme`, {
            data: { theme },
          });
          expect(chosen.ok()).toBeTrue();
          if (page.url() === url) await page.reload();
          else await page.goto(url);
          await page.getByRole("button", { name: "Edit", exact: true }).click();
          await body.waitFor();
          await browserExpect(
            page.getByRole("group", { name: "Doc mode" }),
          ).toHaveCount(0);
          await browserExpect(source).toHaveText("Source");
          const fold = body.getByRole("button", {
            name: "Collapse Spring survey",
          });
          if (phone) await expectHitCorners(fold);
          else await body.locator("h1").hover();
          await fold.click();
          await browserExpect(body.getByText("North shore")).toBeHidden();
          await body
            .getByRole("button", { name: "Expand Spring survey" })
            .click();
          await body.getByText("North shore").click();
          await browserExpect(
            body.getByRole("checkbox", { name: "Bring binoculars." }),
          ).not.toBeChecked();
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
          await screenshot(page, `docs-${width}-${colorScheme}`);
        }
        if (phone) {
          for (const button of await page
            .locator(".doc-mode button, .doc-tools :is(button,select):visible")
            .all())
            await expectHitCorners(button, { scroll: false });
          await body.locator("h1").click({ position: { x: 15, y: 15 } });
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
        }
        const task = body.getByRole("checkbox", { name: "Bring binoculars." });
        if (phone) await expectHitCorners(task);
        await task.click();
        await browserExpect(task).toBeChecked();
        await body.press("Control+s");
        await browserExpect(status).toHaveText("Saved");
        expect(await disk()).toBe(markdown.replace("[ ]", "[x]"));
        await body.press("Control+z");
        await browserExpect(task).not.toBeChecked();
        await body.press("Control+s");
        await browserExpect(status).toHaveText("Saved");
        expect(await disk()).toBe(markdown);
        await source.click();
        await browserExpect(source).toHaveText("Formatted");
        await browserExpect(raw.locator(".cm-line").first()).toHaveText(
          "# Spring survey",
        );
        await expectHitCorners(
          page.getByRole("button", { name: "Done", exact: true }),
          { scroll: false },
        );
        await screenshot(page, `source-${width}`);
        async function selectLine(line: Locator) {
          if (phone) {
            await line.tap();
            await page.keyboard.press("Home");
            await page.keyboard.press("Shift+End");
            return;
          }
          await line.scrollIntoViewIfNeeded();
          const box = (await line.boundingBox())!;
          const y = box.y + box.height / 2;
          await page.mouse.move(box.x + 1, y);
          await page.mouse.down();
          await page.mouse.move(box.x + box.width - 2, y, { steps: 12 });
          await page.mouse.up();
        }
        await selectLine(raw.getByText("North shore", { exact: true }));
        const comment = page.locator("#report-selection-comment");
        await browserExpect(comment).toBeHidden();
        const done = page.getByRole("button", { name: "Done", exact: true });
        const startEditing = page.getByRole("button", {
          name: "Edit",
          exact: true,
        });
        await done.click();
        const reader = page.locator(".report-doc:not(.doc-editing)");
        await reader
          .getByText("North shore", { exact: true })
          .click({ clickCount: 3 });
        await comment.fill("Check the shore");
        await startEditing.click();
        await page
          .getByRole("dialog", { name: "Discard your comment?" })
          .getByRole("button", { name: "Keep editing", exact: true })
          .click();
        await browserExpect(comment).toHaveValue("Check the shore");
        await page.locator(".report-comment-popover-submit").click();
        await browserExpect(comment).toBeHidden();
        await startEditing.click();
        await browserExpect
          .poll(() => commentHighlights(page))
          .toEqual(["North shore"]);
        await submitArtifactComments(page, phone ? "touch" : "mouse");
        await resolveArtifactComment(page, "North shore");
        await browserExpect.poll(() => commentHighlights(page)).toEqual([]);
        const quote = phone ? "Seven nests were active." : "Lake";
        await done.click();
        await reader.getByText(quote, { exact: true }).click({ clickCount: 3 });
        await comment.fill("Check the survey");
        await page.locator(".report-comment-popover-submit").click();
        await startEditing.click();
        await browserExpect
          .poll(() =>
            body.evaluate(
              (_root, cell) =>
                [
                  ...((globalThis as any).CSS.highlights.get(
                    "artifact-comment",
                  ) ?? []),
                ]
                  .filter((range: any) =>
                    range.startContainer.parentElement?.closest(cell),
                  )
                  .map((range: any) => range.toString()),
              phone ? "p" : "td",
            ),
          )
          .toEqual([quote]);
        await source.click();
        await browserExpect.poll(() => commentHighlights(page)).toEqual([]);
        await expectHitCorners(
          page.locator(".doc-source .code-status button"),
          {
            scroll: false,
          },
        );
        expect(await readSource()).toBe(markdown);
        await source.click();
        await submitArtifactComments(page, phone ? "touch" : "mouse");
        await resolveArtifactComment(page, quote);
        await body.getByText("North shore").click();
        await page.keyboard.press("End");
        await page.keyboard.type(" in ");
        await page.keyboard.press("Control+b");
        await page.keyboard.type("May");
        await page.keyboard.press("Control+b");
        await page.keyboard.type(" at ");
        if (!phone) await page.keyboard.press("Alt+F10");
        await tools.getByRole("button", { name: "Italic" }).click();
        const saved = page.waitForResponse(
          (r) => r.url() === edit && r.status() === 200,
        );
        await page.keyboard.type("dawn");
        await browserExpect(body.locator("strong")).toHaveText("May");
        await browserExpect(body.locator("em")).toHaveText("dawn");
        expect((await (await saved).json()).version).not.toBe(version);
        await browserExpect(status).toHaveText("Saved");
        const formatted = markdown.replace(
          "North shore",
          "North shore in **May** at *dawn*",
        );
        expect(await disk()).toBe(formatted);
        const methods = body.getByRole("link", { name: "Methods" });
        if (phone) await methods.tap();
        else await methods.click();
        await page.getByText("Two observers per station.").waitFor();
        await page.getByRole("button", { name: "Edit", exact: true }).click();
        await body.getByText("Two observers per station.").click();
        await page.keyboard.press("End");
        await page.keyboard.type(" Rain or shine.");
        await page.keyboard.press("Control+s");
        await browserExpect(status).toHaveText("Saved");
        expect(await readFile(join(repo, "methods.md"), "utf8")).toContain(
          "Rain or shine.",
        );
        await page.getByRole("link", { name: "Overview" }).click();
        await page.getByText("Seven nests were active.").waitFor();
        await page.getByRole("button", { name: "Edit", exact: true }).click();
        await body.getByText("Seven nests were active.").waitFor();
        if (phone) {
          expect(errors).toEqual([]);
          continue;
        }
        const revise = () => postFixture(base, "revise-doc", { agent });
        await writeFile(
          join(repo, "index.md"),
          formatted.replace("Seven nests", "Eight nests"),
        );
        await body.getByText("Spring survey").click();
        await page.keyboard.press("End");
        await page.keyboard.type(" results");
        await page.keyboard.press("Control+s");
        await browserExpect(status).toContainText(
          "The agent is editing this file",
        );
        await revise();
        await body.getByText("Eight nests were active.").waitFor();
        await browserExpect(status).toHaveText("Saved");
        expect(await disk()).toContain("Spring survey results");
        for (const conflict of [false, true]) {
          const release = Promise.withResolvers<void>();
          await page.route(
            edit,
            async (route) => {
              await release.promise;
              await route.continue();
            },
            { times: 1 },
          );
          try {
            await source.click();
            await replaceSource(
              (await readSource()).replace(
                conflict ? "North shore" : "May",
                conflict ? "East shore" : "June",
              ),
            );
            const sent = page.waitForRequest(edit);
            await raw.press("Control+s");
            await sent;
            if (!conflict)
              await replaceSource(
                (await readSource()).replace(
                  "Spring survey results",
                  "Spring results",
                ),
              );
            await revise();
            await browserExpect(status).toContainText(
              "A newer version is available",
            );
          } finally {
            release.resolve();
          }
          if (conflict) {
            await page
              .getByText("Both versions changed the same text.")
              .waitFor();
            const sides = page.locator(".doc-conflict .doc-side");
            await browserExpect(sides.locator("strong")).toHaveText([
              "June",
              "June",
            ]);
            await screenshot(page, "docs-conflict");
            await source.click();
            await browserExpect(sides.first().locator("pre")).toBeVisible();
            await source.click();
            await page.getByRole("button", { name: "Keep mine" }).click();
          } else await source.click();
          await browserExpect(status).toHaveText("Saved");
          await browserExpect(body).toContainText("Nine nests");
          await browserExpect(body).toContainText("June");
          await browserExpect(body).toContainText("Spring results");
        }
        expect(await disk()).toContain("East shore");
        const published = Promise.withResolvers<void>();
        const acknowledge = Promise.withResolvers<void>();
        await page.route(
          edit,
          async (route) => {
            const response = await route.fetch();
            published.resolve();
            await acknowledge.promise;
            await route.fulfill({ response });
          },
          { times: 1 },
        );
        try {
          await body.getByText("Nine nests were active.").click();
          await page.keyboard.press("End");
          await page.keyboard.type(" All counted.");
          await page.keyboard.press("Control+s");
          await published.promise;
          const observed = page.waitForResponse(
            async (response) =>
              response.url().startsWith(`${base}api/artifacts/${id}/file?`) &&
              (await response.text()).includes("South shore"),
          );
          await revise();
          await observed;
          await browserExpect(status).toContainText(
            "A newer version is available",
          );
        } finally {
          acknowledge.resolve();
        }
        await browserExpect(body).toContainText("South shore");
        await browserExpect(body).toContainText("All counted.");
        await page.route(edit, (route) => route.abort());
        await body.getByText("Nine nests were active.").click();
        await page.keyboard.press("End");
        await page.keyboard.type(" Confirmed.");
        await browserExpect(status).toContainText("Offline");
        await expectHitCorners(status, { scroll: false });
        await page.reload();
        await browserExpect(body).toContainText("Confirmed.");
        await browserExpect(status).toContainText("Offline");
        await page.unroute(edit);
        await body.press("Control+s");
        await browserExpect(status).toHaveText("Saved");
        expect(await disk()).toContain("Confirmed.");
        await body.getByText("Lake", { exact: true }).click();
        const row = body.getByRole("row", { name: /Lake/ });
        await browserExpect(row.getByRole("cell").last()).toHaveText("7");
        await revise();
        await browserExpect(row.getByRole("cell").last()).toHaveText("9");
        await page.keyboard.press("Home");
        await page.keyboard.press("Shift+End");
        await page.keyboard.type("Pond");
        await page.keyboard.press("Control+s");
        await browserExpect(status).toHaveText("Saved");
        expect(await disk()).toContain("Pond | 9");
        await source.click();
        const large = "Field notes ".repeat(11000);
        await context.route(edit, (route) => route.abort());
        await raw.press("Control+a");
        await page.keyboard.insertText(large);
        await browserExpect(status).toContainText("Save before leaving");
        await page.route(
          `${base}api/artifacts/${id}/file?*`,
          (route) => route.abort(),
          { times: 1 },
        );
        await page.getByRole("button", { name: "Refresh artifact" }).click();
        await page
          .getByText("Couldn’t load the latest version.", { exact: false })
          .waitFor();
        expect(await readSource()).toBe(large);
        await source.click();
        await body.getByText("Field notes", { exact: false }).first().waitFor();
        await page
          .getByRole("button", { name: "Version history", exact: true })
          .click();
        await page.getByRole("menuitemradio").nth(1).click();
        await page
          .getByRole("button", { name: "Discard", exact: true })
          .click();
        await browserExpect(body).not.toBeVisible();
        await page
          .getByRole("button", { name: "Version history", exact: true })
          .click();
        await page.getByRole("menuitemradio").first().click();
        await page.getByRole("button", { name: "Edit", exact: true }).click();
        await browserExpect(body).toContainText("Pond");
        expect(await disk()).toContain("Pond | 9");
        await body.getByText("Spring results").click();
        await page.keyboard.press("End");
        await page.keyboard.type(" reviewed");
        await browserExpect(status).toContainText("Offline");
        await context.setOffline(true);
        await page.goto("about:blank");
        await page.close();
        await context.setOffline(false);
        const reopened = await context.newPage();
        const tabErrors = captureErrors(reopened);
        await reopened.goto(url);
        const restored = reopened.getByRole("textbox", {
          name: "Doc text",
        });
        await browserExpect(restored).toContainText("Spring results reviewed");
        await reopened.getByText("Offline", { exact: false }).waitFor();
        expect(await disk()).not.toContain("Spring results reviewed");
        await context.unroute(edit);
        await restored.press("Control+s");
        await browserExpect(
          reopened.locator(".doc-mode [role=status]"),
        ).toHaveText("Saved");
        expect(await disk()).toContain("Spring results reviewed");
        for (const character of ["湖", '"']) {
          await reopened.goto("about:blank");
          const largeDoc = await postFixture(base, "seed-doc-editor", {
            markdown:
              "# Survey archive\n\n<!--" +
              (character.repeat(4096) + "\n\n").repeat(256) +
              "-->",
          });
          await reopened.goto(
            `${base}#agent=${largeDoc.agent}&artifact=${largeDoc.id}`,
          );
          await reopened
            .getByText("Read-only: this page is too large to edit", {
              exact: false,
            })
            .waitFor();
          await reopened
            .getByRole("heading", { name: "Survey archive" })
            .waitFor();
          await browserExpect(restored).toHaveCount(0);
        }
        expect(tabErrors).toEqual([]);
      } finally {
        await context.close();
      }
      expect(errors).toEqual([]);
    }
  },
  // Regression: #4151 Oversized agent revisions hid unsent drafts.
  async function test_recover_read_only_draft(browser, base) {
    const agent = "draft-large";
    const { context, url, id } = await offlineDraft(browser, base, agent);
    try {
      await postFixture(base, "publish-review-artifact", {
        agent,
        id,
        markdown:
          "# Agent archive\n\n<!--" +
          ("湖".repeat(4096) + "\n\n").repeat(256) +
          "-->",
      });
      const desktop = await context.newPage();
      await desktop.goto(url);
      await desktop.getByRole("heading", { name: "Agent archive" }).waitFor();
      const recovery = desktop.getByRole("textbox", { name: "Unsent draft" });
      await browserExpect(recovery).toHaveValue(unsent);
      await browserExpect(recovery).not.toBeEditable();
      await screenshot(desktop, "docs-recovery-1280");
      await desktop.close();
      const tab = await context.newPage();
      await tab.setViewportSize({ width: 412, height: 844 });
      await tab.goto(url);
      const draft = tab.getByRole("textbox", { name: "Unsent draft" });
      await browserExpect(draft).toHaveValue(unsent);
      await screenshot(tab, "docs-recovery-412");
      await context.grantPermissions(["clipboard-read"]);
      await tab.getByRole("button", { name: "Copy draft" }).click();
      expect(await tab.evaluate(() => navigator.clipboard.readText())).toBe(
        unsent,
      );
      const downloading = tab.waitForEvent("download");
      await tab.getByText("Download draft", { exact: true }).click();
      expect(await readFile(await (await downloading).path(), "utf8")).toBe(
        unsent,
      );
      await tab.reload();
      await browserExpect(draft).toHaveValue(unsent);
      await tab.getByRole("button", { name: "Discard draft" }).click();
      await tab.getByRole("button", { name: "Discard", exact: true }).click();
      await browserExpect(draft).toHaveCount(0);
      await tab.reload();
      await tab.getByRole("heading", { name: "Agent archive" }).waitFor();
      await browserExpect(draft).toHaveCount(0);
    } finally {
      await context.close();
    }
  },
  // Regression: #4151 Visiting other conversations evicted offline Artifact drafts.
  async function test_retain_offline_draft(browser, base) {
    const { context, url } = await offlineDraft(browser, base, "draft-retain");
    try {
      const { ids } = await postFixture(base, "seed-conversations", {
        count: 210,
      });
      expect(
        (
          await context.request.post(`${base}api/sidebar/tags`, {
            data: { ids, set: { archived: null } },
          })
        ).ok(),
      ).toBeTrue();
      const other = await context.newPage();
      for (const [index, id] of ids.entries()) {
        await other.goto(`${base}#agent=${id}`);
        await browserExpect(other.locator("#conv-title")).toHaveText(
          `Seeded conversation ${index}`,
        );
        await other.locator('.rail-btn[data-pane="tips"]').click();
        await other.locator("#pane-title-tips").waitFor();
      }
      await other.close();
      const reopened = await context.newPage();
      await reopened.goto(url);
      await browserExpect(
        reopened.getByRole("textbox", { name: "Doc text" }),
      ).toContainText("Three nests counted offline.");
    } finally {
      await context.close();
    }
  },
];
if (import.meta.main) await runBrowserTests([["docs-editor", tests]]);
