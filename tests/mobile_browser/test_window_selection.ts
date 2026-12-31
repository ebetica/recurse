import { expect } from "bun:test";
import type { Locator, Page } from "playwright";
import { expect as browserExpect } from "playwright/test";
import {
  openPage,
  postFixture,
  runBrowserTests,
  type BrowserTest,
} from "./harness";
import { askFor, copyAll, gotoRoot, waitForLayout } from "./app_page";
import { publishedDoc } from "./artifact_support";
import { filesSurface, openListedFile, type Fixture } from "./files_support";
import { dragAcross } from "./pointer_selection";

const selected = (page: Page) =>
  page.evaluate(() => String(getSelection()).trim());
const endsIn = (window: Locator) =>
  window.evaluate((element) => {
    const { startContainer, endContainer } = getSelection()!.getRangeAt(0);
    const panel = element.closest(".dock-panel")!;
    return [startContainer, endContainer].map((node) => panel.contains(node));
  });
const clearSelection = (page: Page) =>
  page.evaluate(() => getSelection()!.removeAllRanges());

export const tests: BrowserTest[] = [
  // Feature: #3365 desktop drags stay in their starting window without breaking comment anchors.
  async function test_drags_stay_in_their_window(browser, base) {
    const { demo } = (await postFixture(base, "seed-files-pane")) as Fixture;
    const { page, errors } = await openPage(browser);
    await page.goto(`${base}#agent=${demo}`);
    const words = "Window selection stays in Chat.";
    const reply = await askFor(page, words);
    await page.locator('.rail-btn[data-pane="files"]').click();
    await openListedFile(page, "browser-notes.txt");
    const file = filesSurface(page).locator(".files-detail pre");
    await file.waitFor();
    await page.locator(".pane-col.file-tab:visible .pane-body").focus();
    await page.keyboard.press("w");
    await page.keyboard.press("l");
    await waitForLayout(page);
    const moveInFile = async (x: number) => {
      const box = (await file.boundingBox())!;
      await page.mouse.move(box.x + x, box.y + box.height / 2, { steps: 8 });
    };

    const releaseInFile = await dragAcross(reply, "Window");
    await moveInFile(200);
    expect(await selected(page)).toStartWith("Window");
    expect(await endsIn(reply)).toEqual([true, true]);
    await releaseInFile();
    expect(await selected(page)).toStartWith("Window");
    expect(await selected(page)).not.toContain("bounded browser text preview");

    await page.keyboard.down("Shift");
    await moveInFile(1);
    await page.mouse.down();
    await moveInFile((await file.boundingBox())!.width - 2);
    expect(await selected(page)).toContain("bounded browser text preview");
    expect(await endsIn(file)).toEqual([true, true]);
    await page.mouse.up();
    await page.keyboard.up("Shift");
    expect(await selected(page)).toContain("bounded browser text preview");
    expect(await selected(page)).not.toContain(words);

    await clearSelection(page);
    const tab = (await page
      .locator('.dv-tab[data-dock-panel="chat"] .dv-default-tab-content')
      .boundingBox())!;
    const chat = (await reply.boundingBox())!;
    await page.mouse.move(tab.x + tab.width / 2, tab.y + tab.height / 2);
    await page.mouse.down();
    await page.mouse.move(chat.x + chat.width / 2, chat.y, { steps: 12 });
    await page.mouse.up();
    expect(await selected(page)).toBe("");

    await moveInFile(2);
    await page.mouse.down();
    await moveInFile(60);
    const composer = page.locator("#input");
    await composer.fill("Window editor remains editable");
    await composer.press("Control+A");
    await page.keyboard.insertText("Replaced draft");
    await browserExpect(composer).toHaveValue("Replaced draft");
    await page.mouse.up();
    const heading = page.locator(".tree-section-toggle").first();
    await heading.selectText();
    expect(await selected(page)).toBe(
      (
        await heading
          .locator(".tree-section-title, .tree-section-count")
          .allInnerTexts()
      ).join("\n"),
    );
    expect(errors).toEqual([]);
  },
  // Feature: #3365 iframe releases, pointer cancellation and keyboard input cannot leave another window unselectable.
  async function test_selection_recovers_after_interrupted_drag(
    browser,
    base,
    data,
  ) {
    const words = "Keyboard copying after an iframe release.";
    const { id, owner } = await publishedDoc(
      data,
      "Gesture recovery",
      `# Gesture recovery\n\n${words}\n\n\`\`\`html-embed\n<p>Sealed selection target.</p>\n\`\`\``,
    );
    const { context, page } = await openPage(browser, {
      permissions: ["clipboard-read", "clipboard-write"],
    });
    const errors: string[] = [];
    page.on("pageerror", ({ message }) => errors.push(message));
    await gotoRoot(page, base);
    const reply = await askFor(page, "Start a selection in Chat.");
    await page.goto(`${base}#agent=${owner}&artifact=${id}`);
    const frame = page.locator("iframe.report-embed");
    await browserExpect(frame).toHaveAttribute("sandbox", "allow-scripts");
    await frame
      .contentFrame()
      .getByText("Sealed selection target.", { exact: true })
      .waitFor();
    const expectCopyFromPreview = async () => {
      await page.locator('.pane-col[data-pane="report"] .pane-body').focus();
      expect(await copyAll(page)).toContain(words);
    };
    const startDrag = async () => {
      const release = await dragAcross(reply, "Start a selection");
      expect(await selected(page)).toBe("Start a selection");
      return release;
    };
    const release = await startDrag();
    const preview = (await frame.boundingBox())!;
    await page.mouse.move(
      preview.x + preview.width / 2,
      preview.y + preview.height / 2,
      { steps: 12 },
    );
    expect(await selected(page)).toStartWith("Start a selection");
    expect(await selected(page)).not.toContain(words);
    await release();
    await expectCopyFromPreview();

    await clearSelection(page);
    const touch = await context.newCDPSession(page);
    await touch.send("Emulation.setTouchEmulationEnabled", { enabled: true });
    const chat = (await reply.boundingBox())!;
    await touch.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x: chat.x + 10, y: chat.y + chat.height / 2 }],
    });
    await page.locator("body.dock-selection-scoped").waitFor();
    await page.locator(".report-doc p", { hasText: words }).selectText();
    expect(await selected(page)).toBe("");
    await touch.send("Input.dispatchTouchEvent", {
      type: "touchCancel",
      touchPoints: [],
    });
    await browserExpect.poll(() => selected(page)).toBe(words);
    await touch.send("Emulation.setTouchEmulationEnabled", { enabled: false });
    await touch.detach();
    await expectCopyFromPreview();

    await clearSelection(page);
    const abandoned = await startDrag();
    await expectCopyFromPreview();
    await abandoned();
    expect(errors).toEqual([]);
  },
];
if (import.meta.main) await runBrowserTests([["window-selection", tests]]);
