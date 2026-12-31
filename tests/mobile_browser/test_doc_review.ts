import { expect } from "bun:test";
import type { Browser, Locator, Page } from "playwright";
import { expect as browserExpect } from "playwright/test";
import {
  openPage,
  postFixture,
  runBrowserTests,
  screenshot,
  type BrowserTest,
} from "./harness";
import {
  commentHighlights,
  commentsOnServer,
  deliveredBy,
  dispatchArtifactSelection,
  publishedDoc,
  resolveArtifactComment,
  submitArtifactComments,
} from "./artifact_support";
import {
  filesSurface,
  openFiles,
  openListedFile,
  showFilesList,
} from "./files_support";
import { expectHitCorners } from "./page_checks";
import { selectAcross } from "./pointer_selection";

const sections = Array.from(
  { length: 28 },
  (_, index) =>
    `\n\n### Milestone ${index + 1}\n\nReview the notes with the team and agree on what to do next.`,
).join("");
const plan = (count: string, ...notes: string[]) =>
  `# Plan\n\nThere are ${count} decisions left.\n\nKeep this paragraph as it is.\n\n${notes.join("\n\n")}${sections}\n\nEnd of the plan.`;
const owner = "artifact-document-review";
const wideNote = "A note for the wide screen.";

const publishArtifact = (
  base: string,
  markdown: string,
  options: { id?: string; publishedAt?: string } = {},
): Promise<{ id: string; version: string }> =>
  postFixture(base, "publish-review-artifact", {
    agent: owner,
    markdown,
    ...options,
  });
const refresh = (page: Page) =>
  page.evaluate(
    (agentId) =>
      dispatchEvent(
        new CustomEvent("recurse:ui-refresh", { detail: { agentId } }),
      ),
    owner,
  );

async function openArtifact(
  browser: Browser,
  base: string,
  item: { id: string; owner: string },
  width = 1280,
) {
  const opened = await openPage(browser, {
    viewport: { width, height: 844 },
    touch: width < 700,
  });
  const { page } = opened;
  await page.goto(`${base}#agent=${item.owner}&artifact=${item.id}`);
  const pane = page.locator('.pane-col[data-pane="report"]');
  const doc = pane.locator(".report-doc");
  await doc.getByText("End of the plan.").waitFor();
  return { ...opened, pane, doc };
}

async function comparePrevious(pane: Locator, note: string) {
  await pane
    .getByRole("textbox", { name: "Doc text" })
    .getByText(note, { exact: true })
    .waitFor();
  await pane.getByRole("button", { name: "Version history" }).click();
  await pane
    .getByRole("menuitem", { name: "Show changes since previous version" })
    .click();
  await pane.locator("p.doc-diff-added", { hasText: note }).waitFor();
}

async function expectPinnedReviewed(pane: Locator, shot: string) {
  const page = pane.page();
  const phone = page.viewportSize()!.width < 700;
  const frame = phone ? pane : pane.locator(".pane-body");
  const reviewed = pane.getByRole("button", { name: "Reviewed", exact: true });
  const corner = async () => {
    await expectHitCorners(reviewed, { scroll: false });
    const outer = (await frame.boundingBox())!;
    const inner = (await reviewed.boundingBox())!;
    return {
      right: outer.x + outer.width - inner.x - inner.width,
      bottom: outer.y + outer.height - inner.y - inner.height,
    };
  };
  await reviewed.waitFor();
  await browserExpect(
    pane.getByRole("button", { name: "Edit", exact: true }),
  ).toHaveCount(0);
  const start = await corner();
  for (const gap of Object.values(start)) {
    expect(gap).toBeGreaterThan(0);
    expect(gap).toBeLessThan(32);
  }
  await screenshot(page, shot);
  await frame.evaluate((node) => node.scrollTo(0, node.scrollHeight));
  const last = pane.getByText("End of the plan.", { exact: true });
  await browserExpect(last).toBeInViewport({ ratio: 1 });
  const end = await corner();
  expect(end.right).toBeCloseTo(start.right, 0);
  expect(Math.abs(end.bottom - start.bottom)).toBeLessThanOrEqual(1);
  const { y, height } = (await last.boundingBox())!;
  expect(y + height).toBeLessThan((await reviewed.boundingBox())!.y);
  return reviewed;
}

