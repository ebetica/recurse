import { expect } from "bun:test";
import type { Browser } from "playwright";
import { expect as browserExpect } from "playwright/test";
import {
  openPage,
  rootAgentId,
  runBrowserTests,
  screenshot,
  type BrowserTest,
} from "./harness";
import { gotoRoot } from "./app_page";
import { dispatchArtifactSelection } from "./artifact_support";
import { mockConversation, turn } from "./conversation_mock";
import { expectHitCorners } from "./page_checks";
import {
  expectLongPressKeepsOfferHidden,
  longPressWord,
  selectAcross,
} from "./pointer_selection";

const conversation = (request: string, reply: string) => ({
  id: rootAgentId(),
  title: "Selection comments",
  parent: null,
  status: "idle",
  kind: null,
  msg_count: 2,
  window_cursor: 0,
  turns: [turn(request, request, reply)],
  draft: null,
});
const reply =
  "The highlighted answer can be discussed directly.\nSelect this sentence.";
const quote = `> ${reply.replace("\n", "\n> ")}\n`;

async function openReply(browser: Browser, base: string, phone = false) {
  const opened = await openPage(browser, {
    viewport: phone
      ? { width: 412, height: 844 }
      : { width: 1280, height: 800 },
    touch: phone,
  });
  const { page } = opened;
  await mockConversation(page, base, rootAgentId(), () =>
    conversation("Explain this", reply),
  );
  await gotoRoot(page, base);
  const content = page.locator(".msg.assistant .content");
  await content.waitFor();
  return {
    ...opened,
    content,
    composer: page.locator("#input"),
    offer: page.getByRole("button", { name: "Comment", exact: true }),
  };
}

async function sendQuote(
  { page, composer }: Awaited<ReturnType<typeof openReply>>,
  base: string,
) {
  const quoted = `Existing draft\n\n${quote}`;
  await browserExpect(composer).toHaveValue(quoted);
  await browserExpect(composer).toBeFocused();
  await page.keyboard.type("Please expand this.");
  const sent = `${quoted}Please expand this.`;
  await browserExpect(composer).toHaveValue(sent);
  const deliveries: string[] = [];
  await page.route("**/deliver", (route) => {
    deliveries.push(route.request().postDataJSON().content);
    return route.fulfill({ json: { message_id: "selection-delivery" } });
  });
  await page.locator("#send").click();
  await browserExpect(composer).toHaveValue("");
  await browserExpect.poll(() => deliveries).toEqual([sent]);
  await mockConversation(page, base, rootAgentId(), () =>
    conversation(sent, "Expanded answer."),
  );
  await page.reload();
  const message = page.locator(".msg.user .bubble").last();
  await message.waitFor();
  expect(await message.innerText()).toBe(sent);
  await browserExpect(message.locator("blockquote")).toHaveCount(0);
  expect(deliveries).toEqual([sent]);
}

