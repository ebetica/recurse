import { expect } from "bun:test";
import { expect as browserExpect } from "playwright/test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import * as artifacts from "../../src/extensions/plugins/artifacts";
import {
  captureErrors,
  postFixture,
  rootAgentId,
  runBrowserTests,
  type BrowserTest,
} from "./harness";
import {
  commentHighlights,
  dispatchArtifactSelection,
  resolveArtifactComment,
  submitArtifactComments,
} from "./artifact_support";

export const tests: BrowserTest[] = [
  // Regression: #4563 Closing a Doc opened at its address reopened it on the first phone tap.
  async function test_close_linked_doc_once(browser, base) {
    const { agent, id } = await postFixture(base, "seed-artifact-sections", {
      markdown: "# Survey results",
    });
    const page = await browser.newPage({
      viewport: { width: 412, height: 844 },
      isMobile: true,
      hasTouch: true,
    });
    const conversation = `${base}#agent=${agent}`;
    await page.goto(`${conversation}&artifact=${id}`);
    const doc = page.getByRole("heading", { name: "Survey results" });
    await doc.waitFor();
    await page.getByRole("button", { name: "Close Artifacts" }).tap();
    await browserExpect(page).toHaveURL(conversation);
    await browserExpect(doc).toBeHidden();
    await browserExpect(
      page.getByRole("button", { name: "More actions", exact: true }),
    ).toBeFocused();
    await page.goBack();
    await browserExpect(page.locator("html")).toHaveClass(/\bphone-list\b/);
    await page.close();
  },
  // Feature: #3434 linked Artifacts retain their own Back trail and reading positions.
  async function test_linked_artifact_history(browser, base, data) {
    const store = {
      artifactsDir: join(data, "data", "artifact_repos"),
      trashDir: join(data, "data", "trash"),
    };
    const owner = rootAgentId();
    const documents = await Promise.all(
      ["Trail start", "Linked middle", "Linked end"].map((title) =>
        artifacts.create(store, { owner, title }),
      ),
    );
    const [a, b, c] = documents;
    const paragraphs = Array.from(
      { length: 40 },
      (_, n) => `Reading paragraph ${n}.\n\n`,
    ).join("");
    const sources = [
      `# Trail start\n\n[Reading position](#reading-position)\n\n${paragraphs}## Reading position\n\n[Open middle](#artifact=${b!.id}&section=middle-section)\n\n${paragraphs}`,
      `# Linked middle\n\n${paragraphs}## Middle section\n\n[Open end](#artifact=${c!.id})\n\n${paragraphs}`,
      "# Linked end\n\nEnd of the linked trail.\n",
    ];
    for (const [index, document] of documents.entries()) {
      await writeFile(
        join(String(document.repo_path), "index.md"),
        sources[index]!,
      );
      await artifacts.publish(store, owner, String(document.id));
    }
    for (const width of [1280, 412]) {
      await writeFile(join(String(a!.repo_path), "index.md"), sources[0]!);
      await artifacts.publish(store, owner, String(a!.id));
      const phone = width === 412;
      const context = await browser.newContext({
        viewport: { width, height: 844 },
        isMobile: phone,
        hasTouch: phone,
      });
      const page = await context.newPage();
      const errors = captureErrors(page);
      const previous = !phone
        ? String(
            (
              await (
                await page.request.post(`${base}api/conversations`, {
                  data: { parent: null, title: "Before the Artifact trail" },
                })
              ).json()
            ).id,
          )
        : null;
      const conversationRead = Promise.withResolvers<void>();
      if (previous) {
        await page.goto(`${base}#agent=${previous}`);
        await page.locator(`.agent.selected[data-id="${previous}"]`).waitFor();
        await page.route(
          (url) =>
            url.pathname === `/api/conversations/${owner}` &&
            url.searchParams.has("focused"),
          async (route) => {
            await conversationRead.promise;
            await route.continue();
          },
        );
      }
      const pane = page.locator('.pane-col[data-pane="report"]');
      const start = pane.getByRole("heading", {
        name: "Trail start",
        exact: true,
        level: 1,
      });
      const middle = pane.getByRole("heading", {
        name: "Middle section",
        exact: true,
      });
      try {
        await page.goto(`${base}#agent=${owner}&artifact=${a!.id}`);
        await start.waitFor();
      } finally {
        conversationRead.resolve();
      }
      await pane
        .getByRole("link", { name: "Reading position", exact: true })
        .click();
      await browserExpect(
        pane.getByRole("heading", { name: "Reading position", exact: true }),
      ).toBeInViewport();
      const link = pane.getByRole("link", { name: "Open middle", exact: true });
      const position = await link.evaluate(
        (element) => element.getBoundingClientRect().top,
      );
      await link.click();
      await middle.waitFor();
      await browserExpect(middle).toBeInViewport();
      await dispatchArtifactSelection(
        page,
        phone ? "touch" : "mouse",
        "Middle section",
        pane.locator(".report-doc"),
      );
      const popover = page.locator(".report-comment-popover:not([hidden])");
      await popover
        .locator("textarea")
        .fill("Keep this linked-document comment");
      await popover.locator(".report-comment-popover-submit").click();
      await submitArtifactComments(page, phone ? "touch" : "mouse");
      const middleUrl = page.url();
      await page.goBack();
      await start.waitFor();
      await browserExpect(pane.locator(".comment-thread")).toHaveCount(0);
      await browserExpect.poll(() => commentHighlights(page)).toEqual([]);
      await page.goForward();
      await page.waitForURL(middleUrl);
      await browserExpect
        .poll(() => commentHighlights(page))
        .toEqual(["Middle section"]);
      await resolveArtifactComment(page, "Middle section");
      await browserExpect.poll(() => commentHighlights(page)).toEqual([]);
      await writeFile(
        join(String(a!.repo_path), "index.md"),
        sources[0]!.replace("# Trail start", "# Updated trail start"),
      );
      await artifacts.publish(store, owner, String(a!.id));
      if (previous) await page.clock.install();
      await page.reload();
      await middle.waitFor();
      await browserExpect(middle).toBeInViewport();
      if (previous) {
        await pane.locator(".pane-body").evaluate((element) => {
          element.scrollTop -= 100;
        });
        const readingPosition = await middle.evaluate(
          (element) => element.getBoundingClientRect().top,
        );
        await page.locator(`.agent[data-id="${previous}"]`).click();
        await page.locator(`.agent.selected[data-id="${previous}"]`).waitFor();
        await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
        await page.goBack();
        await pane
          .locator('.pane-body[aria-busy="false"] .report-doc h2')
          .filter({ hasText: "Middle section" })
          .waitFor({ state: "attached" });
        await page.clock.resume();
        await middle.waitFor();
        await browserExpect
          .poll(() =>
            middle.evaluate((element) => element.getBoundingClientRect().top),
          )
          .toBe(readingPosition);
      }
      await pane.getByRole("link", { name: "Open end", exact: true }).click();
      await pane
        .getByRole("heading", { name: "Linked end", exact: true, level: 1 })
        .waitFor();
      await page.goBack();
      await middle.waitFor();
      await browserExpect(middle).toBeInViewport();
      await page.goBack();
      await start.waitFor();
      await browserExpect
        .poll(() =>
          link.evaluate((element) => element.getBoundingClientRect().top),
        )
        .toBe(position);
      await link.click();
      await middle.waitFor();
      await page.goBack();
      await start.waitFor();
      await browserExpect
        .poll(() =>
          link.evaluate((element) => element.getBoundingClientRect().top),
        )
        .toBe(position);
      await link.click();
      await middle.waitFor();
      await pane
        .getByRole("combobox", { name: "Select artifact", exact: true })
        .selectOption(String(a!.id));
      await pane
        .getByRole("heading", {
          name: "Updated trail start",
          exact: true,
          level: 1,
        })
        .waitFor();
      if (phone) {
        await page.goBack();
        await browserExpect(page.locator("#panes")).not.toHaveClass(/\bon\b/);
        await page.goBack();
        await browserExpect(page.locator("html")).toHaveClass(/\bphone-list\b/);
      } else {
        await page.goBack();
        await page.locator(`.agent.selected[data-id="${previous}"]`).waitFor();
      }
      expect(errors).toEqual([]);
      await context.close();
    }
  },
];

if (import.meta.main) await runBrowserTests([["artifact-history", tests]]);
