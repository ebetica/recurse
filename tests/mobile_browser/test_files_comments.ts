import { expect } from "bun:test";
import { openPhonePane } from "./pane_layout";
import type { Locator } from "playwright";
import { expect as browserExpect } from "playwright/test";
import {
  postFixture,
  runBrowserTests,
  type BrowserTest,
  openPage,
  screenshot,
} from "./harness";
import { waitForLayout } from "./app_page";
import { expectHitCorners } from "./page_checks";
import { dispatchArtifactSelection } from "./artifact_support";
import {
  filesSurface,
  showFilesList,
  openListedFile,
  closeImageTab,
  type Fixture,
} from "./files_support";

async function expectPinnedReviewed(
  pane: Locator,
  width: number,
  shot: string,
) {
  const mobile = width < 700;
  const reviewed = pane.getByRole("button", { name: "Reviewed", exact: true });
  const scroller = mobile ? pane : pane.locator(".pane-body");
  await reviewed.waitFor();
  await browserExpect(
    pane.getByRole("button", { name: "Edit", exact: true }),
  ).toHaveCount(0);
  await expectHitCorners(reviewed, { scroll: false });
  const relativePosition = () =>
    reviewed.evaluate((button, mobile) => {
      const viewport = button.closest(mobile ? ".pane-col" : ".pane-body")!;
      const bounds = viewport.getBoundingClientRect();
      const rect = button.getBoundingClientRect();
      return {
        right: Math.round(bounds.right - rect.right),
        bottom: Math.round(bounds.bottom - rect.bottom),
      };
    }, mobile);
  const start = await relativePosition();
  expect(start.right).toBeGreaterThan(0);
  expect(start.right).toBeLessThan(32);
  expect(start.bottom).toBeGreaterThan(0);
  expect(start.bottom).toBeLessThan(32);
  const page = pane.page();
  await screenshot(page, shot);
  const view = (await scroller.boundingBox())!;
  await page.mouse.move(view.x + view.width / 2, view.y + view.height / 2);
  await page.mouse.wheel(0, await scroller.evaluate((el) => el.scrollHeight));
  const last = pane.getByText("End of the plan.", { exact: true });
  await browserExpect(last).toBeInViewport({ ratio: 1 });
  await expectHitCorners(reviewed, { scroll: false });
  const end = await relativePosition();
  expect(end.right).toBe(start.right);
  expect(Math.abs(end.bottom - start.bottom)).toBeLessThanOrEqual(1);
  const { y, height } = (await last.boundingBox())!;
  expect(y + height).toBeLessThan((await reviewed.boundingBox())!.y);
  return reviewed;
}

async function commentNearReviewed(pane: Locator, reviewed: Locator) {
  const page = pane.page();
  const heading = pane.getByRole("heading", {
    name: "Milestone 26",
    exact: true,
  });
  const textBounds = () =>
    heading.evaluate((el) => {
      const range = document.createRange();
      range.selectNodeContents(el.lastChild!);
      const { left, right, top, bottom } = range.getBoundingClientRect();
      return { left, right, top, bottom };
    });
  const text = await textBounds();
  const y = (text.top + text.bottom) / 2;
  await page.mouse.move(text.left + 1, y);
  await page.mouse.down();
  await page.mouse.move(text.right - 1, y, { steps: 8 });
  await page.mouse.up();
  const composer = page.locator(".report-comment-popover");
  await composer.waitFor();
  const editor = (await composer.boundingBox())!;
  const target = page.viewportSize()!.height - editor.height - 24;
  await page.mouse.move(text.left + 1, y);
  await page.mouse.wheel(0, Math.round(text.bottom - target));
  await browserExpect
    .poll(async () => Math.abs((await textBounds()).bottom - target))
    .toBeLessThan(2);
  await expectHitCorners(reviewed, { scroll: false });
  return composer;
}

async function expectOneBar(pane: Locator, reviewed: Locator, shot: string) {
  const bar = pane.locator(".doc-review-actions");
  await bar.locator(".report-sendbar.on").waitFor();
  await pane
    .page()
    .locator(".report-comment-popover")
    .waitFor({ state: "hidden" });
  expect(await bar.locator(".doc-reviewed").count()).toBe(1);
  await screenshot(pane.page(), shot);
  await expectHitCorners(reviewed, { scroll: false });
  const middles = await bar.evaluate((el) =>
    [...el.querySelectorAll(".report-sendbar-label, button")]
      .filter((item) => item.getClientRects().length)
      .map((item) => {
        const { left, right, top, bottom } = item.getBoundingClientRect();
        const middle = (top + bottom) / 2;
        const hit = document.elementFromPoint((left + right) / 2, middle);
        return item.contains(hit) ? middle : NaN;
      }),
  );
  expect(Math.max(...middles) - Math.min(...middles)).toBeLessThan(2);
}