async function openEditorOverReviewed(pane: Locator) {
  const page = pane.page();
  const heading = pane.getByRole("heading", {
    name: "Milestone 26",
    exact: true,
  });
  await selectAcross(heading);
  const editor = page.locator(".report-comment-popover");
  await editor.waitFor();
  const headingBottom = async () => {
    const box = (await heading.boundingBox())!;
    return box.y + box.height;
  };
  const target =
    page.viewportSize()!.height - (await editor.boundingBox())!.height - 24;
  await heading.hover({ position: { x: 2, y: 5 } });
  await page.mouse.wheel(0, Math.round((await headingBottom()) - target));
  await browserExpect
    .poll(async () => Math.abs((await headingBottom()) - target))
    .toBeLessThan(2);
  return editor;
}

async function commentAndMeasureBar(pane: Locator, editor: Locator) {
  await editor.getByRole("button", { name: "Comment" }).click();
  await editor.waitFor({ state: "hidden" });
  const bar = pane.locator(".doc-review-actions");
  await bar.locator(".report-sendbar.on").waitFor();
  await browserExpect(bar.locator(".doc-reviewed")).toHaveCount(1);
  const middles = await bar.evaluate((element) =>
    [...element.querySelectorAll(".report-sendbar-label, button")]
      .filter((item) => item.getClientRects().length)
      .map((item) => {
        const { left, width, top, height } = item.getBoundingClientRect();
        const middle = top + height / 2;
        const hit = document.elementFromPoint(left + width / 2, middle);
        return item.contains(hit) ? middle : NaN;
      }),
  );
  return Math.max(...middles) - Math.min(...middles);
}

