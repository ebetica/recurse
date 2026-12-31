import { expect } from "bun:test";
import type { Locator, Page } from "playwright";
import { expect as browserExpect } from "playwright/test";
import {
  openPage,
  postFixture,
  rootAgentId,
  runBrowserTests,
  screenshot,
  type BrowserTest,
} from "./harness";
import { askFor, copyAll, gotoRoot } from "./app_page";
import {
  commentHighlights,
  dispatchArtifactSelection,
  publishedDoc,
  resolveArtifactComment,
  submitArtifactComments,
} from "./artifact_support";
import { expectHitCorners } from "./page_checks";
import { waitForPaneScroll } from "./pane_layout";
import {
  expectLongPressKeepsOfferHidden,
  longPressWord,
  selectAcross,
} from "./pointer_selection";

const desktop = {
  viewport: { width: 1280, height: 800 },
  permissions: ["clipboard-read", "clipboard-write"],
};
const reportPane = '.pane-col[data-pane="report"]';

async function followHighlightedLink(
  page: Page,
  paragraph: Locator,
  phone: boolean,
  keyboard: boolean,
) {
  const popover = page.locator(".report-comment-popover");
  const passage = "Read the first section before editing.";
  await browserExpect.poll(() => commentHighlights(page)).toEqual([passage]);
  if (!phone) {
    const notes = {
      editing: "Edit this word too",
      before: "Clarify the lead-in",
    };
    for (const [word, note] of Object.entries(notes)) {
      await selectAcross(paragraph, word);
      await popover.getByRole("textbox").fill(note);
      await popover
        .getByRole("button", { name: "Comment", exact: true })
        .click();
      await browserExpect.poll(() => commentHighlights(page)).toContain(word);
    }
    const opened: Record<string, string> = {};
    for (let step = 0; step < 3; step++) {
      await page.getByRole("button", { name: "Next comment" }).click();
      const note = await page
        .locator('.comment-thread[aria-current="true"] .report-comment-body')
        .first()
        .innerText();
      opened[note.startsWith("Reply only") ? "passage" : note] =
        await page.evaluate(() =>
          [...(CSS.highlights.get("artifact-comment-active") ?? [])].join("|"),
        );
    }
    expect(opened).toEqual({
      passage,
      [notes.editing]: "editing",
      [notes.before]: "before",
    });
    await submitArtifactComments(page);
    for (const word of Object.keys(notes))
      await resolveArtifactComment(page, word);
    await browserExpect.poll(() => commentHighlights(page)).toEqual([passage]);
  }
  const link = paragraph.getByRole("link", { name: "Read the first section" });
  const destination = page.getByRole("heading", {
    name: "Section 1",
    exact: true,
  });
  await browserExpect(destination).not.toBeInViewport();
  if (keyboard) await link.press("Enter");
  else if (phone) await link.tap();
  else await link.click();
  await browserExpect(destination).toBeInViewport();
  await browserExpect(popover).toBeHidden();
}

