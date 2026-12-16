import { expect } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import * as artifacts from "../../src/artifacts";
import {
  openPage,
  rootAgentId,
  runBrowserTests,
  screenshot,
  type BrowserTest,
} from "./harness";
import { gotoRoot } from "./app_page";
import { openPhonePane } from "./pane_layout";
import {
  ARTIFACT,
  ARTIFACT_VERSION,
  dispatchArtifactSelection,
  dispatchArtifactTap,
  routeArtifacts,
  stageArtifactComment,
} from "./artifact_support";
import { answerDialog } from "./page_checks";

export const tests: BrowserTest[] = [
  // Regression: #4130 switching agents asked to discard staged Artifact comments; #4122 copying text counted as an unsent comment; #4115 typing sent a stray Chat message; #3328 submitting comments hid the Artifact pane.
  async function test_artifact_comments_keep_pane_open(browser, base, data) {
    const store = {
      artifactsDir: join(data, "data", "artifact_repos"),
      trashDir: join(data, "data", "trash"),
    };
    const owner = rootAgentId();
    const artifact = await artifacts.create(store, {
      owner,
      title: "Commented document",
    });
    const path = join(String(artifact.repo_path), "index.md");
    for (const phone of [false, true]) {
      await writeFile(
        path,
        "# Review document\n\n" +
          Array.from(
            { length: 5 },
            (_, n) => `Selection anchor ${n + 1}.`,
          ).join("\n\n"),
      );
      await artifacts.publish(store, owner, String(artifact.id));
      const { context, page, errors } = await openPage(browser, {
        viewport: { width: phone ? 412 : 1280, height: 844 },
        touch: phone,
      });
      const other = !phone
        ? String(
            (
              await (
                await page.request.post(`${base}api/conversations`, {
                  data: { parent: null, title: "Comment navigation" },
                })
              ).json()
            ).id,
          )
        : null;
      await page.goto(`${base}#agent=${owner}&artifact=${artifact.id}`);
      const pane = page.locator('.pane-col[data-pane="report"]');
      await pane.getByRole("heading", { name: "Review document" }).waitFor();
      if (!phone) {
        await page.locator('.rail-btn[data-pane="tips"]').click();
        await page.locator('.rail-btn[data-pane="report"]').click();
      }
      const reply = `Artifact comments accepted ${phone ? "phone" : "desktop"}`;
      await pane.getByText("Selection anchor 1.").click({ clickCount: 3 });
      const field = page.locator("#report-selection-comment");
      await field.waitFor();
      await context.grantPermissions(["clipboard-read"]);
      await page.keyboard.press("Control+c");
      expect(
        await page.evaluate(() => navigator.clipboard.readText()),
      ).toContain("Selection anchor 1");
      await field.click();
      await page.keyboard.type("Say it explicitly");
      await page.keyboard.press("Enter");
      expect(await field.inputValue()).toBe("Say it explicitly\n");
      expect(await pane.locator(".report-sendbar-label").innerText()).toBe(
        "1 comment",
      );
      await screenshot(page, `selection-comment-${phone ? 412 : 1280}`);
      await page.keyboard.press("Escape");
      await field.waitFor({ state: "hidden" });
      for (let n = 2; n <= 5; n++) {
        await pane.getByText(`Selection anchor ${n}.`).click({ clickCount: 3 });
        await field.fill(n === 5 ? `Reply only ${reply}` : `Note ${n}`);
        if (n < 5) await page.locator(".report-comment-popover-submit").click();
      }
      if (other) {
        await page.locator(`.agent[data-id="${other}"]`).click();
        expect(
          await page.locator("dialog.confirm-dialog").isVisible(),
        ).toBeFalse();
        await page.locator(`.agent.selected[data-id="${other}"]`).waitFor();
        await page.goBack();
        await pane.getByRole("heading", { name: "Review document" }).waitFor();
        expect(await pane.locator(".report-comment").count()).toBe(5);
        await pane
          .getByRole("button", { name: "Edit comment: Note 2" })
          .click();
        await field.fill("Revised note");
      }
      const prompts: string[] = [];
      page.on("dialog", async (dialog) => {
        prompts.push(dialog.type());
        await dialog.accept();
      });
      await page.reload();
      expect(prompts).toEqual([]);
      if (other)
        await pane
          .getByRole("button", { name: "Edit comment: Revised note" })
          .waitFor();
      await pane.getByRole("heading", { name: "Review document" }).waitFor();
      await pane
        .getByRole("button", { name: "Edit comment: Say it explicitly" })
        .waitFor();
      expect(await pane.locator(".report-comment").count()).toBe(5);
      await pane.locator('.pane-body[aria-busy="false"]').waitFor();
      if (!phone) await page.locator("#pending-comments summary").click();
      await screenshot(page, `restored-comments-${phone ? 412 : 1280}`);
      await writeFile(path, "# Revised document\n\nAll anchors removed.");
      await artifacts.publish(store, owner, String(artifact.id));
      await pane
        .getByText("Newer content is available.", { exact: false })
        .waitFor();
      expect(await pane.locator(".report-comment").count()).toBe(5);
      expect(
        await pane
          .getByRole("heading", { name: "Review document" })
          .isVisible(),
      ).toBeTrue();
      let release = () => {};
      const gate = new Promise<void>((resolve) => (release = resolve));
      await page.route(
        `**/api/conversations/${owner}/deliver`,
        async (route) => {
          await gate;
          await route.continue();
        },
      );
      const delivered = page.waitForResponse(
        (response) =>
          new URL(response.url()).pathname ===
          `/api/conversations/${owner}/deliver`,
      );
      void delivered.catch(() => {});
      try {
        await pane.locator(".report-sendbar-send").click();
        expect(await pane.isVisible()).toBeTrue();
        const pending = page.locator("[data-comment-send]");
        await pending.waitFor({ state: "attached" });
        expect(await pending.textContent()).toContain("Say it explicitly");
        expect(await pending.textContent()).toContain("Selection anchor 5");
      } finally {
        release();
      }
      expect((await delivered).ok()).toBeTrue();
      await page.unroute(`**/api/conversations/${owner}/deliver`);
      await page
        .locator(".msg.assistant", { hasText: reply })
        .waitFor({ state: "attached" });
      await pane.getByRole("heading", { name: "Revised document" }).waitFor();
      expect(await pane.locator(".report-comment").count()).toBe(0);
      expect(await pane.isVisible()).toBeTrue();
      await page.reload();
      await pane.getByRole("heading", { name: "Revised document" }).waitFor();
      expect(await pane.isVisible()).toBeTrue();
      await pane.getByText("All anchors removed.").click({ clickCount: 3 });
      await field.waitFor();
      await screenshot(page, `bare-selection-${phone ? 412 : 1280}`);
      expect(await pane.locator(".report-sendbar").isVisible()).toBeFalse();
      if (other) {
        await page.locator(`.agent[data-id="${other}"]`).click();
        await page.locator(`.agent.selected[data-id="${other}"]`).waitFor();
        await page.locator(`.agent[data-id="${owner}"]`).click();
        await pane.getByRole("heading", { name: "Revised document" }).waitFor();
        expect(await pane.isVisible()).toBeTrue();
        expect(
          (await page.request.delete(`${base}api/conversations/${other}`)).ok(),
        ).toBeTrue();
      }
      expect(errors).toEqual([]);
      await context.close();
    }
    await artifacts.deleteArtifact(
      store,
      owner,
      String(artifact.id),
      String((await artifacts.get(store, owner, String(artifact.id))).version),
    );
  },
  async function test_artifact_comment_preserves_reader_scroll(browser, base) {
    const { context, page, errors } = await openPage(browser, {
      viewport: { width: 390, height: 844 },
      touch: true,
    });
    const paragraphs = Array.from(
      { length: 80 },
      (_, i) => `Paragraph ${i}: long artifact body.`,
    );
    paragraphs.splice(40, 0, "Reader anchor");
    await routeArtifacts(
      page,
      base,
      `# Browser artifact\n\n${paragraphs.join("\n\n")}`,
    );
    await gotoRoot(page, base);
    await page.locator(".agent").first().waitFor();
    await openPhonePane(page, "Artifacts");
    await page
      .locator(".report-doc p", { hasText: "Reader anchor" })
      .scrollIntoViewIfNeeded();
    await page.evaluate(
      "new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))",
    );
    const paneBody = page.locator('.pane-col[data-pane="report"]');
    const readerScroll = await paneBody.evaluate(
      (element) =>
        (globalThis as any).getComputedStyle(element) &&
        (element as any).scrollTop,
    );
    expect(readerScroll).toBeGreaterThan(0);
    await dispatchArtifactSelection(page, "touch", "Reader anchor");
    await page.waitForFunction(
      "getSelection()?.toString() === 'Reader anchor'",
    );
    const popover = page.locator(".report-comment-popover:not([hidden])");
    await popover.waitFor();
    await popover.locator("textarea").fill("keep my place");
    await popover.locator(".report-comment-popover-submit").click();
    await page.waitForFunction(
      "document.activeElement?.classList.contains('report-comment-edit')",
    );
    expect(
      Math.abs(
        (await paneBody.evaluate((element) => (element as any).scrollTop)) -
          readerScroll,
      ),
    ).toBeLessThanOrEqual(1);
    expect(errors).toEqual([]);
    await context.close();
  },
  // Regression: #2351 send bar floated above the desktop pane bottom; #3750 phone bar wrapped Submit onto a second row at 390 px
  async function test_artifact_send_bar_meets_pane_bottom(browser, base) {
    const paragraphs = Array.from(
      { length: 60 },
      (_, i) => `Paragraph ${i}: long artifact body.`,
    );
    for (const width of [1280, 390, 412]) {
      const phone = width < 700;
      const { context, page, errors } = await openPage(browser, {
        viewport: { width, height: phone ? 844 : 800 },
        touch: phone,
      });
      await routeArtifacts(
        page,
        base,
        `# Browser artifact\nVisible body.\n\n${paragraphs.join("\n\n")}`,
      );
      await gotoRoot(page, base);
      await page.locator(".agent").first().waitFor();
      await page.evaluate((id) => {
        (globalThis as any).location.hash = `artifact=${id}`;
      }, ARTIFACT.id);
      const pane = page.locator('.pane-col[data-pane="report"]');
      await pane.getByText("Visible body.").click({ clickCount: 3 });
      const popover = page.locator(".report-comment-popover:not([hidden])");
      await popover.waitFor();
      await popover.locator("textarea").fill("bar placement");
      await popover.locator(".report-comment-popover-submit").click();
      const bar = page.locator(".report-sendbar.on");
      await bar.waitFor();
      await pane.getByText(paragraphs[0]!).click({ clickCount: 3 });
      await popover.waitFor();
      await popover.locator("textarea").fill("second comment");
      await popover.locator(".report-comment-popover-submit").click();
      await bar.locator(".report-sendbar-label", { hasText: "2" }).waitFor();
      await pane
        .locator(".report-doc p", { hasText: "Paragraph 30:" })
        .scrollIntoViewIfNeeded();
      await page.evaluate(
        "new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))",
      );
      const parts = [
        ".report-sendbar-label",
        ".report-sendbar-clear",
        ".report-sendbar-send",
      ].map((selector) => bar.locator(selector));
      const rows = await Promise.all(
        parts.map((part) =>
          part.evaluate((element) => {
            const box = element.getBoundingClientRect();
            return Math.round(box.top + box.height / 2);
          }),
        ),
      );
      expect(new Set(rows).size).toBe(1);
      if (phone)
        for (const button of parts.slice(1))
          expect(
            await button.evaluate((element) => {
              const box = element.getBoundingClientRect();
              return [
                [box.left + 8, box.top + 8],
                [box.right - 8, box.top + 8],
                [box.left + 8, box.bottom - 8],
                [box.right - 8, box.bottom - 8],
              ].map(([x, y]) =>
                element.contains(
                  element.ownerDocument.elementFromPoint(x!, y!),
                ),
              );
            }),
          ).toEqual([true, true, true, true]);
      if (process.env.RECURSE_BROWSER_SCREENSHOT_DIR)
        await page.screenshot({
          path: `${process.env.RECURSE_BROWSER_SCREENSHOT_DIR}/comment-bar-${width}.png`,
        });
      const [paneBox, barBox] = await Promise.all([
        pane.boundingBox(),
        bar.boundingBox(),
      ]);
      expect(
        Math.abs(barBox!.y + barBox!.height - (paneBox!.y + paneBox!.height)),
      ).toBeLessThanOrEqual(1);
      expect(errors).toEqual([]);
      await context.close();
    }
  },
  // Regression: #3247 refresh must not reopen a submitted pane over comment retry controls.
  async function test_artifact_comment_pointer_flow(browser, base) {
    const { context, page, errors } = await openPage(browser, {
      viewport: { width: 1280, height: 844 },
      touch: true,
    });
    await routeArtifacts(page, base);
    const submissions: any[] = [];
    let attempts = 0;
    await page.route(
      `${base}api/conversations/${rootAgentId()}/deliver`,
      (route) => {
        attempts++;
        submissions.push(route.request().postDataJSON());
        if (attempts === 1 || attempts === 3)
          return route.fulfill({ status: 500, json: { detail: "retry" } });
        return route.fulfill({ json: { steer: false } });
      },
    );
    await gotoRoot(page, base);
    await page.locator('.rail-btn[data-pane="report"]').click();
    await page
      .locator('#dock .dv-tab[data-dock-panel="report"] button')
      .click();
    await page
      .locator('.pane-col[data-pane="report"]')
      .waitFor({ state: "detached" });
    await page.locator('.rail-btn[data-pane="tips"]').click();
    await page.locator('.rail-btn[data-pane="report"]').click();
    await page.locator('.pane-col[data-pane="report"] .report-doc').waitFor();
    await page.locator(".report-doc", { hasText: "Visible body" }).waitFor();
    await dispatchArtifactSelection(page, "touch");
    let popover = page.locator(".report-comment-popover:not([hidden])");
    await popover.waitFor();
    await popover.locator("textarea").fill("draft survives tap");
    const caret = await popover
      .locator("textarea")
      .evaluate((node: any) => [node.selectionStart, node.selectionEnd]);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForFunction(
      () =>
        (globalThis as any).document.querySelectorAll(".pane-col").length === 1,
    );
    expect(
      await page.locator(".pane-col.mobile-active").getAttribute("data-pane"),
    ).toBe("report");
    expect(await popover.locator("textarea").inputValue()).toBe(
      "draft survives tap",
    );
    expect(
      await popover
        .locator("textarea")
        .evaluate((node: any) => node.ownerDocument.activeElement === node),
    ).toBeTrue();
    expect(
      await popover
        .locator("textarea")
        .evaluate((node: any) => [node.selectionStart, node.selectionEnd]),
    ).toEqual(caret);
    await dispatchArtifactTap(page, "touch");
    expect(await popover.isVisible()).toBeTrue();
    expect(await popover.locator("textarea").inputValue()).toBe(
      "draft survives tap",
    );
    await page.locator(".report-comment-popover-cancel").click();
    expect(await page.locator(".report-comment").count()).toBe(0);
    await dispatchArtifactSelection(page, "touch");
    await page.locator(".report-comment-popover:not([hidden])").waitFor();
    await page.locator(".report-comment-popover textarea").fill("first note");
    await page.locator(".report-comment-popover-submit").click();
    expect(await page.locator(".report-comment").count()).toBe(1);
    await page.waitForFunction(
      "document.activeElement?.classList.contains('report-comment-edit') && !getSelection()?.toString()",
    );
    await dispatchArtifactSelection(page, "touch", "Browser artifact");
    const stagedPopover = page.locator(".report-comment-popover:not([hidden])");
    await stagedPopover.waitFor();
    await stagedPopover.locator("textarea").fill("draft with staged comment");
    await dispatchArtifactTap(page, "touch");
    expect(await page.locator(".report-comment").count()).toBe(1);
    expect(await stagedPopover.locator("textarea").inputValue()).toBe(
      "draft with staged comment",
    );
    await page.locator(".report-comment-popover-cancel").click();
    await dispatchArtifactSelection(page, "touch", "Browser artifact");
    await page.locator(".report-comment-popover:not([hidden])").waitFor();
    await page.locator(".report-comment-popover textarea").fill("second note");
    await page.locator(".report-comment-popover-submit").click();
    expect(await page.locator(".report-comment").count()).toBe(2);
    await page.locator(".report-sendbar-send").click();
    expect(
      await page.locator('.pane-col[data-pane="report"]').isVisible(),
    ).toBeTrue();
    await page
      .getByRole("button", { name: "Close Artifacts", exact: true })
      .click();
    const pending = page.locator("[data-comment-send]");
    const failure = pending.getByRole("alert");
    await failure.waitFor();
    expect(await pending.textContent()).toContain("first note");
    expect(await pending.textContent()).toContain("second note");
    await failure.getByRole("button", { name: "Retry" }).click();
    await pending.waitFor({ state: "detached" });
    expect(submissions.length).toBe(2);
    expect(submissions[1].client_message_id).toBe(
      submissions[0].client_message_id,
    );
    const payload = String(submissions[0].content);
    expect(payload).toContain(ARTIFACT.title);
    expect(payload).toContain(ARTIFACT.id);
    expect(payload).toContain(ARTIFACT_VERSION);
    expect(payload).toContain(
      `$CHAT_DATA_DIR/artifact_repos/${rootAgentId()}/${ARTIFACT.id}`,
    );
    expect(payload).toContain("first note");
    expect(payload).toContain("second note");
    await page.locator("#pane-fab").click();
    await page.locator('.pane-menu-item[data-pane="report"]').click();
    await page.locator('.pane-col[data-pane="report"] .report-doc').waitFor();
    await stageArtifactComment(
      page,
      "touch",
      "Visible body",
      "Discard this note",
    );
    await page.locator(".report-sendbar-send").click();
    expect(
      await page.locator('.pane-col[data-pane="report"]').isVisible(),
    ).toBeTrue();
    await page
      .getByRole("button", { name: "Close Artifacts", exact: true })
      .click();
    const refreshed = page.waitForResponse(
      (response) =>
        response.request().method() === "GET" &&
        new URL(response.url()).pathname ===
          `/api/conversations/${rootAgentId()}`,
    );
    await page.evaluate("window.dispatchEvent(new Event('focus'))");
    await (await refreshed).finished();
    const discarded = page.locator("[data-comment-send]");
    await discarded.getByRole("button", { name: "Discard" }).click();
    await answerDialog(page, "Discard");
    await discarded.waitFor({ state: "detached" });
    expect(attempts).toBe(3);
    expect(errors).toEqual([]);
    await context.close();
  },
];

if (import.meta.main) await runBrowserTests([["artifact-comments", tests]]);