export const tests: BrowserTest[] = [
  // Regression: #3699 refresh lost comment drafts; #3380 review highlights changes.
  async function test_file_changes_since_reviewed(browser, base) {
    const agent = "files-document-review";
    const publish = (text: string) =>
      postFixture(base, "publish-document-review", { agent, text });
    await publish(plan("three"));
    for (const [width, count, note] of [
      [1280, "two", wideNote],
      [412, "one", "One more line for phones."],
    ] as const) {
      const phone = width === 412;
      const { context, page, errors } = await openPage(browser, {
        viewport: { width, height: 844 },
        touch: phone,
      });
      await openFiles(page, base, agent);
      const pane = filesSurface(page);
      const doc = pane.locator(".files-markdown");
      const reader = pane.filter({ has: page.locator(".files-markdown") });
      const header = pane.locator(".doc-changes");
      const inserted = doc.locator("ins.doc-diff-added");
      await openListedFile(page, "plan.md");
      await doc.getByText("Keep this paragraph as it is.").waitFor();
      await browserExpect(header).toHaveCount(0);
      await publish(plan(count, note));
      if (!phone) {
        await showFilesList(page);
        await pane
          .locator('.files-card[aria-label="plan.md"]', {
            hasText: "2 versions",
          })
          .waitFor();
        await openListedFile(page, "plan.md");
      }
      await doc.locator("p.doc-diff-added", { hasText: note }).waitFor();
      await browserExpect(inserted).toHaveText(count);
      await browserExpect(doc).not.toContainText(phone ? wideNote : "three");
      await browserExpect(header).toContainText("New since");
      expect(
        await header
          .locator("select")
          .evaluate(
            (select: HTMLSelectElement) => select.selectedOptions[0]!.label,
          ),
      ).toStartWith(`Version ${phone ? 2 : 1} · `);
      if (phone) {
        const shot = `files-markdown-reviewed-${width}`;
        const reviewed = await expectPinnedReviewed(reader, shot);
        const editor = await openEditorOverReviewed(reader);
        await expectHitCorners(reviewed, { scroll: false });
        await page.setViewportSize({ width, height: 440 });
        await browserExpect
          .poll(async () => {
            const popover = (await editor.boundingBox())!;
            const review = (await reviewed.boundingBox())!;
            return (
              popover.y + popover.height <= review.y &&
              review.y + review.height <= 440
            );
          })
          .toBe(true);
        const field = editor.locator("textarea");
        const height = async () => (await field.boundingBox())!.height;
        const before = await height();
        const text =
          "Check the count.\nConfirm the dates.\nShare the next steps.\n";
        await field.pressSequentially(text);
        await browserExpect.poll(height).toBeGreaterThan(before);
        const refreshed = page.waitForResponse(
          (response) =>
            new URL(response.url()).pathname ===
              `/api/conversations/${agent}/files` && response.ok(),
        );
        await postFixture(base, "finish-document-review-turn", { agent });
        await refreshed;
        await browserExpect(field).toBeFocused();
        await browserExpect(field).toHaveValue(text);
        await expectHitCorners(reviewed, { scroll: false });
        expect(await commentAndMeasureBar(reader, editor)).toBeLessThan(2);
        await screenshot(page, `${shot}-comment`);
        await expectHitCorners(reviewed, { scroll: false });
        await reviewed.tap();
        await browserExpect(
          header.or(pane.locator(".doc-reviewed")),
        ).toHaveCount(0);
      } else {
        await expectPinnedReviewed(reader, `files-markdown-reviewed-${width}`);
        await doc.getByRole("heading").first().scrollIntoViewIfNeeded();
        for (const highlights of [1, 0]) {
          await browserExpect(inserted).toHaveCount(highlights);
          const quote = "are two decisions";
          await dispatchArtifactSelection(page, "mouse", quote, doc);
          const popover = page.locator(".report-comment-popover");
          await popover.locator("textarea").fill("Check this decision count");
          await popover.getByRole("button", { name: "Comment" }).click();
          expect(
            (await doc.locator("mark.report-cmark").allTextContents()).join(""),
          ).toBe(quote);
          expect(
            await deliveredBy(page, agent, () =>
              pane.getByRole("button", { name: "Submit comments" }).click(),
            ),
          ).toEndWith(
            `- line 2, chars 11-28:\n> ${quote}\nCheck this decision count`,
          );
          await showFilesList(page);
          await openListedFile(page, "plan.md");
          await doc.getByText(note).waitFor();
        }
      }
      await doc.getByText(note).waitFor();
      await browserExpect(
        header.or(doc.locator(".doc-diff-added")),
      ).toHaveCount(0);
      expect(errors).toEqual([]);
      await context.close();
    }
  },
  // Regression: #4207 a publish dropped Edit mid-press; #4167 same-second publishes compared the wrong Doc.
  async function test_artifact_changes_since_reviewed(browser, base) {
    const publishedAt = "2026-08-01T12:00:01Z";
    const older = await publishArtifact(base, plan("two"), { publishedAt });
    const { id } = older;
    const seen = await publishArtifact(base, plan("three"), {
      id,
      publishedAt,
    });
    expect(older.version < seen.version).toBe(true);
    const { page, pane, doc, errors } = await openArtifact(browser, base, {
      id,
      owner,
    });
    const inserted = doc.locator("ins.doc-diff-added");
    await browserExpect(pane.locator(".doc-changes")).toHaveCount(0);
    await pane.getByRole("button", { name: "Edit", exact: true }).hover();
    await page.mouse.down();
    await page.route(
      `${base}api/artifacts/${id}/file?*`,
      async (route) => {
        await page.mouse.up();
        await route.continue();
      },
      { times: 1 },
    );
    await publishArtifact(base, plan("two", wideNote), { id });
    await refresh(page);
    await comparePrevious(pane, wideNote);
    const compare = pane.locator(".doc-changes select");
    await browserExpect(compare).toHaveValue(seen.version);
    await browserExpect(inserted).toHaveText("two");
    await compare.selectOption(older.version);
    await browserExpect(inserted).toHaveCount(0);
    await browserExpect(doc.locator("p.doc-diff-added")).toHaveCount(1);
    await compare.selectOption(seen.version);
    for (const highlights of [1, 0]) {
      await browserExpect(inserted).toHaveCount(highlights);
      const quote = "are two decisions";
      await doc.getByRole("heading", { name: "Plan", exact: true }).click();
      await selectAcross(
        doc.getByText("There are two decisions left.", { exact: true }),
        quote,
      );
      const popover = page.locator(".report-comment-popover");
      await popover.locator("textarea").fill("Check this decision count");
      await popover.getByRole("button", { name: "Comment" }).click();
      expect(
        await deliveredBy(page, owner, () => submitArtifactComments(page)),
      ).toMatch(
        /- comment [0-9a-f]{16}, line 2, chars 11-28:\n> are two decisions\nCheck this decision count$/,
      );
      await browserExpect.poll(() => commentHighlights(page)).toEqual([quote]);
      const undo = pane.getByRole("button", { name: /^Undo resolving/ });
      await browserExpect(undo).toHaveCount(0);
      expect(await resolveArtifactComment(page, quote)).toContain(
        "Check this decision count",
      );
      await browserExpect(undo).toBeEnabled();
      if (highlights) await pane.locator(".doc-reviewed:not([inert])").click();
    }
    await browserExpect(
      pane.locator(".doc-changes, .doc-diff-added"),
    ).toHaveCount(0);
    await browserExpect(doc).toContainText(wideNote);
    expect(errors).toEqual([]);
  },
  async function test_artifact_reviewed_button_stays_pinned(
    browser,
    base,
    data,
  ) {
    const item = await publishedDoc(data, "Pinned review", plan("two"));
    const checked: string[] = [];
    const notes: string[] = [];
    for (const width of [1280, 390]) {
      const { context, page, pane, doc, errors } = await openArtifact(
        browser,
        base,
        item,
        width,
      );
      const note = `Follow-up at ${width}.`;
      notes.push(note);
      await item.publish(plan("one", ...notes));
      await doc.getByText(note, { exact: true }).waitFor();
      await pane.getByRole("button", { name: "Edit", exact: true }).click();
      await comparePrevious(pane, note);
      const shot = `artifact-markdown-reviewed-${width}`;
      const reviewed = await expectPinnedReviewed(pane, shot);
      const editor = await openEditorOverReviewed(pane);
      await expectHitCorners(reviewed, { scroll: false });
      await editor.locator("textarea").fill(`Check this at ${width}`);
      expect(await commentAndMeasureBar(pane, editor)).toBeLessThan(2);
      await screenshot(page, `${shot}-comment`);
      await expectHitCorners(reviewed, { scroll: false });
      if (width < 700) await reviewed.tap();
      else {
        await reviewed.press("Enter");
        const body = pane.locator(".pane-body");
        await browserExpect(body).toBeFocused();
        const look = () =>
          body.evaluate((element) => {
            const { outline, boxShadow, borderColor, backgroundColor } =
              getComputedStyle(element);
            return [outline, boxShadow, borderColor, backgroundColor];
          });
        const focused = await look();
        await page.keyboard.press("Tab");
        await browserExpect(body).not.toBeFocused();
        expect(await look()).not.toEqual(focused);
      }
      await browserExpect(
        pane.locator(".doc-reviewed, .doc-changes, .doc-diff-added"),
      ).toHaveCount(0);
      await browserExpect(doc.getByText(note, { exact: true })).toBeVisible();
      await submitArtifactComments(page);
      await resolveArtifactComment(page, "Milestone 26");
      checked.push(`resolved Check this at ${width}`);
      await browserExpect
        .poll(() => commentsOnServer(item))
        .toEqual([...checked].sort());
      expect(errors).toEqual([]);
      await context.close();
    }
  },
];
if (import.meta.main) await runBrowserTests([["files-comments", tests]]);