export const tests: BrowserTest[] = [
  // Feature: #2666 selected text in a Files text preview stages Artifact-style comments; #3365 desktop drags stay in their starting window without breaking comment anchors.
  async function test_text_file_selection_comments(browser, base) {
    const fixture = (await postFixture(base, "seed-files-pane")) as Fixture;
    for (const width of [1280, 412]) {
      const mobile = width === 412;
      const { context, page, errors } = await openPage(browser, {
        viewport: { width, height: 844 },
        touch: mobile,
      });
      await page.goto(`${base}#agent=${fixture.demo}`, {
        waitUntil: "domcontentloaded",
      });
      if (mobile) {
        const menu = page.locator('.pane-menu-item[data-pane="files"]');
        await page.waitForFunction(
          `(/Files \\(\\d+\\)/).test(document.querySelector('.pane-menu-item[data-pane="files"]')?.textContent || '')`,
        );
        const more = page.locator("#pane-fab");
        expect(await more.getAttribute("aria-label")).toBe("More actions");
        expect(await more.getAttribute("title")).toBe("More actions");
        expect(await more.locator(".badge").count()).toBe(0);
        await more.click();
        expect(await menu.innerText()).toMatch(/Files \(\d+\)/);
        await menu.click();
      } else {
        await page
          .locator("#input")
          .fill("Reply only Window selection stays in Chat.");
        await page.locator("#input").press("Enter");
        await page
          .locator(".msg.assistant .content", {
            hasText: "Window selection stays in Chat.",
          })
          .waitFor();
        await page.locator('.rail-btn[data-pane="files"]').click();
      }
      let pane = filesSurface(page);
      await openListedFile(page, "browser-notes.txt");
      const text = pane.locator(".files-detail pre", {
        hasText: "bounded browser text preview",
      });
      await text.waitFor();
      if (!mobile) {
        await page.locator(".pane-col.file-tab:visible .pane-body").focus();
        await page.keyboard.press("w");
        await page.keyboard.press("l");
        await waitForLayout(page);
        const reply = page.locator(".msg.assistant .content p", {
          hasText: "Window selection stays in Chat.",
        });
        const chat = (await reply.boundingBox())!;
        const file = (await text.boundingBox())!;
        await page.mouse.move(chat.x + 1, chat.y + chat.height / 2);
        await page.mouse.down();
        await page.mouse.move(
          file.x + file.width - 2,
          file.y + file.height / 2,
          { steps: 20 },
        );
        await page.mouse.up();
        const selected = await page.evaluate(() =>
          String((globalThis as any).getSelection()).trim(),
        );
        expect(selected).not.toBe("");
        expect(
          await page.locator('.dock-panel[data-dock-panel="chat"]').innerText(),
        ).toContain(selected);
        expect(selected).not.toContain("bounded browser text preview");
        await page.keyboard.down("Shift");
        await page.mouse.move(file.x + 1, file.y + file.height / 2);
        await page.mouse.down();
        await page.mouse.move(
          file.x + file.width - 2,
          file.y + file.height / 2,
          { steps: 8 },
        );
        await page.mouse.up();
        await page.keyboard.up("Shift");
        const shifted = await text.evaluate((pre: any) => {
          const selection = pre.ownerDocument.getSelection();
          const range = selection.getRangeAt(0);
          const root = pre.closest(".dock-panel");
          return {
            text: selection.toString(),
            inside:
              root.contains(range.startContainer) &&
              root.contains(range.endContainer),
          };
        });
        expect(shifted.inside).toBe(true);
        expect(shifted.text).toContain("bounded browser text preview");
        expect(shifted.text).not.toContain("Window selection stays in Chat.");
        await page.evaluate(() =>
          (globalThis as any).getSelection().removeAllRanges(),
        );
        const tab = (await page
          .locator('.dv-tab[data-dock-panel="chat"] .dv-default-tab-content')
          .boundingBox())!;
        await page.mouse.move(tab.x + tab.width / 2, tab.y + tab.height / 2);
        await page.mouse.down();
        await page.mouse.move(
          chat.x + chat.width / 2,
          chat.y + chat.height / 2,
          { steps: 12 },
        );
        await page.mouse.up();
        expect(
          await page.evaluate(() => String((globalThis as any).getSelection())),
        ).toBe("");
        await page.mouse.move(file.x + 2, file.y + file.height / 2);
        await page.mouse.down();
        await page.mouse.move(file.x + 60, file.y + file.height / 2, {
          steps: 4,
        });
        const composer = page.locator("#input");
        await composer.fill("Window editor remains editable");
        await composer.press("Control+A");
        await page.keyboard.insertText("Replaced draft");
        expect(await composer.inputValue()).toBe("Replaced draft");
        await composer.fill("");
        await page.mouse.up();
        const heading = page.locator(".tree-section-toggle").first();
        await heading.selectText();
        expect(
          await page.evaluate(() =>
            String((globalThis as any).getSelection()).trim(),
          ),
        ).toBe(
          (
            await heading
              .locator(".tree-section-title, .tree-section-count")
              .allInnerTexts()
          ).join("\n"),
        );
      }
      if (mobile) await dispatchArtifactSelection(page, "touch", "bounded");
      else {
        const range = await text.evaluate((pre: any) => {
          const node = pre.ownerDocument.createTreeWalker(pre, 4).nextNode();
          const range = pre.ownerDocument.createRange();
          const start = node.textContent.lastIndexOf("bounded");
          range.setStart(node, start);
          range.setEnd(node, start + "bounded".length);
          const rect = range.getBoundingClientRect();
          return {
            left: rect.left,
            right: rect.right,
            y: (rect.top + rect.bottom) / 2,
          };
        });
        await page.mouse.move(range.left + 1, range.y);
        await page.mouse.down();
        await page.mouse.move(range.right - 1, range.y, { steps: 8 });
        await page.mouse.up();
      }
      const popover = page.locator(".report-comment-popover");
      await popover.waitFor();
      await popover.locator("textarea").fill(`Explain this at ${width}`);
      await popover.getByRole("button", { name: "Comment" }).click();
      const card = pane.locator(".report-comment");
      await card.waitFor();
      expect(await card.locator("blockquote").textContent()).toBe("bounded");
      expect(await pane.locator("mark.report-cmark").textContent()).toBe(
        "bounded",
      );
      await screenshot(page, `files-text-comment-${width}`);
      let originalTabId: string | null = null;
      let longLine: string | undefined;
      if (!mobile) {
        originalTabId = await page
          .locator(".pane-col.file-tab")
          .filter({
            has: page.getByRole("article", {
              name: "browser-notes.txt",
              exact: true,
            }),
          })
          .getAttribute("data-pane");
        longLine = (await text.textContent())!.split("\n")[2]!;
        await dispatchArtifactSelection(page, "mouse", longLine, text);
        await popover.locator("textarea").fill("Explain this whole line");
        await popover.getByRole("button", { name: "Comment" }).click();
        await showFilesList(page);
        await openListedFile(page, "browser-image.png");
        await closeImageTab(page);

        pane = page.locator(`.pane-col[data-pane="${originalTabId}"]`);
        await browserExpect(pane.locator("mark.report-cmark")).toHaveText([
          "bounded",
          longLine,
        ]);
      }
      const delivered = page.waitForRequest((request) =>
        request.url().endsWith(`/api/conversations/${fixture.demo}/deliver`),
      );
      await pane.getByRole("button", { name: "Submit comments" }).click();
      const content = (await delivered).postDataJSON().content as string;
      const [heading, ...notes] = content.split("\n\n");
      expect(heading).toMatch(
        /^Comments on file "browser-notes\.txt" \(id: [^)\s]+\):$/,
      );
      const location = mobile ? "line 1, chars 0-7" : "line 2, chars 29-36";
      const expectedNotes = [
        `- ${location}:\n> bounded\nExplain this at ${width}`,
      ];
      if (longLine)
        expectedNotes.push(
          `- line 3, chars 43-${43 + longLine.length}:\n> ${longLine.slice(0, 600)}\nExplain this whole line`,
        );
      expect(notes).toEqual(expectedNotes);
      if (!mobile) {
        await showFilesList(page);
        await openListedFile(page, "browser-notes.txt");
        pane = page.locator(".pane-col.file-tab:visible");
      }
      await browserExpect(pane.locator(".report-comment")).toHaveCount(0);
      await browserExpect(pane.locator("mark.report-cmark")).toHaveCount(0);
      expect(errors).toEqual([]);
      await context.close();
    }
    const { demo } = await postFixture(base, "seed-published-diff");
    const { context, page, errors } = await openPage(browser, {
      viewport: { width: 1280, height: 844 },
    });
    await page.goto(`${base}#agent=${demo}`, {
      waitUntil: "domcontentloaded",
    });
    await page
      .getByRole("button", { name: "Open review.diff in Files" })
      .click();
    await filesSurface(page)
      .locator(".files-detail .files-diff .diff-row.add")
      .first()
      .waitFor();
    await dispatchArtifactSelection(page, "mouse", "++ new");
    const popover = page.locator(".report-comment-popover");
    await popover.locator("textarea").fill("Why add this?");
    await popover.getByRole("button", { name: "Comment" }).click();
    expect(
      await page.locator(".files-detail mark.report-cmark").textContent(),
    ).toBe("++ new");
    for (const [name, marks] of [
      ["review.patch", 0],
      ["review.diff", 1],
    ] as const) {
      await showFilesList(page);
      await openListedFile(page, name);
      await filesSurface(page)
        .locator(".files-detail .files-diff .diff-row.add")
        .first()
        .waitFor();
      await page.waitForFunction(
        ([detail, marks]: any) =>
          detail.querySelectorAll("mark.report-cmark").length === marks,
        [
          await filesSurface(page).locator(".files-detail").elementHandle(),
          marks,
        ],
      );
    }
    expect(await page.locator(".report-comment blockquote").textContent()).toBe(
      "++ new",
    );
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    await page.route(`**/api/conversations/${demo}/deliver`, async (route) => {
      await held;
      await route.continue();
    });
    const delivered = page.waitForResponse((response) =>
      response.url().endsWith(`/api/conversations/${demo}/deliver`),
    );
    const origin = (await page
      .locator(".pane-col.file-tab:visible")
      .getAttribute("data-pane"))!;
    await page.getByRole("button", { name: "Submit comments" }).click();
    await page.locator("[data-comment-send]").getByRole("status").waitFor();
    await page
      .locator(`.pane-col[data-pane="${origin}"] .report-bar`)
      .waitFor({ state: "hidden" });
    release();
    expect((await delivered).ok()).toBeTrue();
    expect(errors).toEqual([]);
    await context.close();
  },
  // Regression: #2693 Files touch taps need a hint and holds need visible feedback without breaking navigation.
  async function test_files_touch_scroll_pinch_and_pan(browser, base) {
    const { demo } = await postFixture(base, "seed-published-pdf");
    const { context, page, errors } = await openPage(browser, {
      viewport: { width: 412, height: 844 },
      touch: true,
    });
    try {
      await page.goto(`${base}#agent=${demo}`);
      await page.getByRole("button", { name: "Open long.pdf in Files" }).tap();
      const pane = filesSurface(page);
      const detail = pane.locator(".files-detail");
      const touch = await context.newCDPSession(page);
      const drag = async (x: number, y: number, dx: number, dy: number) => {
        await touch.send("Input.dispatchTouchEvent", {
          type: "touchStart",
          touchPoints: [{ x, y }],
        });
        for (let step = 1; step <= 10; step++)
          await touch.send("Input.dispatchTouchEvent", {
            type: "touchMove",
            touchPoints: [{ x: x + (dx * step) / 10, y: y + (dy * step) / 10 }],
          });
        await touch.send("Input.dispatchTouchEvent", {
          type: "touchEnd",
          touchPoints: [],
        });
      };
      await page.evaluate(
        `document.addEventListener('touchstart', event => window.__filesGestureTargets?.push(!!event.target.closest('.report-box-frame')));`,
      );
      for (const kind of ["pdf", "image"]) {
        if (kind === "image") {
          const printer = await browser.newPage({
            viewport: { width: 400, height: 1400 },
          });
          await printer.setContent(
            '<body style="margin:0;background:linear-gradient(red,blue);height:1400px"><h1>Scrollable image</h1></body>',
          );
          const buffer = await printer.screenshot();
          await printer.close();
          await page.locator("#file-input").setInputFiles({
            name: "scrollable.png",
            mimeType: "image/png",
            buffer,
          });
          await page
            .locator('.attach-chip img[alt="scrollable.png"]')
            .waitFor({ state: "attached" });
          await pane.getByRole("button", { name: "All files" }).tap();
          await pane
            .getByRole("button", { name: "Open scrollable.png", exact: true })
            .tap();
          await page.waitForFunction(
            "document.querySelector('.files-detail img')?.naturalHeight === 1400",
          );
        } else {
          await pane
            .locator('.files-pdf-page[data-drawn="true"]')
            .first()
            .waitFor();
        }
        const surface =
          kind === "image" ? page.locator(".pane-col.file-tab:visible") : pane;
        const frame = surface.locator(".report-box-frame").first();
        const scroll = await frame.evaluateHandle((element) => {
          for (let at: any = element.parentElement; at; at = at.parentElement)
            if (
              at.scrollHeight > at.clientHeight &&
              /auto|scroll/.test(
                (globalThis as any).getComputedStyle(at).overflowY,
              )
            )
              return at;
          if (element.closest(".image-zoom-viewport"))
            return element.closest(".pane-body");
          throw Error("No real Files scroll container");
        });
        const tap = (await frame.boundingBox())!;
        const at = {
          x: tap.x + tap.width / 2,
          y: Math.min(tap.y + tap.height / 2, 500),
        };
        await page.touchscreen.tap(at.x, at.y);
        await surface.locator(".files-box-hint").waitFor();
        expect(await surface.locator("mark.report-cbox").count()).toBe(0);
        await screenshot(page, `files-${kind}-tap-hint`);
        await surface.locator(".files-box-hint").waitFor({ state: "detached" });
        await page.mouse.click(at.x, at.y);
        expect(await surface.locator(".files-box-hint").count()).toBe(0);
        await page.evaluate(
          `document.addEventListener('pointerdown', event => window.__filesHoldPointer = event.pointerId, { once: true });`,
        );
        await touch.send("Input.dispatchTouchEvent", {
          type: "touchStart",
          touchPoints: [at],
        });
        const start = frame.locator("mark.files-box-start");
        await start.waitFor();
        const startBox = (await start.boundingBox())!;
        expect(startBox.width).toBeGreaterThanOrEqual(16);
        expect(startBox.height).toBeGreaterThanOrEqual(16);
        expect(
          await frame.evaluate((element) =>
            element.hasPointerCapture((globalThis as any).__filesHoldPointer),
          ),
        ).toBeTrue();
        await screenshot(page, `files-${kind}-hold-start`);
        await touch.send("Input.dispatchTouchEvent", {
          type: "touchEnd",
          touchPoints: [],
        });
        expect(await surface.locator("mark.report-cbox").count()).toBe(0);
        if (kind === "image") {
          const fitted = (await frame.boundingBox())!;
          expect(fitted.y + fitted.height).toBeLessThanOrEqual(844);
          expect(await page.evaluate<number>("visualViewport.scale")).toBe(1);
          await scroll.dispose();
          continue;
        }
        const before = await scroll.evaluate(
          (element: any) => element.scrollTop,
        );
        const box = (await frame.boundingBox())!;
        const x = box.x + box.width / 2;
        const y = Math.min(box.y + box.height / 2, 650);
        const name = await detail.getAttribute("aria-label");
        await page.evaluate("window.__filesGestureTargets = []");
        const scrolled = scroll.evaluate(
          (element: any) =>
            new Promise((done) =>
              element.addEventListener("scrollend", done, { once: true }),
            ),
        );
        await drag(x, y, 0, -180);
        await scrolled;
        expect(
          await scroll.evaluate((element: any) => element.scrollTop),
        ).toBeGreaterThan(before + 50);
        expect(await detail.getAttribute("aria-label")).toBe(name);
        expect(await surface.locator("mark.report-cbox").count()).toBe(0);
        await screenshot(page, `files-${kind}-touch-scroll`);
        const zoomed = page.evaluate(
          "new Promise((done) => visualViewport.addEventListener('scrollend', done, { once: true }))",
        );
        await touch.send("Input.dispatchTouchEvent", {
          type: "touchStart",
          touchPoints: [
            { x: 166, y: 420, id: 1 },
            { x: 246, y: 420, id: 2 },
          ],
        });
        for (let step = 1; step <= 10; step++)
          await touch.send("Input.dispatchTouchEvent", {
            type: "touchMove",
            touchPoints: [
              { x: 166 - step * 8, y: 420, id: 1 },
              { x: 246 + step * 8, y: 420, id: 2 },
            ],
          });
        await touch.send("Input.dispatchTouchEvent", {
          type: "touchEnd",
          touchPoints: [],
        });
        await zoomed;
        expect(
          await page.evaluate<number>("visualViewport.scale"),
        ).toBeGreaterThan(1.5);
        expect(await surface.locator("mark.report-cbox").count()).toBe(0);
        const { left, top } = await page.evaluate<{
          left: number;
          top: number;
        }>(
          "({ left: visualViewport.offsetLeft, top: visualViewport.offsetTop })",
        );
        const panY = await page.evaluate(
          ({ left, top }) => {
            const onPage = (x: number, y: number) =>
              !!(globalThis as any).document
                .elementFromPoint(left + x, top + y)
                ?.closest(".report-box-frame");
            for (let offset = 0; offset < 400; offset += 4)
              for (const y of [420 - offset, 420 + offset])
                if (onPage(280, y) && onPage(180, y)) return y;
            throw Error("No page under the pan path");
          },
          { left, top },
        );
        await drag(280, panY, -100, 0);
        await page.waitForFunction(
          (left) => (globalThis as any).visualViewport.offsetLeft > left + 20,
          left,
        );
        expect(await detail.getAttribute("aria-label")).toBe(name);
        expect(
          await page.evaluate<boolean[]>("window.__filesGestureTargets"),
        ).toEqual([true, true, true, true]);
        expect(await surface.locator("mark.report-cbox").count()).toBe(0);
        expect(
          await page.locator(".report-comment-popover:visible").count(),
        ).toBe(0);
        await screenshot(page, `files-${kind}-pinch-pan`);
        await touch.send("Emulation.setPageScaleFactor", {
          pageScaleFactor: 1,
        });
        await page.waitForFunction("visualViewport.scale <= 1.01");
        await scroll.dispose();
      }
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  },
  // Feature: #2667 a box drawn on a Files image or PDF page stages an Artifact-style comment.
  async function test_box_comments_on_images_and_pdf_pages(browser, base) {
    const fixture = (await postFixture(base, "seed-files-pane")) as Fixture;
    const desktop = await openPage(browser, {
      viewport: { width: 1280, height: 844 },
    });
    let { page, errors } = desktop;
    await page.goto(`${base}#agent=${fixture.demo}`, {
      waitUntil: "domcontentloaded",
    });
    await page.locator('.rail-btn[data-pane="files"]').click();
    let pane = filesSurface(page);
    await openListedFile(page, "browser-image.png");
    pane = page.locator(".pane-col.file-tab:visible");
    const drawImageBox = async () => {
      await page.waitForFunction(
        "document.querySelector('.files-detail img')?.naturalWidth > 0",
      );
      const image = (await pane.locator(".files-image-frame").boundingBox())!;
      await page.mouse.move(
        image.x + image.width * 0.2,
        image.y + image.height * 0.25,
      );
      await page.keyboard.down("Control");
      await page.mouse.down();
      await page.mouse.move(
        image.x + image.width * 0.6,
        image.y + image.height * 0.75,
        { steps: 8 },
      );
      await page.mouse.up();
      await page.keyboard.up("Control");
    };
    await drawImageBox();
    let popover = page.locator(".report-comment-popover");
    await popover.waitFor();
    await popover.locator("textarea").fill("Unsent draft");
    await page.keyboard.press("Escape");
    await popover.waitFor({ state: "hidden" });
    expect(await pane.locator(".report-comment-input").inputValue()).toBe(
      "Unsent draft",
    );
    await closeImageTab(page);
    await openListedFile(page, "browser-image.png");
    pane = page.locator(".pane-col.file-tab:visible");
    await pane
      .locator('.files-detail[aria-label="browser-image.png"]')
      .waitFor();
    await pane.locator(".report-sendbar-count").click();
    expect(await pane.locator(".report-comment-input").inputValue()).toBe(
      "Unsent draft",
    );
    await pane.locator(".report-comment-del").click();
    await browserExpect(pane.locator("mark.report-cbox")).toHaveCount(0);
    await drawImageBox();
    await popover.waitFor();
    await popover.locator("textarea").fill("Crop this");
    await popover.getByRole("button", { name: "Comment" }).click();
    expect(await pane.locator(".report-comment blockquote").textContent()).toBe(
      "Box on image",
    );
    await pane
      .getByRole("button", { name: "Exit fullscreen", exact: true })
      .click();
    await page.locator(`.agent[data-id="${fixture.empty}"]`).click();
    await browserExpect(page).toHaveURL(`${base}#agent=${fixture.empty}`);
    await page.goBack();
    await browserExpect(page).toHaveURL(`${base}#agent=${fixture.demo}`);
    await pane.locator(".files-image-frame mark.report-cbox").waitFor();
    await browserExpect(pane.locator(".report-comment-input")).toHaveValue(
      "Crop this",
    );
    await drawImageBox();
    await popover.locator("textarea").fill("Another region");
    await popover.getByRole("button", { name: "Comment" }).click();
    await page.route(`${base}api/attachments`, (route) =>
      route.request().postData()?.includes("browser-image-box-2.jpg")
        ? route.fulfill({ status: 503, json: { error: "Upload unavailable" } })
        : route.continue(),
    );
    const cleanup = page.waitForResponse(
      (response) =>
        response.request().method() === "DELETE" &&
        response.url().includes("/attachment-crops/"),
    );
    const natural = await pane
      .locator(".files-detail img")
      .evaluate((image: any) => ({
        width: image.naturalWidth,
        height: image.naturalHeight,
      }));
    let delivered = page.waitForRequest((request) =>
      request.url().endsWith(`/api/conversations/${fixture.demo}/deliver`),
    );
    await pane.getByRole("button", { name: "Submit comments" }).click();
    const failure = page.locator("[data-comment-send]").getByRole("alert");
    await failure.getByRole("button", { name: "Send without images" }).click();
    let content = (await delivered).postDataJSON().content as string;
    expect((await cleanup).ok()).toBeTrue();
    expect(content).toStartWith('Comments on file "browser-image.png" (id: ');
    expect(content).toContain(":\nCrop this");
    const coordinates = /box 1, x=(\d+) y=(\d+) w=(\d+) h=(\d+) px/.exec(
      content,
    )!;
    for (const [index, expected] of [
      natural.width * 0.2,
      natural.height * 0.25,
      natural.width * 0.4,
      natural.height * 0.5,
    ].entries())
      expect(
        Math.abs(Number(coordinates[index + 1]) - expected),
      ).toBeLessThanOrEqual(1);
    expect(content).toContain(
      `px in the ${natural.width}×${natural.height} original (x,y = top-left)`,
    );
    expect(content).not.toContain("![browser-image-box-1.jpg](");
    expect(errors).toEqual([]);
    await desktop.context.close();

    const { demo } = await postFixture(base, "seed-published-pdf");
    const phone = await openPage(browser, {
      viewport: { width: 412, height: 844 },
      touch: true,
    });
    ({ page, errors } = phone);
    await page.goto(`${base}#agent=${demo}`, {
      waitUntil: "domcontentloaded",
    });
    await page.getByRole("button", { name: "Open slides.pdf in Files" }).tap();
    pane = filesSurface(page);
    const frame = pane.locator('.files-pdf-frame[data-page="2"]');
    await frame.scrollIntoViewIfNeeded();
    const position = await pane.locator(".files-position").textContent();
    const box = (await frame.boundingBox())!;
    const touch = await phone.context.newCDPSession(page);
    const at = (x: number, y: number) => [
      { x: box.x + box.width * x, y: box.y + box.height * y },
    ];
    await touch.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: at(0.1, 0.2),
    });
    await frame.locator("mark.report-cbox").waitFor({ state: "attached" });
    for (let step = 1; step <= 10; step++)
      await touch.send("Input.dispatchTouchEvent", {
        type: "touchMove",
        touchPoints: at(0.1 + step * 0.06, 0.2 + step * 0.03),
      });
    await touch.send("Input.dispatchTouchEvent", {
      type: "touchEnd",
      touchPoints: [],
    });
    popover = page.locator(".report-comment-popover");
    await popover.waitFor();
    expect(await pane.locator(".files-position").textContent()).toBe(position);
    await popover.locator("textarea").fill("Label this");
    await popover.getByRole("button", { name: "Comment" }).tap();
    expect(await pane.locator(".report-comment blockquote").textContent()).toBe(
      "Box on page 2",
    );
    await screenshot(page, `files-box-comment-412`);
    delivered = page.waitForRequest((request) =>
      request.url().endsWith(`/api/conversations/${demo}/deliver`),
    );
    await pane.getByRole("button", { name: "Submit comments" }).tap();
    content = (await delivered).postDataJSON().content as string;
    expect(content).toStartWith('Comments on file "slides.pdf" (id: ');
    expect(content).toContain(
      "- box 1 (page 2), x=0.10 y=0.20 w=0.60 h=0.30 (fractions of width and height; x,y = top-left), attached as slides-box-1.jpg:",
    );
    expect(content).toContain("Label this");
    expect(content).toContain("![slides-box-1.jpg](");
    const cropUrl = /!\[slides-box-1\.jpg\]\(([^)]+)\)/.exec(content)![1]!;
    const crop = await page.evaluate(async (url) => {
      const image = new (globalThis as any).Image();
      image.src = /^\/api\/conversations\/[^/]+\/attachments\/[^/]+$/.test(url)
        ? `${url}/preview`
        : url;
      await image.decode();
      return { width: image.naturalWidth, height: image.naturalHeight };
    }, cropUrl);
    expect(Math.abs(crop.width - 360)).toBeLessThanOrEqual(2);
    expect(Math.abs(crop.height - 120)).toBeLessThanOrEqual(2);
    expect(content).not.toContain("box x=");
    await pane.locator("mark.report-cbox").waitFor({ state: "detached" });
    expect(errors).toEqual([]);
    await phone.context.close();
  },
  // Regression: #4207 a publish dropped Edit mid-press; #4167 same-second publishes compared the wrong Doc; #3699 refresh lost comment drafts; #3380 review highlights changes.
  async function test_markdown_changes_since_reviewed(browser, base) {
    const agent = "files-document-review";
    const sections = Array.from(
      { length: 28 },
      (_, index) =>
        `\n\n### Milestone ${index + 1}\n\nReview the notes with the team and agree on what to do next.`,
    ).join("");
    const plan = (count: string, extra = "") =>
      `# Plan\n\nThere are ${count} decisions left.\n\nKeep this paragraph as it is.\n${extra}${sections}\n\nEnd of the plan.`;
    await postFixture(base, "publish-document-review", {
      agent,
      text: plan("three"),
    });
    for (const [width, count, note] of [
      [1280, "two", "A note for the wide screen."],
      [412, "one", "One more line for phones."],
    ] as const) {
      const mobile = width === 412;
      const { context, page, errors } = await openPage(browser, {
        viewport: { width, height: 844 },
        touch: mobile,
      });
      await page.goto(`${base}#agent=${agent}`, {
        waitUntil: "domcontentloaded",
      });
      if (mobile) {
        const menu = page.locator('.pane-menu-item[data-pane="files"]');
        await menu.waitFor({ state: "attached" });
        await page.locator("#pane-fab").click();
        await menu.click();
      } else await page.locator('.rail-btn[data-pane="files"]').click();
      const pane = filesSurface(page);
      const doc = pane.locator(".files-markdown");
      await openListedFile(page, "plan.md");
      await doc.locator("p", { hasText: "Keep this paragraph" }).waitFor();
      expect(await pane.locator(".doc-changes").count()).toBe(0);
      await postFixture(base, "publish-document-review", {
        agent,
        text: plan(count, `\n${note}\n`),
      });
      if (!mobile) {
        await showFilesList(page);
        await pane
          .locator('.files-card[aria-label="plan.md"]', {
            hasText: "2 versions",
          })
          .waitFor();
        await openListedFile(page, "plan.md");
      }
      await doc.locator("p.doc-diff-added", { hasText: note }).waitFor();
      expect(await doc.locator("ins.doc-diff-added").allTextContents()).toEqual(
        [count],
      );
      expect(await doc.innerText()).not.toContain(
        mobile ? "A note for the wide screen." : "three",
      );
      const header = pane.locator(".doc-changes");
      expect(await header.innerText()).toStartWith("New since");
      expect(
        await header
          .locator("select")
          .evaluate((select: any) => select.selectedOptions[0].label),
      ).toStartWith(`Version ${mobile ? 2 : 1} · `);
      const reader = pane.filter({ has: page.locator(".files-markdown") });
      const reviewed = await expectPinnedReviewed(
        reader,
        width,
        `files-markdown-reviewed-${width}`,
      );
      if (mobile) {
        const editor = await commentNearReviewed(reader, reviewed);
        await page.setViewportSize({ width, height: 440 });
        await page.waitForFunction(() => {
          const review = document
            .querySelector(".doc-reviewed")
            ?.getBoundingClientRect();
          const popover = document
            .querySelector(".report-comment-popover:not([hidden])")
            ?.getBoundingClientRect();
          return (
            review &&
            popover &&
            review.bottom <= innerHeight &&
            popover.bottom <= review.top
          );
        });
        const input = editor.locator("textarea");
        const firstHeight = (await input.boundingBox())!.height;
        await input.click();
        for (const line of [
          "Check the count.",
          "Confirm the dates.",
          "Share the next steps.",
        ]) {
          await input.pressSequentially(line);
          await input.press("Enter");
        }
        await browserExpect
          .poll(async () => (await input.boundingBox())!.height)
          .toBeGreaterThan(firstHeight);
        const refreshed = page.waitForResponse(
          (response) =>
            new URL(response.url()).pathname ===
              `/api/conversations/${agent}/files` && response.ok(),
        );
        await postFixture(base, "finish-document-review-turn", { agent });
        await refreshed;
        await browserExpect(input).toBeFocused();
        await browserExpect(input).toHaveValue(
          "Check the count.\nConfirm the dates.\nShare the next steps.\n",
        );
        await expectHitCorners(reviewed, { scroll: false });
        await editor.getByRole("button", { name: "Comment" }).click();
        await expectOneBar(
          reader,
          reviewed,
          `files-markdown-reviewed-comment-${width}`,
        );
        await page.emulateMedia({ reducedMotion: "reduce" });
        await reviewed.tap();
        await pane.locator(".doc-reviewed").waitFor({ state: "detached" });
        await header.waitFor({ state: "detached" });
      } else {
        await doc.locator("h1").scrollIntoViewIfNeeded();
        for (const highlighted of [true, false]) {
          expect(await doc.locator("ins.doc-diff-added").count()).toBe(
            highlighted ? 1 : 0,
          );
          await dispatchArtifactSelection(
            page,
            "mouse",
            "are two decisions",
            doc,
          );
          const popover = page.locator(".report-comment-popover");
          await popover.locator("textarea").fill("Check this decision count");
          await popover.getByRole("button", { name: "Comment" }).click();
          expect(
            await pane.locator(".report-comment blockquote").textContent(),
          ).toBe("are two decisions");
          expect(
            (await doc.locator("mark.report-cmark").allTextContents()).join(""),
          ).toBe("are two decisions");
          const delivered = page.waitForRequest((request) =>
            request.url().endsWith(`/api/conversations/${agent}/deliver`),
          );
          await pane.getByRole("button", { name: "Submit comments" }).click();
          expect((await delivered).postDataJSON().content).toEndWith(
            "- line 2, chars 11-28:\n> are two decisions\nCheck this decision count",
          );
          await showFilesList(page);
          await openListedFile(page, "plan.md");
          await doc.locator("p", { hasText: note }).waitFor();
        }
      }
      await doc.locator("p", { hasText: note }).waitFor();
      expect(await doc.locator(".doc-diff-added").count()).toBe(0);
      expect(await pane.locator(".doc-changes").count()).toBe(0);
      expect(errors).toEqual([]);
      await context.close();
    }

    const owner = "artifact-document-review";
    const publishedAt = "2026-08-01T12:00:01Z";
    const older = await postFixture(base, "publish-review-artifact", {
      agent: owner,
      publishedAt,
      markdown: plan("two"),
    });
    const seen = await postFixture(base, "publish-review-artifact", {
      agent: owner,
      id: older.id,
      publishedAt,
      markdown: plan("three"),
    });
    expect(older.version < seen.version).toBe(true);
    const { context, page, errors } = await openPage(browser, {
      viewport: { width: 1280, height: 844 },
    });
    await page.goto(`${base}#agent=${owner}`, {
      waitUntil: "domcontentloaded",
    });
    await page.locator('.rail-btn[data-pane="report"]').click();
    const pane = page.locator('.pane-col[data-pane="report"]');
    const doc = pane.locator(".report-doc");
    const comparePrevious = async (pane: Locator, note: string) => {
      await pane
        .getByRole("textbox", { name: "Doc text" })
        .getByText(note, { exact: true })
        .waitFor();
      await pane.getByRole("button", { name: "Version history" }).click();
      await pane
        .getByRole("menuitem", { name: "Show changes since previous version" })
        .click();
    };
    await doc.locator("p", { hasText: "Keep this paragraph" }).waitFor();
    expect(await page.locator(".doc-changes").count()).toBe(0);
    await pane.getByRole("button", { name: "Edit", exact: true }).hover();
    await page.mouse.down();
    await page.route(
      `${base}api/artifacts/${older.id}/file?*`,
      async (route) => {
        await page.mouse.up();
        await route.continue();
      },
      { times: 1 },
    );
    await postFixture(base, "publish-review-artifact", {
      agent: owner,
      id: older.id,
      markdown: plan("two", "\nA note for the wide screen.\n"),
    });
    await page.evaluate((agentId) => {
      const browser = globalThis as any;
      browser.dispatchEvent(
        new browser.CustomEvent("recurse:ui-refresh", { detail: { agentId } }),
      );
    }, owner);
    await comparePrevious(pane, "A note for the wide screen.");
    await doc
      .locator("p.doc-diff-added", { hasText: "A note for the wide screen." })
      .waitFor();
    const compare = page.locator(".doc-changes select");
    expect(await compare.inputValue()).toBe(seen.version);
    expect(await doc.locator("ins.doc-diff-added").allTextContents()).toEqual([
      "two",
    ]);
    await compare.selectOption(older.version);
    await page.waitForFunction(
      "!document.querySelector('.report-doc ins.doc-diff-added') && !!document.querySelector('.report-doc p.doc-diff-added')",
    );
    await compare.selectOption(seen.version);
    await doc.locator("ins.doc-diff-added", { hasText: "two" }).waitFor();
    for (const highlighted of [true, false]) {
      expect(await doc.locator("ins.doc-diff-added").count()).toBe(
        highlighted ? 1 : 0,
      );
      await doc.getByRole("heading", { name: "Plan", exact: true }).click();
      const [start, end] = await doc
        .getByText("There are two decisions left.", { exact: true })
        .evaluate((paragraph) => {
          const range = document.createRange();
          range.setStart(paragraph.firstChild!, "There ".length);
          const last = paragraph.lastChild!;
          range.setEnd(last, last.textContent!.length - " left.".length);
          const lines = range.getClientRects();
          const firstRect = lines[0]!;
          const lastRect = lines[lines.length - 1]!;
          return [
            { x: firstRect.left + 1, y: firstRect.top + firstRect.height / 2 },
            { x: lastRect.right - 1, y: lastRect.top + lastRect.height / 2 },
          ] as const;
        });
      await page.mouse.move(start.x, start.y);
      await page.mouse.down();
      await page.mouse.move(end.x, end.y, { steps: 8 });
      await page.mouse.up();
      const popover = page.locator(".report-comment-popover");
      await popover.locator("textarea").fill("Check this decision count");
      await popover.getByRole("button", { name: "Comment" }).click();
      expect(
        await page
          .locator(
            ".report-comment:not(.report-comment-sent) .report-comment-quote",
          )
          .textContent(),
      ).toBe("are two decisions");
      expect(
        (await doc.locator("mark.report-cmark").allTextContents()).join(""),
      ).toBe("are two decisions");
      const delivered = page.waitForRequest((request) =>
        request.url().endsWith(`/api/conversations/${owner}/deliver`),
      );
      await page.getByRole("button", { name: "Submit comments" }).click();
      expect((await delivered).postDataJSON().content).toEndWith(
        "- line 2, chars 11-28:\n> are two decisions\nCheck this decision count",
      );
      await page.locator(".report-comment-edit").waitFor({ state: "detached" });
    }
    await page.locator(".doc-changes").waitFor({ state: "detached" });
    expect(await doc.locator(".doc-diff-added").count()).toBe(0);
    expect(await doc.innerText()).toContain("A note for the wide screen.");
    await browserExpect(
      pane.getByRole("button", { name: /^Undo resolving/ }),
    ).toHaveCount(2);
    for (const undo of await pane
      .getByRole("button", { name: /^Undo resolving/ })
      .all())
      await browserExpect(undo).toBeEnabled();
    expect(errors).toEqual([]);
    await context.close();

    for (const width of [1280, 390]) {
      const mobile = width === 390;
      const { context, page, errors } = await openPage(browser, {
        viewport: { width, height: 844 },
        touch: mobile,
      });
      await page.goto(`${base}#agent=${owner}`, {
        waitUntil: "domcontentloaded",
      });
      if (mobile) {
        await openPhonePane(page, "Artifacts");
      } else await page.locator('.rail-btn[data-pane="report"]').click();
      const pane = page.locator('.pane-col[data-pane="report"]');
      const doc = pane.locator(".report-doc");
      await doc.getByText("End of the plan.").waitFor();
      await browserExpect(
        pane.getByRole("button", { name: "Reviewed" }),
      ).toHaveCount(0);
      const desktopNote = "Desktop follow-up.";
      const note = mobile ? "Phone instructions." : desktopNote;
      await postFixture(base, "publish-review-artifact", {
        agent: owner,
        id: older.id,
        markdown: plan(
          "one",
          mobile ? `\n${desktopNote}\n\n${note}\n` : `\n${note}\n`,
        ),
      });
      await page.evaluate((agentId) => {
        window.dispatchEvent(
          new CustomEvent("recurse:ui-refresh", { detail: { agentId } }),
        );
      }, owner);
      await doc.getByText(note, { exact: true }).waitFor();
      await pane.getByRole("button", { name: "Edit", exact: true }).click();
      await comparePrevious(pane, note);
      const added = doc.locator("p.doc-diff-added", { hasText: note });
      await added.waitFor();
      const reviewed = await expectPinnedReviewed(
        pane,
        width,
        `artifact-markdown-reviewed-${width}`,
      );
      const editor = await commentNearReviewed(pane, reviewed);
      await editor.locator("textarea").fill("Check this heading");
      const saved = page.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname.endsWith("/comments"),
      );
      await editor.getByRole("button", { name: "Comment" }).click();
      await expectOneBar(
        pane,
        reviewed,
        `artifact-markdown-reviewed-comment-${width}`,
      );
      if (mobile) await reviewed.tap();
      else {
        await reviewed.press("Enter");
        const focus = pane.locator(".pane-body");
        await browserExpect(focus).toBeFocused();
        const appearance = () =>
          focus.evaluate((el) => {
            const { outline, boxShadow, borderColor, backgroundColor } =
              getComputedStyle(el);
            return { outline, boxShadow, borderColor, backgroundColor };
          });
        const focused = await appearance();
        await page.keyboard.press("Tab");
        await browserExpect(focus).not.toBeFocused();
        expect(await appearance()).not.toEqual(focused);
      }
      await pane.locator(".doc-reviewed").waitFor({ state: "detached" });
      await pane.locator(".doc-changes").waitFor({ state: "detached" });
      await browserExpect(doc.locator(".doc-diff-added")).toHaveCount(0);
      await browserExpect(doc.getByText(note, { exact: true })).toBeVisible();
      expect((await saved).ok()).toBeTrue();
      const discarded = page.waitForResponse(
        (response) =>
          response.request().method() === "DELETE" &&
          new URL(response.url()).pathname.includes("/comments/"),
      );
      const clear = pane.getByRole("button", { name: "Clear comments" });
      await (mobile ? clear.tap() : clear.click());
      expect((await discarded).ok()).toBeTrue();
      expect(errors).toEqual([]);
      await context.close();
    }
  },
];
if (import.meta.main) await runBrowserTests([["files-comments", tests]]);