export const tests: BrowserTest[] = [
  // Regression: #4167 Doc editing intercepted selection Escape; #4122 Escape staged bare selections. (also #3064 controls stay outside native selections; #2949 Escape in the composer does not stage an Artifact selection; #2600 final paragraphs extend past chrome and reopening keeps them attached; Feature #2377 font-scale changes preserve toolbar spacing.)
  async function test_selection_comments_artifact_mouse_clicks(browser, base) {
    const { id } = await postFixture(base, "seed-pane-reading");
    const { page, errors } = await openPage(browser, desktop);
    await gotoRoot(page, base);
    const words = "Keyboard copying includes Chat prose.";
    const reply = await askFor(page, words);
    const link = page.locator(`a[href="#artifact=${id}"]`);
    await link.click();
    const paragraph = page.locator(".report-doc p").last();
    await paragraph.waitFor();
    const original = await paragraph.elementHandle();
    await link.click();
    const popover = page.locator(".report-comment-popover");
    const stagedComments = page.locator(".comment-thread, .report-comment");
    const composer = page.locator("#input");
    const triple = () => paragraph.click({ clickCount: 3 });

    await selectAcross(paragraph, "Document paragraph");
    await popover.waitFor();
    await browserExpect(page.locator(".report-sendbar")).toBeHidden();
    expect(await page.evaluate(() => String(getSelection()))).toBe(
      "Document paragraph",
    );
    await page.keyboard.press("Escape");
    await browserExpect(popover).toBeHidden();
    await paragraph.dblclick({ position: { x: 15, y: 8 } });
    await popover.getByRole("button", { name: "Cancel", exact: true }).click();
    await browserExpect(stagedComments).toHaveCount(0);

    await reply.selectText();
    const offer = page.locator(".selection-comment-offer");
    await offer.waitFor();
    await triple();
    await popover.waitFor();
    await page.evaluate(() => getSelection()!.removeAllRanges());
    await page.locator(`${reportPane} .pane-body`).focus();
    await page.keyboard.press("g");
    await page.keyboard.press("h");
    expect(await copyAll(page)).toContain(words);
    await reply.selectText();
    await offer.waitFor();
    await browserExpect(popover).toBeVisible();
    await page.keyboard.press("c");
    await browserExpect(composer).toHaveValue(`> ${words}\n`);
    await browserExpect(composer).toBeFocused();
    await composer.fill("");
    await page.keyboard.press("Escape");
    await browserExpect(stagedComments).toHaveCount(0);

    await triple();
    await popover.locator("textarea").fill("Discuss this paragraph.");
    await popover.getByRole("button", { name: "Comment", exact: true }).click();
    await browserExpect
      .poll(() => commentHighlights(page))
      .toEqual([(await paragraph.innerText()).trim()]);
    expect(await original!.evaluate((node) => node.isConnected)).toBe(true);
    expect(errors).toEqual([]);
  },
  // Regression: #3128 Cmd/Ctrl+Enter saves selection comments; #3108 posting Artifact comments preserves the document and reading position.
  async function test_artifact_comments_keep_reading_place(browser, base) {
    const markdown = Array.from(
      { length: 100 },
      (_, i) =>
        `## Section ${i + 1}\n\n${i === 50 ? "[Read the first section](#section-1) before editing." : `Document paragraph ${i + 1}.`}`,
    ).join("\n\n");
    for (const { phone, moves, submit } of [
      { phone: false, moves: true, submit: "Meta+Enter" },
      { phone: false, moves: false, submit: "Control+Enter" },
      { phone: true, moves: true, submit: "Control+Enter" },
      { phone: true, moves: false, submit: "button" },
    ]) {
      const item = await postFixture(base, "seed-pane-reading", { markdown });
      const { context, page, errors } = await openPage(browser, {
        viewport: { width: phone ? 412 : 1280, height: 844 },
        touch: phone,
      });
      await context.addInitScript(
        ({ moves, mac }) => {
          if (!moves) delete (Element.prototype as any).moveBefore;
          Object.defineProperty(navigator, "platform", {
            value: mac ? "MacIntel" : "Linux x86_64",
          });
        },
        { moves, mac: submit === "Meta+Enter" },
      );
      if (moves) {
        await gotoRoot(page, base);
        await page.locator(`a[href="#artifact=${item.id}"]`).click();
      } else
        await page.goto(
          `${base}#agent=${rootAgentId()}&artifact=${item.id}&version=${item.version}`,
        );
      const paragraph = page.locator(".report-doc p").nth(50);
      await paragraph.scrollIntoViewIfNeeded();
      const scroller = phone ? reportPane : `${reportPane} .pane-body`;
      const settled = async () => {
        await waitForPaneScroll(page, scroller, reportPane);
        return page.locator(scroller).evaluate((node) => node.scrollTop);
      };
      const scroll = await settled();
      expect(scroll).toBeGreaterThan(0);
      const original = await paragraph.elementHandle();
      const reloads: string[] = [];
      const deliveries: string[] = [];
      page.on("load", () => reloads.push(page.url()));
      page.on("request", (request) => {
        const { pathname } = new URL(request.url());
        if (/\/api\/artifacts\/[^/]+\/(file|page)$/.test(pathname))
          reloads.push(pathname);
        if (pathname.endsWith("/deliver"))
          deliveries.push(request.postDataJSON().content);
      });
      await paragraph.selectText();
      const popover = page.locator(".report-comment-popover");
      const answer = `Preserved ${phone} ${moves}`;
      const field = popover.locator("textarea");
      await field.fill(`Reply only ${answer}`);
      if (submit === "button")
        await popover
          .getByRole("button", { name: "Comment", exact: true })
          .tap();
      else await field.press(submit);
      await popover.waitFor({ state: "hidden" });
      await page.locator(".comment-bar-submit").waitFor();
      expect(deliveries).toEqual([]);
      await submitArtifactComments(page, phone ? "touch" : "mouse");
      await page
        .locator(".msg.assistant", { hasText: answer })
        .waitFor({ state: "attached" });
      expect(deliveries).toHaveLength(1);
      expect(deliveries[0]).toContain(answer);
      await browserExpect(paragraph).toBeVisible();
      expect(await settled()).toBe(scroll);
      expect(await original!.evaluate((node) => node.isConnected)).toBe(true);
      await followHighlightedLink(page, paragraph, phone, !phone && !moves);
      expect(reloads).toEqual([]);
      expect(errors).toEqual([]);
      await context.close();
    }
  },
  // Regression: #3641 an Artifact comment stays anchored when the dock moves its pane at phone width.
  async function test_artifact_comment_draft_survives_resize(
    browser,
    base,
    data,
  ) {
    const quote = "Keep this selected text";
    const note = "This draft survives the resize.";
    const removed = "This passage goes away.";
    const markdown = (last: string) =>
      `# Resize draft\n\nBefore. ${quote}. After.\n\n${last}`;
    const { id, owner, publish } = await publishedDoc(
      data,
      "Resize draft",
      markdown(removed),
    );
    const { page, errors } = await openPage(browser, {
      viewport: { width: 1280, height: 844 },
      touch: true,
    });
    await page.goto(`${base}#agent=${owner}&artifact=${id}`);
    const pane = page.locator(reportPane);
    const doc = pane.locator(".report-doc");
    await doc.getByText(quote).waitFor();
    await dispatchArtifactSelection(page, "touch", quote, doc);
    const popover = page.locator(".report-comment-popover");
    const field = popover.locator("textarea");
    await field.fill(note);
    await field.evaluate((element: any) => element.setSelectionRange(2, 9));
    const expectKept = async () => {
      await browserExpect(field).toBeFocused();
      await browserExpect(field).toHaveValue(note);
      expect(
        await field.evaluate((element: any) => [
          element.selectionStart,
          element.selectionEnd,
        ]),
      ).toEqual([2, 9]);
    };
    await page.setViewportSize({ width: 412, height: 844 });
    await page.locator(".pane-col.mobile-active").waitFor();
    await expectKept();
    await screenshot(page, "artifact-comment-draft-phone");
    await popover.getByRole("button", { name: "Comment", exact: true }).click();
    await browserExpect.poll(() => commentHighlights(page)).toEqual([quote]);
    await pane.getByRole("button", { name: "Next comment" }).click();
    await browserExpect(
      pane.locator(".comment-thread .report-comment-body"),
    ).toHaveText(note);

    await dispatchArtifactSelection(page, "touch", removed, doc);
    await field.fill(note);
    await field.evaluate((element: any) => element.setSelectionRange(2, 9));
    await publish(markdown("A new ending."));
    const listed = page.waitForResponse(
      (response) => new URL(response.url()).pathname === "/api/artifacts",
    );
    await page.evaluate(
      (agentId) =>
        dispatchEvent(
          new CustomEvent("recurse:ui-refresh", { detail: { agentId } }),
        ),
      owner,
    );
    await (await listed).finished();
    await expectKept();
    await doc.getByRole("heading").tap();
    await browserExpect(popover).toBeVisible();
    await browserExpect(field).toHaveValue(note);
    await browserExpect(doc).toContainText(removed);
    await popover.getByRole("button", { name: "Cancel", exact: true }).click();
    await browserExpect(doc).toContainText("A new ending.");
    await browserExpect(doc).not.toContainText(removed);
    await browserExpect.poll(() => commentHighlights(page)).toEqual([quote]);
    expect(errors).toEqual([]);
  },
  // Regression: #3692 a cancelled touch long-press offers a new Artifact comment after the first is posted.
  async function test_artifact_comments_after_cancelled_long_press(
    browser,
    base,
    data,
  ) {
    const { id, owner } = await publishedDoc(
      data,
      "Long presses",
      [
        "# Long presses",
        "Highlight the first word.",
        "Choose a separate passage later.",
        "Keep the current selection.",
        ...Array.from({ length: 30 }, (_, i) => `Reading paragraph ${i + 1}.`),
      ].join("\n\n"),
    );
    const { page, errors } = await openPage(browser, {
      viewport: { width: 412, height: 844 },
      touch: true,
    });
    await page.goto(`${base}#agent=${owner}&artifact=${id}`);
    const popover = page.locator(".report-comment-popover");
    const offer = popover.getByRole("button", { name: "Comment", exact: true });
    const paragraph = (hasText: string) =>
      page.locator(".report-doc p", { hasText });
    for (const word of ["Highlight", "separate"]) {
      await longPressWord(paragraph(word), word);
      await browserExpect(offer).toBeVisible();
      await expectHitCorners(offer, { scroll: false });
      await screenshot(page, `artifact-long-press-${word}-412`);
      await popover.getByRole("textbox").fill(`Discuss ${word}`);
      await offer.tap();
      await browserExpect(popover).toBeHidden();
    }
    await browserExpect
      .poll(() => commentHighlights(page))
      .toEqual(["Highlight", "separate"]);
    await longPressWord(paragraph("current"), "current", {
      whileSelected: () =>
        page.locator(`${reportPane}.mobile-active`).evaluate(
          (pane) =>
            new Promise<void>((resolve) => {
              pane.addEventListener("scroll", () => resolve(), { once: true });
              pane.scrollBy(0, 8);
            }),
        ),
    });
    await browserExpect(offer).toBeHidden();
    await expectLongPressKeepsOfferHidden(
      paragraph("current"),
      "current",
      offer,
    );
    expect(errors).toEqual([]);
  },
];
if (import.meta.main) await runBrowserTests([["selection-comments", tests]]);
