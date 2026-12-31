import { expect } from "bun:test";
import { expect as browserExpect } from "playwright/test";
import { listComments } from "../../src/extensions/plugins/artifacts/artifacts/index";
import {
  postFixture,
  runBrowserTests,
  screenshot,
  type BrowserTest,
} from "./harness";
import {
  commentsOnServer,
  docPage,
  expectOneButtonRow,
  gateWrites,
  publishedDoc,
  seedComment,
  userMessages,
} from "./artifact_support";
import { expectHitCorners } from "./page_checks";

const anchors = ["Alpha", "Beta", "Gamma", "Delta"]
  .map((name) => `${name} anchor.`)
  .join("\n\n");

export const tests: BrowserTest[] = [
  // Regression: #4341 Clicking a highlighted Doc summary also opened the comment.
  async function test_artifact_highlighted_summary(browser, base, data) {
    const doc = await publishedDoc(
      data,
      "Field notes",
      "# Field notes\n\n<details open><summary><strong>Western beach</strong></summary>\n\n- *Five nests*\n- Low tide\n\n</details>",
    );
    const quote = "Western beachFive nests";
    await seedComment(doc, { quote, text: "Check the count" });
    for (const width of [1280, 412]) {
      const { context, page, pane, open, press, highlighted, errors } =
        await docPage(browser, base, doc, width);
      await open();
      await browserExpect.poll(highlighted).toEqual([quote]);
      const summary = pane.locator(".doc-toggle-summary strong");
      const body = pane.locator(".report-doc").getByText("Five nests");
      const active = page.locator('.comment-thread[aria-current="true"]');
      await browserExpect(body).toBeVisible();
      await press(summary);
      await browserExpect(body).toBeHidden();
      await press(summary);
      await browserExpect(body).toBeVisible();
      await browserExpect(active).toHaveCount(0);
      await press(body);
      await browserExpect(active).toContainText("Check the count");
      expect(errors).toEqual([]);
      await context.close();
    }
  },
  // Regression: #4122 copying text counted as an unsent comment; #4115 typing sent a stray Chat message; #3328 commenting hid the Artifact pane; #4340 Resolved notices stayed above the comment bar indefinitely. Feature: #4343 Doc comments and replies are drafts until Submit sends them in one message.
  async function test_artifact_comments_are_drafts_until_submit(
    browser,
    base,
    data,
  ) {
    const doc = await publishedDoc(
      data,
      "Draft comments",
      `# Draft comments\n\n${anchors}`,
    );
    const {
      context,
      page,
      pane,
      open,
      thread,
      submit,
      alert,
      highlighted,
      delivered,
      errors,
    } = await docPage(browser, base, doc);
    const onServer = () => commentsOnServer(doc);
    const created = await page.request.post(`${base}api/conversations`, {
      data: { parent: null, title: "Comment navigation" },
    });
    const other = page.locator(
      `.agent[data-id="${(await created.json()).id}"]`,
    );
    const select = (quote: string) =>
      pane.locator(".report-doc").getByText(quote).click({ clickCount: 3 });
    const field = page.locator("#report-selection-comment");
    const save = page.locator(".report-comment-popover-submit");
    const closeChat = () =>
      page.getByRole("button", { name: "Close Chat", exact: true }).click();

    await open();
    await select("Gamma anchor.");
    await context.grantPermissions(["clipboard-read"]);
    await page.keyboard.press("Control+c");
    expect(await page.evaluate(() => navigator.clipboard.readText())).toContain(
      "Gamma anchor.",
    );
    await field.fill("Check gama");
    await other.click();
    await browserExpect(other).toHaveClass(/selected/);
    await browserExpect(page.locator("dialog.confirm-dialog")).toBeHidden();
    await page.goBack();
    await pane.locator(".report-doc").getByText("Delta anchor.").waitFor();
    await closeChat();
    await thread("Check gama").waitFor();
    await select("Alpha anchor.");
    await field.click();
    await page.keyboard.type("Say it explicitly");
    await page.keyboard.press("Enter");
    await browserExpect(field).toHaveValue("Say it explicitly\n");
    await save.click();
    await select("Beta anchor.");
    await field.fill("Drop this one");
    await field.press("Control+Enter");
    await browserExpect
      .poll(onServer)
      .toEqual([
        "draft Check gama",
        "draft Drop this one",
        "draft Say it explicitly",
      ]);
    await thread("Drop this one")
      .getByRole("button", { name: "Delete unsent comment on “Beta anchor.”" })
      .click();
    await browserExpect(thread("Drop this one")).toHaveCount(0);
    const drafts = ["draft Check gama", "draft Say it explicitly"];
    await browserExpect.poll(onServer).toEqual(drafts);
    await page.reload();
    await pane.locator(".report-doc").getByText("Delta anchor.").waitFor();
    await closeChat();
    for (const note of ["Say it explicitly", "Check gama"])
      await browserExpect(thread(note)).toContainText("You · Not sent yet");
    await browserExpect(submit).toHaveText("Submit (2)");
    await screenshot(page, "artifact-comment-drafts-1280");

    const gamma = thread("Gamma anchor.");
    await gamma.getByRole("button", { name: /^Edit unsent/ }).click();
    const editor = gamma.getByLabel("Edit your comment");
    await editor.fill("Check gamma");
    const sends: string[] = [];
    page.on("request", (request) => {
      if (/\/comments\/send$/.test(new URL(request.url()).pathname))
        sends.push(request.url());
    });
    await submit.click();
    await alert("Save or cancel your edit, then submit.").waitFor();
    await browserExpect(editor).toHaveValue("Check gamma");
    expect(await onServer()).toEqual(drafts);
    await gamma.getByRole("button", { name: "Save", exact: true }).click();
    await gamma.getByText("Check gamma", { exact: true }).waitFor();
    expect([...sends, ...delivered]).toEqual([]);
    await submit.click();
    await browserExpect(submit).toHaveCount(0);
    await browserExpect
      .poll(onServer)
      .toEqual(["sent Check gamma", "sent Say it explicitly"]);
    await browserExpect.poll(() => delivered.length).toBe(1);
    for (const note of ["Say it explicitly", "Check gamma"]) {
      await browserExpect(
        thread(note).getByRole("img", { name: "Sent" }),
      ).toBeVisible();
      await browserExpect(thread(note)).not.toContainText("Not sent yet");
    }
    const sent = await listComments(doc.store, doc.owner, doc.id, { id: null });
    const ids = ["Alpha anchor.", "Gamma anchor."].map(
      (quote) => sent.find((item) => item.quote === quote)!.id,
    );
    for (const part of [
      'on artifact "Draft comments"',
      `$CHAT_DATA_DIR/artifact_repos/${doc.owner}/${doc.id}`,
      doc.version,
      "> Gamma anchor.\nCheck gamma",
    ])
      expect(delivered[0]).toContain(part);
    expect(delivered[0]).not.toContain("Drop this one");
    expect(delivered[0]).toMatch(
      new RegExp(`comment ${ids[0]}[^]*comment ${ids[1]}, line `),
    );
    const prompt = async () =>
      JSON.stringify(await userMessages(page, base, doc.owner));
    await browserExpect.poll(prompt).toContain(`comment ${ids[1]}, line `);
    for (const part of [
      '[recurse-comments: reply in each thread with the artifact tool]\\nComments on artifact \\"Draft comments',
      "> Gamma anchor.\\nCheck gamma",
    ])
      expect(await prompt()).toContain(part);
    const bubble = page.locator(".msg.user[data-row-id] .bubble", {
      hasText: "Check gamma",
    });
    await bubble.waitFor({ state: "attached" });
    expect((await bubble.textContent())!.trim()).toStartWith(
      "Comments on artifact ",
    );

    await select("Beta anchor.");
    await field.fill("Not finished");
    await gamma.getByRole("button", { name: /^Reply to/ }).click();
    await gamma.getByLabel("Your reply").fill("Reply by keyboard");
    await page.keyboard.press("Control+Enter");
    await browserExpect(
      gamma.locator(".comment-entry", { hasText: "Reply by keyboard" }),
    ).toContainText("You · Not sent yet");
    await browserExpect(field).toHaveValue("Not finished");
    await page.getByRole("button", { name: "All artifacts" }).click();
    await page
      .getByRole("dialog", { name: "Discard your comment?" })
      .getByRole("button", { name: "Discard", exact: true })
      .click();
    await browserExpect(field).toBeHidden();
    await page
      .getByRole("button", { name: "Draft comments", exact: true })
      .click();
    await gamma.waitFor();
    await browserExpect
      .poll(highlighted)
      .toEqual(["Alpha anchor.", "Gamma anchor."]);
    await submit.click();
    await browserExpect.poll(() => delivered.length).toBe(2);
    expect(delivered[1]).toContain(`reply in comment thread ${ids[1]}, line `);
    expect(delivered[1]).toContain("> Gamma anchor.\nReply by keyboard");
    expect(delivered[1]).not.toContain("Say it explicitly");
    expect(
      await pane.evaluate((pane) => {
        const doc = pane.querySelector(".report-doc")!.getBoundingClientRect();
        const card = pane
          .querySelector(".comment-thread")!
          .getBoundingClientRect();
        const passage = [
          ...(CSS.highlights.get("artifact-comment") as unknown as Set<Range>),
        ][0]!.getBoundingClientRect();
        return [card.left >= doc.right, Math.round(card.top - passage.top)];
      }),
    ).toEqual([true, 0]);

    await gamma.getByRole("button", { name: /^Resolve/ }).click();
    await browserExpect(gamma).toHaveCount(0);
    const notice = pane.getByText("Resolved “Gamma anchor.”");
    await notice.waitFor();
    await screenshot(page, "resolved-1280");
    await notice.waitFor({ state: "hidden" });
    expect(errors).toEqual([]);
    await context.close();
  },
  // Regression: #4316 agent replies kept resolved passages highlighted; #4358 the comment card stacked a second row of buttons. Feature: #4334 Artifact comments are threads highlighted in the text, kept across updates until resolved.
  async function test_artifact_threads_with_the_agent(browser, base, data) {
    const doc = await publishedDoc(
      data,
      "Threaded review",
      `# Threaded review\n\n${anchors}`,
    );
    const alphaId = (
      await seedComment(doc, { quote: "Alpha anchor.", text: "Be explicit" })
    ).id;
    const gammaId = (
      await seedComment(doc, { quote: "Gamma anchor.", text: "Check gamma" })
    ).id;
    const agent = (options: object) =>
      postFixture(base, "run-artifact-tool", {
        action: "comments",
        id: doc.id,
        ...options,
      });
    const laptop = await docPage(browser, base, doc);
    const phone = await docPage(browser, base, doc, 412);
    const sheet = phone.pane.locator(".comment-bar-thread .comment-thread");
    const alpha = laptop.thread("Be explicit");
    const gamma = laptop.thread("Check gamma");
    const both = async (quotes: string[]) => {
      for (const side of [laptop, phone])
        await browserExpect.poll(side.highlighted).toEqual(quotes);
    };
    const prompt = async () =>
      JSON.stringify(await userMessages(phone.page, base, doc.owner));
    const gone = "The commented text is no longer in this version";
    await laptop.openWide();
    await phone.open();
    await both(["Alpha anchor.", "Gamma anchor."]);

    await agent({ comment: alphaId, reply: "Rewriting alpha." });
    await alpha.getByText("Rewriting alpha.").waitFor();
    await screenshot(laptop.page, "artifact-comment-threads-1280");
    await browserExpect(
      phone.pane.locator(".comment-bar .report-sendbar-label"),
    ).toHaveText("2 comments");
    await phone.pane
      .locator(".report-doc")
      .getByText("Gamma anchor.")
      .tap({ position: { x: 8, y: 8 } });
    await browserExpect(sheet).toContainText("Check gamma");
    await expectOneButtonRow(sheet, ["Close", "Reply", "Resolve"]);
    const resolve = sheet.getByRole("button", { name: /^Resolve/ });
    await expectHitCorners(resolve);
    await screenshot(phone.page, "artifact-comment-thread-412");
    await resolve.tap();
    const undo = phone.pane.getByRole("button", {
      name: "Undo resolving “Gamma anchor.”",
    });
    await undo.waitFor();
    await screenshot(phone.page, "resolved-412");
    await undo.tap();
    await both(["Alpha anchor.", "Gamma anchor."]);
    for (const text of [
      "Rewriting alpha.",
      "Check gamma",
      "Rewriting alpha.",
    ]) {
      await phone.pane.getByRole("button", { name: "Previous comment" }).tap();
      await browserExpect(sheet).toContainText(text);
    }

    await doc.publish(
      "# Threaded review\n\nA new opening line.\n\nBeta anchor.\n\nGamma anchor.\n\n| Date |\n| --- |\n| Next **Monday**[^date] |\n\n[^date]: Noon",
    );
    await browserExpect(alpha).toContainText(gone);
    await browserExpect(sheet).toContainText(gone);
    await both(["Gamma anchor."]);
    const writes = await gateWrites(laptop.page, doc);
    writes.answer = "lost";
    writes.release();
    await laptop.reply(alpha, "Keep the idea elsewhere");
    await screenshot(laptop.page, "artifact-comment-text-gone-1280");
    await browserExpect(phone.submit).toHaveText("Submit (1)");
    await browserExpect(sheet).toContainText("Keep the idea elsewhere");
    await expectOneButtonRow(sheet, ["Close", "Edit", "Delete"]);
    await expectHitCorners(sheet.getByRole("button", { name: /^Delete/ }));
    await expectHitCorners(phone.submit);
    await screenshot(phone.page, "artifact-comment-text-gone-412");
    await phone.submit.tap();
    await browserExpect
      .poll(prompt)
      .toContain(`reply in comment thread ${alphaId}:`);
    await browserExpect(alpha).not.toContainText("Not sent yet");
    await agent({ comment: alphaId, reply: "Moved it." });
    await alpha.getByText("Moved it.").waitFor();
    await browserExpect(
      alpha.getByText("Keep the idea elsewhere", { exact: true }),
    ).toHaveCount(1);
    expect(writes.saves).toBe(1);

    await laptop.page.evaluate(() => {
      const now = Date.now;
      Date.now = () => now() - 300_000;
    });
    await gamma.getByRole("button", { name: /^Resolve/ }).click();
    await both([]);
    const replies = await listComments(doc.store, doc.owner, doc.id, {
      id: null,
    });
    await agent({
      comment: replies.find(({ text }) => text === "Rewriting alpha.")!.id,
      resolve: true,
    });
    await browserExpect(alpha).toHaveCount(0);
    await browserExpect(sheet).toHaveCount(0);
    await browserExpect
      .poll(() => commentsOnServer(doc))
      .toEqual([
        "resolved Be explicit",
        "resolved Check gamma",
        "sent Keep the idea elsewhere",
        "sent Moved it.",
        "sent Rewriting alpha.",
      ]);
    await laptop.pane
      .getByRole("button", { name: "Undo resolving “Gamma anchor.”" })
      .click();
    await gamma.waitFor();
    await both(["Gamma anchor."]);
    await agent({ comment: gammaId, resolve: true });
    await browserExpect(gamma).toHaveCount(0);
    await both([]);

    await agent({ quote: "Next Monday1", reply: "Is the date confirmed?" });
    const question = laptop.thread("Is the date confirmed?");
    await browserExpect(question).toContainText("Artifact tool · Agent");
    await both(["Next Monday1"]);
    await screenshot(laptop.page, "agent-comment-1280");
    await phone.pane.locator("td strong").tap();
    await browserExpect(sheet).toContainText("Is the date confirmed?");
    await screenshot(phone.page, "agent-comment-412");
    await phone.reply(sheet, "Yes, at noon.");
    await phone.submit.tap();
    await browserExpect
      .poll(prompt)
      .toContain(
        "> Next Monday1\\n> Agent comment: Is the date confirmed?\\nYes, at noon.",
      );
    await question.getByRole("button", { name: /^Resolve/ }).click();
    await both([]);
    for (const { errors, context } of [laptop, phone]) {
      expect(errors).toEqual([]);
      await context.close();
    }
  },
];

if (import.meta.main) await runBrowserTests([["artifact-comments", tests]]);
