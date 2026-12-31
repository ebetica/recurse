import { expect } from "bun:test";
import type { Locator, Page } from "playwright";
import { expect as browserExpect } from "playwright/test";
import {
  openPage,
  postFixture,
  runBrowserTests,
  screenshot,
  type BrowserTest,
} from "./harness";
import { deliveredBy, dispatchArtifactSelection } from "./artifact_support";
import {
  closeImageTab,
  filesSurface,
  openFiles,
  openListedFile,
  showFilesList,
  type Fixture,
} from "./files_support";
import { selectAcross, touchDrag, touchMove } from "./pointer_selection";

async function comment(page: Page, note: string) {
  const popover = page.locator(".report-comment-popover");
  await popover.locator("textarea").fill(note);
  await popover.getByRole("button", { name: "Comment" }).click();
}
const submit = (pane: Locator) =>
  pane.getByRole("button", { name: "Submit comments" }).click();

export const tests: BrowserTest[] = [
  // Feature: #2666 selected text in a Files text preview stages Artifact-style comments; #3365 desktop drags stay in their starting window without breaking comment anchors.
  async function test_text_file_selection_comments(browser, base) {
    const { demo } = (await postFixture(base, "seed-files-pane")) as Fixture;
    for (const phone of [false, true]) {
      const { context, page, errors } = await openPage(browser, {
        viewport: { width: phone ? 412 : 1280, height: 844 },
        touch: phone,
      });
      await openFiles(page, base, demo);
      await openListedFile(page, "browser-notes.txt");
      const surface = filesSurface(page);
      const text = surface.locator(".files-detail pre");
      await text.waitFor();
      const pane = phone
        ? surface
        : page.locator(
            `.pane-col[data-pane="${await page.locator(".pane-col.file-tab:visible").getAttribute("data-pane")}"]`,
          );
      if (phone) await dispatchArtifactSelection(page, "touch", "bounded");
      else await selectAcross(text, "bounded");
      await comment(page, "Explain this");
      await browserExpect(
        pane.locator(".report-comment blockquote"),
      ).toHaveText("bounded");
      const marks = pane.locator("mark.report-cmark");
      const marked = ["bounded"];
      await screenshot(page, `files-text-comment-${phone ? 412 : 1280}`);
      if (!phone) {
        marked.push((await text.textContent())!.split("\n")[2]!);
        await dispatchArtifactSelection(page, "mouse", marked[1], text);
        await comment(page, "Explain this whole line");
        await showFilesList(page);
        await openListedFile(page, "browser-image.png");
        await closeImageTab(page);
      }
      await browserExpect(marks).toHaveText(marked);
      const content = await deliveredBy(page, demo, () => submit(pane));
      const [heading, ...notes] = content.split("\n\n");
      expect(heading).toMatch(
        /^Comments on file "browser-notes\.txt" \(id: [^)\s]+\):$/,
      );
      const place = phone ? "line 1, chars 0-7" : "line 2, chars 29-36";
      expect(notes).toEqual([
        `- ${place}:\n> bounded\nExplain this`,
        ...marked
          .slice(1)
          .map(
            (line) =>
              `- line 3, chars 43-${43 + line.length}:\n> ${line.slice(0, 600)}\nExplain this whole line`,
          ),
      ]);
      await browserExpect(
        marks.or(pane.locator(".report-comment")),
      ).toHaveCount(0);
      expect(errors).toEqual([]);
      await context.close();
    }
  },
  async function test_published_diff_comments(browser, base) {
    const { demo } = await postFixture(base, "seed-published-diff");
    const { page, errors } = await openPage(browser);
    await openFiles(page, base, demo);
    const pane = filesSurface(page);
    const marks = pane.locator(".files-detail mark.report-cmark");
    const open = async (name: string) => {
      await openListedFile(page, name);
      await pane.locator(".files-detail .diff-row.add").first().waitFor();
    };
    await open("review.diff");
    await dispatchArtifactSelection(page, "mouse", "++ new");
    await comment(page, "Why add this?");
    await browserExpect(marks).toHaveText("++ new");
    await showFilesList(page);
    await open("review.patch");
    await browserExpect(marks).toHaveCount(0);
    await showFilesList(page);
    await open("review.diff");
    await browserExpect(marks).toHaveText("++ new");
    await browserExpect(pane.locator(".report-comment blockquote")).toHaveText(
      "++ new",
    );
    const answer = Promise.withResolvers<void>();
    await page.route(`**/api/conversations/${demo}/deliver`, async (route) => {
      await answer.promise;
      await route.continue();
    });
    await submit(pane);
    const sending = page.locator("[data-comment-send]");
    await sending.getByRole("status").waitFor();
    await browserExpect(pane.locator(".report-bar")).toBeHidden();
    answer.resolve();
    await browserExpect(sending).toHaveCount(0);
    await browserExpect(
      page.locator(".msg.user", { hasText: "Why add this?" }),
    ).toHaveCount(1);
    expect(errors).toEqual([]);
  },
  // Regression: #2693 Files touch taps need a hint and holds need visible feedback without breaking navigation.
  async function test_files_touch_scroll_pinch_and_pan(browser, base) {
    const { demo } = await postFixture(base, "seed-published-pdf");
    const { page, errors } = await openPage(browser, {
      viewport: { width: 412, height: 844 },
      touch: true,
    });
    await page.goto(`${base}#agent=${demo}`);
    await page.getByRole("button", { name: "Open long.pdf in Files" }).tap();
    const pane = filesSurface(page);
    const boxes = pane.locator("mark.report-cbox");
    const hint = pane.locator(".files-box-hint");
    const frame = pane.locator(".report-box-frame").first();
    const middle = async () => {
      const { x, y, width, height } = (await frame.boundingBox())!;
      return { x: x + width / 2, y: Math.min(y + height / 2, 500) };
    };
    const hold = async (shot: string) => {
      const at = await middle();
      await frame.evaluate((element: HTMLElement) =>
        element.addEventListener(
          "pointerdown",
          ({ pointerId }) => (element.dataset.pointer = String(pointerId)),
          { once: true, capture: true },
        ),
      );
      await touchDrag(page, at, at, async () => {
        const start = frame.locator("mark.files-box-start");
        await start.waitFor();
        expect(
          await frame.evaluate((element: HTMLElement) =>
            element.hasPointerCapture(Number(element.dataset.pointer)),
          ),
        ).toBe(true);
        const { width, height } = (await start.boundingBox())!;
        expect(Math.min(width, height)).toBeGreaterThanOrEqual(16);
        await screenshot(page, shot);
      });
      await browserExpect(boxes).toHaveCount(0);
    };
    const tap = async () => {
      const { x, y } = await middle();
      await page.touchscreen.tap(x, y);
    };

    await pane.locator('.files-pdf-page[data-drawn="true"]').first().waitFor();
    await tap();
    await hint.waitFor();
    await screenshot(page, "files-pdf-tap-hint");
    await hint.waitFor({ state: "detached" });
    const { x, y } = await middle();
    await page.mouse.click(x, y);
    await browserExpect(hint).toHaveCount(0);
    await hold("files-pdf-hold-start");
    const starts = await page.evaluateHandle(() => {
      const onPage: boolean[] = [];
      document.addEventListener("touchstart", ({ target }) =>
        onPage.push(!!(target as Element).closest(".report-box-frame")),
      );
      return onPage;
    });
    const name = await pane.locator(".files-detail").getAttribute("aria-label");
    const scrolled = () => pane.evaluate((node) => node.scrollTop);
    const before = await scrolled();
    await touchDrag(page, { x, y }, { x, y: y - 180 });
    await browserExpect.poll(scrolled).toBeGreaterThan(before + 50);
    const view = () =>
      page.evaluate(() => {
        const { scale, offsetLeft } = visualViewport!;
        return { scale, offsetLeft };
      });
    await touchMove(page, [
      [
        { x: 166, y: 420 },
        { x: 86, y: 420 },
      ],
      [
        { x: 246, y: 420 },
        { x: 326, y: 420 },
      ],
    ]);
    await browserExpect
      .poll(async () => (await view()).scale)
      .toBeGreaterThan(1.5);
    const { offsetLeft } = await view();
    await touchDrag(page, { x: 200, y: 300 }, { x: 100, y: 300 });
    await browserExpect
      .poll(async () => (await view()).offsetLeft)
      .toBeGreaterThan(offsetLeft + 20);
    expect(await starts.jsonValue()).toEqual([true, true, true, true]);
    await browserExpect(pane.locator(".files-detail")).toHaveAttribute(
      "aria-label",
      name!,
    );
    await browserExpect(boxes).toHaveCount(0);
    await browserExpect(page.locator(".report-comment-popover")).toBeHidden();
    await screenshot(page, "files-pdf-pinch-pan");
    await (
      await page.context().newCDPSession(page)
    ).send("Emulation.setPageScaleFactor", { pageScaleFactor: 1 });

    const printer = await browser.newPage({
      viewport: { width: 400, height: 1400 },
    });
    await printer.setContent("<h1>Tall image</h1>");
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
    await openListedFile(page, "scrollable.png");
    await pane
      .locator(".files-detail img")
      .evaluate((image: HTMLImageElement) => image.decode());
    await tap();
    await browserExpect(hint).toHaveCount(0);
    await hold("files-image-hold-start");
    const fitted = (await frame.boundingBox())!;
    expect(fitted.y + fitted.height).toBeLessThanOrEqual(844);
    expect((await view()).scale).toBe(1);
    expect(errors).toEqual([]);
  },
  // Feature: #2667 a box drawn on a Files image or PDF page stages an Artifact-style comment.
  async function test_box_comments_on_images_and_pdf_pages(browser, base) {
    const { demo, empty } = (await postFixture(
      base,
      "seed-files-pane",
    )) as Fixture;
    const desktop = await openPage(browser);
    let { page } = desktop;
    await openFiles(page, base, demo);
    await openListedFile(page, "browser-image.png");
    let pane = page.locator(".pane-col.file-tab:visible");
    const image = pane.locator(".files-detail img");
    const drawBox = async () => {
      await image.evaluate((node: HTMLImageElement) => node.decode());
      const { x, y, width, height } = (await pane
        .locator(".files-image-frame")
        .boundingBox())!;
      await page.keyboard.down("Control");
      await page.mouse.move(x + width * 0.2, y + height * 0.25);
      await page.mouse.down();
      await page.mouse.move(x + width * 0.6, y + height * 0.75, { steps: 8 });
      await page.mouse.up();
      await page.keyboard.up("Control");
    };
    await drawBox();
    await comment(page, "Drop this");
    await closeImageTab(page);
    await openListedFile(page, "browser-image.png");
    pane = page.locator(".pane-col.file-tab:visible");
    await pane.locator(".report-sendbar-count").click();
    await browserExpect(pane.locator(".report-comment-input")).toHaveValue(
      "Drop this",
    );
    await pane.locator(".report-comment-del").click();
    await browserExpect(pane.locator("mark.report-cbox")).toHaveCount(0);
    await drawBox();
    await comment(page, "Crop this");
    await browserExpect(pane.locator(".report-comment blockquote")).toHaveText(
      "Box on image",
    );
    await pane
      .getByRole("button", { name: "Exit fullscreen", exact: true })
      .click();
    await page.locator(`.agent[data-id="${empty}"]`).click();
    await browserExpect(page).toHaveURL(`${base}#agent=${empty}`);
    await page.goBack();
    await pane.locator(".files-image-frame mark.report-cbox").waitFor();
    await browserExpect(pane.locator(".report-comment-input")).toHaveValue(
      "Crop this",
    );
    await drawBox();
    await comment(page, "Another region");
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
    const { width, height } = await image.evaluate(
      ({ naturalWidth, naturalHeight }: HTMLImageElement) => ({
        width: naturalWidth,
        height: naturalHeight,
      }),
    );
    let content = await deliveredBy(page, demo, async () => {
      await submit(pane);
      await page
        .locator("[data-comment-send]")
        .getByRole("alert")
        .getByRole("button", { name: "Send without images" })
        .click();
    });
    expect((await cleanup).ok()).toBeTrue();
    expect(content).toStartWith('Comments on file "browser-image.png" (id: ');
    expect(content).toContain(":\nCrop this");
    const drawn = /box 1, x=(\d+) y=(\d+) w=(\d+) h=(\d+) px/.exec(content)!;
    for (const [index, expected] of [
      width * 0.2,
      height * 0.25,
      width * 0.4,
      height * 0.5,
    ].entries())
      expect(Math.abs(Number(drawn[index + 1]) - expected)).toBeLessThanOrEqual(
        1,
      );
    expect(content).toContain(
      `px in the ${width}×${height} original (x,y = top-left)`,
    );
    expect(content).not.toContain("![browser-image-box-1.jpg](");
    expect(desktop.errors).toEqual([]);
    await desktop.context.close();

    const pdf = await postFixture(base, "seed-published-pdf");
    const phone = await openPage(browser, {
      viewport: { width: 412, height: 844 },
      touch: true,
    });
    ({ page } = phone);
    await page.goto(`${base}#agent=${pdf.demo}`);
    await page.getByRole("button", { name: "Open slides.pdf in Files" }).tap();
    pane = filesSurface(page);
    const frame = pane.locator('.files-pdf-frame[data-page="2"]');
    await frame.scrollIntoViewIfNeeded();
    const position = await pane.locator(".files-position").innerText();
    const box = (await frame.boundingBox())!;
    const at = (x: number, y: number) => ({
      x: box.x + box.width * x,
      y: box.y + box.height * y,
    });
    await touchDrag(page, at(0.1, 0.2), at(0.7, 0.5), () =>
      frame.locator("mark.report-cbox").waitFor({ state: "attached" }),
    );
    await page.locator(".report-comment-popover").waitFor();
    await browserExpect(pane.locator(".files-position")).toHaveText(position);
    await comment(page, "Label this");
    await browserExpect(pane.locator(".report-comment blockquote")).toHaveText(
      "Box on page 2",
    );
    await screenshot(page, "files-box-comment-412");
    content = await deliveredBy(page, pdf.demo, () => submit(pane));
    expect(content).toStartWith('Comments on file "slides.pdf" (id: ');
    expect(content).toContain(
      "- box 1 (page 2), x=0.10 y=0.20 w=0.60 h=0.30 (fractions of width and height; x,y = top-left), attached as slides-box-1.jpg:",
    );
    expect(content).toContain("Label this");
    const cropUrl = /!\[slides-box-1\.jpg\]\(([^)]+)\)/.exec(content)![1]!;
    const crop = await page.evaluate(async (url) => {
      const image = new Image();
      image.src = /^\/api\/conversations\/[^/]+\/attachments\/[^/]+$/.test(url)
        ? `${url}/preview`
        : url;
      await image.decode();
      return [image.naturalWidth, image.naturalHeight];
    }, cropUrl);
    expect(Math.abs(crop[0]! - 360)).toBeLessThanOrEqual(2);
    expect(Math.abs(crop[1]! - 120)).toBeLessThanOrEqual(2);
    await browserExpect(pane.locator("mark.report-cbox")).toHaveCount(0);
    expect(phone.errors).toEqual([]);
  },
];
if (import.meta.main) await runBrowserTests([["files-comments", tests]]);