export const tests: BrowserTest[] = [
  async function test_selection_comments_desktop(browser, base) {
    const opened = await openReply(browser, base);
    const { page, content, composer, offer, errors } = opened;
    await page.locator("#scroll").evaluate((scroll: HTMLElement) => {
      scroll.tabIndex = -1;
      scroll.focus();
    });
    await page.keyboard.press("c");
    await browserExpect(composer).toHaveValue("");
    await browserExpect(composer).not.toBeFocused();
    await browserExpect(offer).toBeHidden();
    await content.selectText();
    await offer.waitFor();
    await page.keyboard.press("c");
    await browserExpect(composer).toHaveValue(quote);
    await browserExpect(composer).toBeFocused();
    await page.keyboard.press("c");
    await browserExpect(composer).toHaveValue(`${quote}c`);
    await composer.fill("Existing draft");
    await content.selectText();
    await screenshot(page, "selection-comment-desktop");
    await offer.click();
    await sendQuote(opened, base);
    expect(errors).toEqual([]);
  },
  async function test_selection_comments_mobile(browser, base) {
    const opened = await openReply(browser, base, true);
    const { page, content, composer, offer, errors } = opened;
    const select = (text: string) =>
      dispatchArtifactSelection(page, "touch", text, content);
    const places = async () => {
      await offer.waitFor();
      return page.evaluate(() => {
        const box = (target: Range | Element) => {
          const { top, bottom, left, width } = target.getBoundingClientRect();
          return { top, bottom, middle: left + width / 2 };
        };
        return {
          selection: box(getSelection()!.getRangeAt(0)),
          button: box(document.querySelector(".selection-comment-offer")!),
        };
      });
    };
    await composer.fill("Existing draft");
    await select("highlighted");
    const below = await places();
    await screenshot(page, "selection-comment-phone");
    expect(below.button.top - below.selection.bottom).toBeGreaterThanOrEqual(
      36,
    );
    expect(below.button.middle).toBeCloseTo(below.selection.middle, 0);
    await content.evaluate((element: HTMLElement) => {
      element.style.cssText = "position: fixed; top: 780px; width: 380px";
    });
    await select("highlighted");
    const above = await places();
    await screenshot(page, "selection-comment-phone-bottom");
    expect(above.button.top).toBeGreaterThanOrEqual(8);
    expect(above.selection.top - above.button.bottom).toBeGreaterThanOrEqual(
      64,
    );
    await content.evaluate((element) => element.removeAttribute("style"));
    await select((await content.textContent())!.trim());
    await offer.tap();
    await sendQuote(opened, base);
    expect(errors).toEqual([]);
  },
  async function test_selection_comments_replacement_invalidates_offer(
    browser,
    base,
  ) {
    const { content, offer, errors } = await openReply(browser, base);
    await content.selectText();
    await offer.waitFor();
    await content.evaluate((element) =>
      element.replaceWith(element.cloneNode(true)),
    );
    await browserExpect(offer).toBeHidden();
    expect(errors).toEqual([]);
  },
  // Regression: #2600 Chromium extends triple-click ranges past nonselectable chrome.
  async function test_selection_comments_mouse_clicks(browser, base) {
    const { page, errors } = await openPage(browser);
    await gotoRoot(page, base);
    const answer = "Discuss these selected words.";
    const composer = page.locator("#input");
    await composer.fill(`Reply only ${answer}`);
    await page.locator("#send").click();
    const paragraph = page.locator(".msg.assistant p", { hasText: answer });
    const offer = page.locator(".selection-comment-offer");
    for (const [select, words] of [
      [() => selectAcross(paragraph, "these selected"), "these selected"],
      [() => paragraph.dblclick({ position: { x: 15, y: 8 } }), "Discuss"],
      [() => paragraph.click({ clickCount: 3 }), answer],
    ] as const) {
      await select();
      await offer.waitFor();
      expect(
        (await page.evaluate(() => String(getSelection()))).trimEnd(),
      ).toBe(words);
      await offer.click();
      await browserExpect(composer).toHaveValue(`> ${words}\n`);
      await composer.fill("");
    }
    expect(errors).toEqual([]);
  },
  // Regression: #3692 a cancelled touch long-press offers a Chat comment even with a focused composer.
  async function test_chat_comments_after_cancelled_long_press(browser, base) {
    const answer = "Highlight these words for later review.";
    const { page, errors } = await openPage(browser, {
      viewport: { width: 412, height: 844 },
      touch: true,
    });
    const created = await page.request.post(`${base}api/conversations`, {
      data: { parent: null },
    });
    await page.goto(`${base}#agent=${(await created.json()).id}`);
    const composer = page.locator("#input");
    await composer.fill(`Reply only ${answer}`);
    await page.locator("#send").tap();
    const paragraph = page.locator(".msg.assistant p", { hasText: answer });
    const offer = page.getByRole("button", { name: "Comment", exact: true });
    let quoted = "";
    for (const word of ["Highlight", "later"]) {
      await longPressWord(paragraph, word, {
        whileSelected: () => browserExpect(offer).toBeHidden(),
      });
      await browserExpect(offer).toBeVisible();
      await expectHitCorners(offer, { scroll: false });
      if (!quoted) await screenshot(page, "chat-long-press-comment-412");
      await offer.tap();
      quoted += `${quoted ? "\n" : ""}> ${word}\n`;
      await browserExpect(composer).toHaveValue(quoted);
      await browserExpect(composer).toBeFocused();
    }
    await longPressWord(paragraph, "words");
    await browserExpect(offer).toBeVisible();
    await expectLongPressKeepsOfferHidden(paragraph, "words", offer);
    expect(errors).toEqual([]);
  },
];
if (import.meta.main) await runBrowserTests([["selection-comments", tests]]);
