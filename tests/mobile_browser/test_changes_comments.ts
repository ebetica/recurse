import { expect } from "bun:test";
import type { Locator } from "playwright";
import { expect as browserExpect } from "playwright/test";
import {
  openPage,
  rootAgentId,
  runBrowserTests,
  screenshot,
  type BrowserTest,
} from "./harness";
import { gotoRoot } from "./app_page";
import { openChanges, replacedFile, routeChanges } from "./changes_support";
import { answerDialog, expectHitCorners } from "./page_checks";
import { dragAcross, selectAcross } from "./pointer_selection";

const small = {
  path: "src/small.txt",
  patch: `diff --git a/src/small.txt b/src/small.txt
--- a/src/small.txt
+++ b/src/small.txt
@@ -2,7 +2,7 @@
 line 2 body
 line 3 body
 line 4 body
-line 5 body
+line 5 CHANGED
 line 6 body
 line 7 body
 line 8 body`,
};
const lineNumber = (pane: Locator, line: number) =>
  pane.locator(".diff-num", { hasText: String(line) }).first();
const plus = (
  pane: Locator,
  line: number,
  side: "old" | "new",
  path = small.path,
) =>
  pane.getByRole("button", {
    name: `Comment on ${path} line ${line} (${side} side)`,
    exact: true,
  });
const selected = (pane: Locator) =>
  pane.evaluate(() => getSelection()!.toString().trim());

