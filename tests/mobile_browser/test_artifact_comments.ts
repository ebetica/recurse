import { expect } from "bun:test";
import { expect as browserExpect } from "playwright/test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import * as artifacts from "../../src/artifacts";
import {
  addComment,
  listComments,
  updateComment,
} from "../../src/artifacts/index";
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
import { answerDialog, expectHitCorners } from "./page_checks";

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
      await pane
        .locator(".report-doc")
        .getByText("Selection anchor 1.")
        .click({ clickCount: 3 });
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
        await pane
          .locator(".report-doc")
          .getByText(`Selection anchor ${n}.`)
          .click({ clickCount: 3 });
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
        expect(
          await pane
            .locator(".report-comment:not(.report-comment-sent)")
            .count(),
        ).toBe(5);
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
      expect(
        await pane.locator(".report-comment:not(.report-comment-sent)").count(),
      ).toBe(5);
      await pane.locator('.pane-body[aria-busy="false"]').waitFor();
      if (!phone) await page.locator("#pending-comments summary").click();
      await screenshot(page, `restored-comments-${phone ? 412 : 1280}`);
      await writeFile(path, "# Revised document\n\nAll anchors removed.");
      await artifacts.publish(store, owner, String(artifact.id));
      await pane
        .getByText("Newer content is available.", { exact: false })
        .waitFor();
      expect(
        await pane.locator(".report-comment:not(.report-comment-sent)").count(),
      ).toBe(5);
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
        await browserExpect
          .poll(
            async () =>
              (
                await listComments(store, owner, String(artifact.id), {
                  id: "operator",
                })
              ).filter((item) => item.status === "draft").length,
          )
          .toBe(5);
      } finally {
        release();
      }
      expect((await delivered).ok()).toBeTrue();
      await page.locator("[data-comment-send]").waitFor({ state: "detached" });
      await page.unroute(`**/api/conversations/${owner}/deliver`);
      await page
        .locator(".msg.assistant", { hasText: reply })
        .waitFor({ state: "attached" });
      await pane.getByRole("heading", { name: "Revised document" }).waitFor();
      await browserExpect(pane.locator(".report-comment-body")).toHaveCount(0);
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
  // Regression: #4315 a refresh retried a failed draft before Retry. Regression: #4316 Agent replies kept resolved passages underlined. Feature: #4304 Artifact comments are saved with the Artifact, follow the operator to another device and resolve on Submit.
  async function test_artifact_comments_stay_on_the_artifact(
    browser,
    base,
    data,
  ) {
    const store = {
      artifactsDir: join(data, "data", "artifact_repos"),
      trashDir: join(data, "data", "trash"),
    };
    const owner = rootAgentId();
    const artifact = await artifacts.create(store, {
      owner,
      title: "Shared comments",
    });
    await writeFile(
      join(String(artifact.repo_path), "index.md"),
      "# Shared review\n\nAlpha anchor.\n\nGamma anchor.\n\nDelta anchor.\n\nEpsilon anchor.",
    );
    await artifacts.publish(store, owner, String(artifact.id));
    const other = await artifacts.create(store, { owner, title: "Other" });
    await writeFile(
      join(String(other.repo_path), "index.md"),
      "# Other notes\n\nBeta anchor.",
    );
    await artifacts.publish(store, owner, String(other.id));
    const url = `${base}#agent=${owner}&artifact=${artifact.id}`;
    const open = async (width: number) => {
      const opened = await openPage(browser, {
        viewport: { width, height: 844 },
        touch: width < 700,
      });
      await opened.page.goto(url);
      const pane = opened.page.locator('.pane-col[data-pane="report"]');
      await pane.getByRole("heading", { name: "Shared review" }).waitFor();
      return { ...opened, pane };
    };
    const laptop = await open(1280);
    const phone = await open(412);
    const listed = async (id = artifact.id) =>
      (
        await (
          await laptop.page.request.get(
            `${base}api/artifacts/${id}/comments?agent=${owner}`,
          )
        ).json()
      ).comments
        .map((item: any) => `${item.status}: ${item.text}`)
        .sort();
    const until = (expected: string[], id = artifact.id) =>
      browserExpect.poll(() => listed(id)).toEqual([...expected].sort());
    const stage = async (side: typeof laptop, text: string, note: string) => {
      await side.pane
        .locator(".report-doc")
        .getByText(text)
        .click({ clickCount: 3 });
      await side.page.locator("#report-selection-comment").fill(note);
      await side.page.locator(".report-comment-popover-submit").click();
    };
    const underlined = (side: typeof laptop) =>
      side.page.evaluate(() =>
        [
          ...((globalThis as any).CSS.highlights.get("artifact-sent-comment") ??
            []),
        ].map((range: any) => range.toString()),
      );
    const card = (side: typeof laptop, note: string) =>
      side.pane.locator(".report-comment", { hasText: note });

    await stage(laptop, "Alpha anchor.", "Fix alpha");
    await until(["draft: Fix alpha"]);
    await phone.page.reload();
    await phone.pane
      .getByRole("button", { name: "Edit comment: Fix alpha" })
      .waitFor();
    expect(await phone.pane.locator(".report-sendbar-label").innerText()).toBe(
      "1 comment",
    );
    await stage(laptop, "Gamma anchor.", "Drop gamma");
    await until(["draft: Fix alpha", "draft: Drop gamma"]);
    await card(phone, "Drop gamma")
      .getByRole("button", { name: "Remove comment on “Gamma anchor.”" })
      .tap();
    await until(["draft: Fix alpha"]);
    await card(laptop, "Drop gamma").waitFor({ state: "detached" });

    const tab = await laptop.context.newPage();
    await tab.goto(`${base}#agent=${owner}&artifact=${other.id}`);
    const otherTab = {
      ...laptop,
      page: tab,
      pane: tab.locator('.pane-col[data-pane="report"]'),
    };
    await otherTab.pane.getByRole("heading", { name: "Other notes" }).waitFor();
    await stage(otherTab, "Beta anchor.", "Fix beta");
    await laptop.page.bringToFront();

    await stage(laptop, "Delta anchor.", "Fix delta");
    const comment = "**/api/artifacts/*/comments/*";
    let held = () => {};
    const blocked = new Promise<void>((resolve) => (held = resolve));
    await laptop.page.route(comment, async (route) => {
      if (route.request().method() !== "PUT") return route.continue();
      held();
      await new Promise(() => {});
    });
    await laptop.pane.locator(".report-sendbar-send").click();
    await blocked;
    await browserExpect(
      card(laptop, "Fix delta").locator(".report-comment-meta"),
    ).toHaveText("You · Sending");
    await phone.pane
      .getByRole("button", { name: "Edit comment: Fix alpha" })
      .tap();
    await phone.page
      .locator("#report-selection-comment")
      .fill("Also check alpha");
    await phone.page.locator(".report-comment-popover-submit").tap();
    await browserExpect.poll(listed).toContain("draft: Also check alpha");
    await otherTab.pane.locator(".report-sendbar-send").click();
    await until(["resolved: Fix beta"], other.id);
    const undoBeta = otherTab.pane.getByRole("button", {
      name: "Undo resolving “Beta anchor.”",
    });
    await browserExpect(
      otherTab.pane.getByText("Resolved “Beta anchor.”"),
    ).toBeVisible();
    await browserExpect(otherTab.pane.locator("mark.report-cmark")).toHaveCount(
      0,
    );
    await browserExpect(card(otherTab, "Fix beta")).toHaveCount(0);
    await browserExpect.poll(() => underlined(otherTab)).toEqual([]);
    await undoBeta.click();
    await until(["sent: Fix beta"], other.id);
    await browserExpect(
      otherTab.pane.locator(".report-comment-sent .report-comment-body"),
    ).toHaveText(["Fix beta"]);
    await browserExpect(otherTab.pane.locator("mark.report-cmark")).toHaveCount(
      0,
    );
    await browserExpect
      .poll(() => underlined(otherTab))
      .toEqual(["Beta anchor."]);
    const agent = {
      id: `agent.${owner}`,
      kind: "agent",
      name: "Reviewer",
      moderator: true,
    } as const;
    const id = String(other.id);
    const [target] = await listComments(store, owner, id, agent);
    const { version, quote, text_range, rev } = target!;
    await addComment(
      store,
      owner,
      id,
      agent,
      { version, quote, text_range, text: "Fixed beta" },
      "sent",
    );
    await updateComment(store, owner, id, target!.id, agent, {
      rev,
      status: "resolved",
    });
    await browserExpect(
      otherTab.pane.locator(".report-comment-body"),
    ).toHaveText(["Fixed beta"]);
    await browserExpect(card(otherTab, "Fixed beta")).toBeVisible();
    await browserExpect.poll(() => underlined(otherTab)).toEqual([]);
    await stage(otherTab, "Beta anchor.", "Check beta again");
    await otherTab.pane.locator(".report-sendbar-send").click();
    await until(
      ["resolved: Fix beta", "sent: Fixed beta", "resolved: Check beta again"],
      other.id,
    );
    await browserExpect(card(otherTab, "Fixed beta")).toBeVisible();
    await tab.close();
    await laptop.page.unroute(comment);
    await laptop.page.route(comment, async (route) => {
      await laptop.pane
        .getByRole("heading", { name: "Shared review" })
        .waitFor();
      await route.continue();
    });
    await laptop.page.reload();
    const finish = laptop.page
      .locator("[data-comment-send]")
      .getByRole("button", { name: "Retry" });
    await until([
      "draft: Also check alpha",
      "resolved: Fix alpha",
      "resolved: Fix delta",
    ]);
    await laptop.page.unroute(comment);
    for (const anchor of ["Alpha", "Delta"])
      await laptop.pane
        .getByRole("button", { name: `Undo resolving “${anchor} anchor.”` })
        .click();
    await until([
      "draft: Also check alpha",
      "sent: Fix alpha",
      "sent: Fix delta",
    ]);
    await laptop.pane.getByRole("heading", { name: "Shared review" }).waitFor();
    const sent = card(laptop, "Fix alpha");
    expect(await sent.locator(".report-comment-meta").innerText()).toBe("You");
    await card(laptop, "Fix delta").waitFor();
    await browserExpect
      .poll(async () => (await underlined(laptop)).sort())
      .toEqual(["Alpha anchor.", "Delta anchor."]);
    await laptop.pane
      .getByRole("button", { name: "Edit comment: Also check alpha" })
      .waitFor();
    await browserExpect(
      laptop.pane.locator(".report-comment:not(.report-comment-sent)"),
    ).toHaveText([/Also check alpha/]);
    await card(phone, "Fix alpha")
      .getByRole("button", { name: "Resolve comment on “Alpha anchor.”" })
      .waitFor();
    await card(phone, "Fix delta")
      .getByRole("button", { name: "Resolve comment on “Delta anchor.”" })
      .waitFor();
    await browserExpect(
      phone.pane.locator(".report-comment:not(.report-comment-sent)"),
    ).toHaveText([/Also check alpha/]);
    await screenshot(phone.page, "artifact-sent-comment-412");

    const resolved = [
      "resolved: Fix alpha",
      "sent: Fix delta",
      "draft: Also check alpha",
    ];
    await card(phone, "Fix alpha")
      .getByRole("button", { name: /Resolve/ })
      .tap();
    await until(resolved);
    await sent.waitFor({ state: "detached" });
    await stage(laptop, "Epsilon anchor.", "Never mind");
    await until([...resolved, "draft: Never mind"]);
    await laptop.pane.getByRole("button", { name: "Clear comments" }).click();
    const drafted = ["resolved: Fix alpha", "sent: Fix delta"];
    await until(drafted);
    await card(phone, "Also check alpha").waitFor({ state: "detached" });
    await phone.pane
      .getByRole("button", { name: "Undo resolving “Alpha anchor.”" })
      .tap();
    await until(["sent: Fix alpha", "sent: Fix delta"]);
    await sent.waitFor();
    await phone.page.reload();
    await card(phone, "Fix alpha").waitFor();

    const create = (url: URL) => url.pathname.endsWith("/comments");
    const posts: boolean[] = [];
    const failPosts = (commit: boolean) =>
      laptop.page.route(create, async (route) => {
        if (route.request().method() !== "POST") return route.continue();
        posts.push(commit);
        if (commit) await route.fetch();
        await route.abort();
      });
    const lost = () =>
      laptop.page.waitForEvent(
        "requestfailed",
        (request) => request.method() === "POST",
      );
    const alert = laptop.pane.getByRole("alert");
    const retry = async (commit?: boolean) => {
      await laptop.page.unroute(create);
      if (commit !== undefined) await failPosts(commit);
      await alert.getByRole("button", { name: "Retry" }).click();
    };
    let failed = lost();
    await failPosts(false);
    await stage(laptop, "Epsilon anchor.", "Fix epsilon");
    await failed;
    await alert.getByText("Couldn’t save comments to the Artifact.").waitFor();
    await phone.pane
      .getByRole("button", { name: "Resolve comment on “Alpha anchor.”" })
      .tap();
    await until(drafted);
    await sent.waitFor({ state: "detached" });
    await browserExpect
      .poll(() => underlined(laptop))
      .toEqual(["Delta anchor."]);
    expect(posts).toEqual([false]);
    failed = lost();
    await retry(true);
    await failed;
    await laptop.page.unroute(create);
    await until([...drafted, "draft: Fix epsilon"]);
    await alert.waitFor({ state: "detached" });
    expect(posts).toEqual([false, true]);

    let release = () => {};
    const released = new Promise<void>((resolve) => (release = resolve));
    let created = () => {};
    const passed = new Promise<void>((resolve) => (created = resolve));
    const creating = laptop.page.waitForRequest(
      (request) => request.method() === "POST",
    );
    await laptop.page.route(create, async (route) => {
      const body = route.request().postData() ?? "";
      if (body.includes("Fix gam")) {
        await released;
        await route.continue();
        return created();
      }
      if (!body.includes("Recheck delta") || posts.length > 2)
        return route.continue();
      posts.push(true);
      await route.fetch();
      await route.abort();
    });
    await stage(laptop, "Gamma anchor.", "Fix gam");
    await creating;
    await laptop.pane
      .getByRole("button", { name: "Edit comment: Fix gam" })
      .click();
    await laptop.page.locator("#report-selection-comment").fill("Fix gamma");
    await laptop.page.locator(".report-comment-popover-submit").click();
    await stage(laptop, "Delta anchor.", "Recheck delta");
    failed = lost();
    await laptop.pane.locator(".report-sendbar-send").click();
    release();
    await passed;
    await failed;
    await finish.click();
    await until([
      ...drafted,
      "resolved: Fix epsilon",
      "resolved: Fix gamma",
      "resolved: Recheck delta",
    ]);
    await laptop.page.unroute(create);
    await finish.waitFor({ state: "detached" });
    await browserExpect(
      laptop.pane.locator(".report-comment-sent .report-comment-body"),
    ).toHaveText(["Fix delta"]);
    await browserExpect(
      laptop.pane.locator(".report-comment-edit"),
    ).toHaveCount(0);

    await laptop.page.route(comment, (route) =>
      route.request().method() === "PUT"
        ? route.fulfill({ status: 503 })
        : route.continue(),
    );
    await stage(laptop, "Alpha anchor.", "Last word");
    await laptop.pane.locator(".report-sendbar-send").click();
    await finish.click();
    await laptop.page
      .locator("[data-comment-send]")
      .waitFor({ state: "detached" });
    const unmarked = laptop.pane
      .getByRole("status")
      .filter({ hasText: "couldn’t be marked sent" });
    await unmarked.waitFor();
    const later = [
      ...drafted,
      "resolved: Fix epsilon",
      "resolved: Fix gamma",
      "resolved: Recheck delta",
    ];
    await until([...later, "draft: Last word"]);
    await laptop.page.reload();
    await card(laptop, "Fix delta").waitFor();
    expect(
      await laptop.pane
        .locator(".report-comment:not(.report-comment-sent)")
        .allInnerTexts(),
    ).toEqual([]);
    await unmarked.waitFor();
    await browserExpect(
      laptop.pane.locator(".report-comment-sent .report-comment-body"),
    ).toHaveText(["Fix delta", "Last word"]);
    await unmarked.getByRole("button", { name: "Retry" }).click();
    await alert.getByText("Couldn’t mark these comments sent.").waitFor();
    await laptop.page.unroute(comment);
    await alert.getByRole("button", { name: "Retry" }).click();
    await until([...later, "resolved: Last word"]);
    await unmarked.waitFor({ state: "detached" });
    await alert.waitFor({ state: "detached" });
    await browserExpect(
      laptop.page.locator(".msg.user", { hasText: "Last word" }),
    ).toHaveCount(1);

    expect(laptop.errors).toEqual([]);
    expect(phone.errors).toEqual([]);
    await laptop.context.close();
    await phone.context.close();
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
      await pane.getByText(paragraphs[55]!).click({ clickCount: 3 });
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
      for (const [direction, position, text] of [
        ["Next", 1, "Visible body."],
        ["Previous", 2, paragraphs[55]!],
      ] as const) {
        const button = bar.getByRole("button", {
          name: `${direction} comment`,
        });
        await expectHitCorners(button, { scroll: false });
        if (phone) await button.tap();
        else await button.click();
        expect(await parts[0]!.innerText()).toBe(`${position} of 2`);
        await expectHitCorners(
          pane.locator("mark[aria-current]", { hasText: text }),
          {
            scroll: false,
          },
        );
      }
      await screenshot(page, `comment-jump-${width}`);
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