export const tests: BrowserTest[] = [
  // Regression: #2439 context failure must not detach an active drag's source.
  async function test_contents_unavailable_preserves_code_selection(
    browser,
    base,
  ) {
    const { page, errors } = await openPage(browser);
    const contents = Promise.withResolvers<void>();
    await routeChanges(page, () => small, contents.promise);
    const pane = await openChanges(page, base);
    const source = pane.locator(".diff-row.add .diff-src");
    const release = await dragAcross(source);
    const original = await source.elementHandle();
    const text = await selected(pane);
    const box = await source.boundingBox();
    expect(text).not.toBe("");
    contents.resolve();
    await pane.locator(".diff-expand-note").waitFor();
    expect(await original!.evaluate((node) => node.isConnected)).toBe(true);
    expect(await selected(pane)).toBe(text);
    expect(await source.boundingBox()).toEqual(box);
    await release();
    await browserExpect(pane.locator(".diff-line-input")).toHaveCount(0);
    expect(errors).toEqual([]);
  },
  async function test_line_comments_desktop(browser, base) {
    const { page, errors } = await openPage(browser);
    await routeChanges(page, () => small);
    const pane = await openChanges(page, base);
    const input = pane.locator(".diff-line-input");
    const marked = pane.locator(".in-range");
    const source = pane.locator(".diff-row.add .diff-src");
    const boxes = pane.locator(".diff-patch-content > .diff-line-comment");
    const press = async (line: number, side: "old" | "new") => {
      const button = plus(pane, line, side);
      await button.locator("..").hover();
      await button.click();
    };
    const dragLines = async (from: number, to: Locator) => {
      await lineNumber(pane, from).hover();
      await page.mouse.down();
      await to.hover();
      await page.mouse.up();
    };

    await source.waitFor();
    await pane.locator(".pane-body").focus();
    await plus(pane, 5, "new").hover();
    await page.keyboard.press("c");
    await browserExpect(input).toBeFocused();
    await press(5, "new");
    await browserExpect(input).toHaveCount(0);
    await lineNumber(pane, 5).click();
    await page.keyboard.type("x");
    await browserExpect(input).toHaveValue("x");
    await page.keyboard.press("Backspace");
    await lineNumber(pane, 5).click();
    await browserExpect(input).toHaveCount(0);
    await dragLines(5, source);
    await browserExpect(input.or(marked)).toHaveCount(0);
    await selectAcross(source);
    expect(await selected(pane)).not.toBe("");
    await browserExpect(input.or(marked)).toHaveCount(0);

    await pane.getByLabel("Changes options", { exact: true }).click();
    await pane.getByRole("button", { name: "Split" }).click();
    await pane.locator(".diff-split-row").first().waitFor();
    await press(5, "new");
    await press(5, "old");
    await browserExpect(boxes).toHaveCount(2);
    await browserExpect(
      pane.getByRole("textbox", { name: /line 5 \(old side\)/ }),
    ).toBeFocused();
    await press(5, "new");
    await press(5, "old");
    await browserExpect(input).toHaveCount(0);
    await dragLines(3, lineNumber(pane, 5));
    await browserExpect(marked).toHaveCount(3);
    await browserExpect(boxes.locator(".diff-line-input")).toHaveAttribute(
      "placeholder",
      "Leave a comment on lines 3–5…",
    );
    await screenshot(page, "changes-comment-split");
    await press(5, "old");
    await browserExpect(input).toHaveCount(0);

    await pane.getByLabel("Changes options", { exact: true }).click();
    await pane.getByRole("button", { name: "Unified" }).click();
    await source.waitFor();
    await dragLines(2, lineNumber(pane, 4));
    await browserExpect(marked).toHaveCount(3);
    await lineNumber(pane, 6).click({ modifiers: ["Shift"] });
    await browserExpect(marked).toHaveCount(5);
    await pane
      .getByPlaceholder("Leave a comment on lines 2–6…")
      .fill("range note");
    await press(5, "new");
    await pane
      .locator(".diff-row.add + .diff-line-comment textarea")
      .fill("new-side note");
    await press(5, "old");
    await pane
      .locator(".diff-row.del + .diff-line-comment textarea")
      .fill("old-side note");
    await pane.getByText("3 comments", { exact: true }).waitFor();
    await screenshot(page, "changes-comments");
    const delivered = page.waitForRequest((request) =>
      request.url().endsWith(`/api/conversations/${rootAgentId()}/deliver`),
    );
    await pane.getByRole("button", { name: "Submit comment" }).click();
    const message = (await delivered).postDataJSON().content as string;
    for (const note of [
      "> [worktree] src/small.txt:2-6 (new side)\n```diff\n line 2 body\n line 3 body\n line 4 body\n+line 5 CHANGED\n line 6 body\n```\nrange note",
      "> [worktree] src/small.txt:5 (new side)\n```diff\n+line 5 CHANGED\n```\nnew-side note",
      "> [worktree] src/small.txt:5 (old side)\n```diff\n−line 5 body\n```\nold-side note",
    ])
      expect(message).toContain(note);
    await browserExpect(input).toHaveCount(0);
    const bubble = page.locator(".msg.user", { hasText: "range note" });
    await browserExpect(bubble.locator("pre > code")).toHaveCount(3);
    await screenshot(page, "changes-comments-sent");
    expect(errors).toEqual([]);
  },
  async function test_line_comments_mobile(browser, base) {
    const { page, errors } = await openPage(browser, {
      viewport: { width: 390, height: 844 },
      touch: true,
    });
    await routeChanges(page, () => small);
    const pane = await openChanges(page, base);
    const input = pane.locator(".diff-line-input");
    await selectAcross(pane.locator(".diff-row.add .diff-src"));
    expect(await selected(pane)).not.toBe("");
    await browserExpect(input).toHaveCount(0);
    await lineNumber(pane, 5).tap();
    await input.fill("mobile note");
    await pane.getByText("1 comment", { exact: true }).waitFor();
    await screenshot(page, "changes-comment-390");
    await pane.getByRole("button", { name: "Submit comment" }).tap();
    await browserExpect(input).toHaveCount(0);
    await page
      .getByRole("button", { name: "Close Changes", exact: true })
      .tap();
    await browserExpect(
      page.locator(".msg.user", { hasText: "mobile note" }).locator("pre"),
    ).toContainText("line 5");
    expect(errors).toEqual([]);
  },
  // Regression: #2433 wait for the real comment button to be actionable.
  async function test_changes_comment_bar(browser, base) {
    for (const width of [1280, 390]) {
      const phone = width === 390;
      for (const count of [2, 100]) {
        const { context, page, errors } = await openPage(browser, {
          viewport: { width, height: 844 },
        });
        const lines = Array.from(
          { length: count },
          (_, i) => `Review line ${i + 1}`,
        );
        await routeChanges(page, () => replacedFile("review.txt", lines));
        const pane = await openChanges(page, base);
        await plus(pane, 1, "new", "review.txt").click();
        await pane.locator(".diff-line-input").fill("Please review this");
        const bar = pane.locator(".diff-sendbar.on");
        await bar.waitFor();
        const list = pane.locator(".diff-list");
        const scroller = phone ? pane : list;
        const scrolled = () => scroller.evaluate((node) => node.scrollTop);
        if (count === 100) {
          await pane.locator(".pane-body").focus();
          await browserExpect(list).toBeFocused();
          const before = await scrolled();
          await page.keyboard.press("PageDown");
          await browserExpect.poll(scrolled).toBeGreaterThan(before);
        }
        await scroller.evaluate((node) => {
          node.scrollTop = node.scrollHeight;
        });
        const bottom = async (locator: Locator) => {
          const { y, height } = (await locator.boundingBox())!;
          return y + height;
        };
        const barTop = (await bar.boundingBox())!.y;
        expect(
          Math.abs(
            (await bottom(bar)) -
              (await bottom(phone ? pane : pane.locator(".pane-body"))),
          ),
        ).toBeLessThanOrEqual(2);
        const last = pane.locator(`.diff-row.add[data-line="${count}"]`);
        expect(await bottom(last)).toBeLessThanOrEqual(barTop);
        await selectAcross(last.locator(".diff-src"));
        expect(await selected(pane)).toContain(`line ${count}`);
        await screenshot(page, `changes-comment-bar-${count}-${width}`);
        await pane.locator(".diff-sendbar-clear").click();
        await answerDialog(page, "Discard");
        await bar.waitFor({ state: "hidden" });
        await scroller.evaluate((node) => {
          node.scrollTop = 0;
        });
        await page
          .getByRole("button", { name: "Close Changes", exact: true })
          .click();
        await pane.waitFor({ state: "detached" });
        await expectHitCorners(page.locator("#conv-title"), { scroll: false });
        expect(errors).toEqual([]);
        await context.close();
      }
    }
  },
  async function test_changes_comments_survive_refresh(browser, base) {
    for (const width of [1280, 390]) {
      const { context, page, errors } = await openPage(browser, {
        viewport: { width, height: 844 },
      });
      let changed: ReturnType<typeof replacedFile> | null = replacedFile(
        "review.txt",
        ["First anchor", "Second anchor"],
      );
      await routeChanges(page, () => changed);
      await gotoRoot(page, base);
      const composer = page.locator("#input");
      await composer.fill("Composer draft");
      await composer.blur();
      const pane = await openChanges(page, base);
      const inputs = pane.locator(".diff-line-input");
      await plus(pane, 1, "new", "review.txt").click();
      await inputs.first().fill("Staged note");
      await plus(pane, 2, "new", "review.txt").click();
      await inputs.nth(1).fill("Still being typed  ");
      changed = null;
      const reread = page.waitForResponse((response) =>
        new URL(response.url()).pathname.endsWith("/diff"),
      );
      await page.evaluate(
        (agentId) =>
          dispatchEvent(
            new CustomEvent("recurse:ui-refresh", { detail: { agentId } }),
          ),
        rootAgentId(),
      );
      await (await reread).finished();
      const kept = async () => {
        await browserExpect(inputs.first()).toHaveValue("Staged note");
        await browserExpect(inputs.nth(1)).toHaveValue("Still being typed  ");
      };
      await kept();
      await browserExpect(inputs.nth(1)).toBeFocused();
      await pane.locator(".diff-sendbar-clear").click();
      await answerDialog(page, "Keep comments");
      await kept();
      await browserExpect(composer).toHaveValue("Composer draft");
      expect(errors).toEqual([]);
      await context.close();
    }
  },
  // Regression: #4483 comments on Changes stayed on "Submitting…" until a reload when the answer was lost.
  async function test_changes_comments_retry_after_a_lost_answer(
    browser,
    base,
  ) {
    const { context, page, errors } = await openPage(browser);
    const comment = "Say why this line changed";
    await routeChanges(page, () => replacedFile("lost.txt", ["New"]));
    const answers: number[] = [];
    await page.route(
      `**/api/conversations/${rootAgentId()}/deliver`,
      async (route) => {
        const first = !answers.length;
        const response = await route.fetch();
        answers.push(response.status());
        if (!first) await route.fulfill({ response });
      },
    );
    await page.clock.install();
    const pane = await openChanges(page, base);
    await plus(pane, 1, "new", "lost.txt").click();
    await pane.locator(".diff-line-input").fill(comment);
    const submit = pane.locator(".diff-sendbar-send");
    await submit.click();
    await browserExpect(submit).toHaveText("Submitting…");
    await browserExpect.poll(() => answers).toEqual([200]);
    await page.clock.runFor(60_000);
    await browserExpect(submit).toHaveText("Failed — retry");
    await submit.click();
    await browserExpect(pane.locator(".diff-sendbar.on")).toHaveCount(0);
    expect(answers).toEqual([200, 200]);
    await browserExpect(
      page.locator("#messages .msg.user", { hasText: comment }),
    ).toHaveCount(1);
    expect(errors).toEqual([]);
    await context.close();
  },
];
if (import.meta.main) await runBrowserTests([["changes-comments", tests]]);
