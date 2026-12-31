import { expect } from "bun:test";
import { expect as browserExpect } from "playwright/test";
import type { Locator, Page } from "playwright";
import * as artifacts from "../../src/extensions/plugins/artifacts";
import {
  deleteComment,
  listComments,
  sendComments,
  updateComment,
} from "../../src/extensions/plugins/artifacts/artifacts/index";
import {
  rootAgentId,
  runBrowserTests,
  screenshot,
  type BrowserTest,
} from "./harness";
import {
  commentsOnServer,
  docPage,
  gateWrites,
  postArtifactComment,
  publishedDoc,
  reader,
} from "./artifact_support";
import { gotoRoot } from "./app_page";
import { answerDialog } from "./page_checks";
import { openPhonePane } from "./pane_layout";

const names = ["Alpha", "Beta", "Gamma", "Delta"];
const slowDoc = (data: string, title: string) =>
  publishedDoc(
    data,
    title,
    `# ${title}\n\n${names.map((name) => `${name} anchor.`).join("\n\n")}`,
  );

const failUntil = (page: Page, notice: Locator) =>
  browserExpect
    .poll(async () => {
      if (await notice.isVisible()) return true;
      await page.evaluate(() => dispatchEvent(new Event("online")));
      return false;
    })
    .toBe(true);

const startEdit = async (
  { press }: { press: (button: Locator) => Promise<void> },
  thread: Locator,
  text: string,
) => {
  await press(thread.getByRole("button", { name: /^Edit unsent/ }));
  await thread.getByLabel("Edit your comment").fill(text);
};
const edit = async (
  view: { press: (button: Locator) => Promise<void> },
  thread: Locator,
  text: string,
) => {
  await startEdit(view, thread, text);
  await view.press(thread.getByRole("button", { name: "Save", exact: true }));
  await browserExpect(thread).toContainText(text);
};

export const tests: BrowserTest[] = [
  // Feature: #4364 Doc comments, edits, deletes, replies and Submit show at once and sync in the background.
  async function test_artifact_comments_show_before_the_server(
    browser,
    base,
    data,
  ) {
    for (const width of [1280, 412]) {
      const phone = width < 700;
      const doc = await slowDoc(data, `Slow server ${width}`);
      const view = await docPage(browser, base, doc, width);
      const { page, pane, press, submit, highlighted, delivered } = view;
      const pointer = phone ? "touch" : "mouse";
      const onServer = () => commentsOnServer(doc);
      const show = async (quote: string) => {
        if (phone)
          await pane
            .locator(".report-doc")
            .getByText(quote)
            .tap({ position: { x: 8, y: 8 } });
        return view.thread(quote);
      };
      await (phone ? view.open() : view.openWide());
      await pane.getByText("Delta anchor.").waitFor();
      const writes = await gateWrites(page, doc);
      writes.answer = "lost";
      for (const name of names.slice(0, 3))
        await postArtifactComment(
          page,
          pointer,
          `${name} anchor.`,
          `On ${name}`,
        );
      await press(
        (await show("Beta anchor.")).getByRole("button", {
          name: /^Delete unsent/,
        }),
      );
      const alpha = await show("Alpha anchor.");
      await edit(view, alpha, "Say it plainly");
      await browserExpect(submit).toHaveText("Submit (2)");
      await press(submit);
      await browserExpect(alpha).toContainText("You · Sending…");
      await view.reply(alpha, "For later");
      await browserExpect(alpha).toContainText("For later");
      await browserExpect(submit).toHaveText("Submit (1)");
      expect(await onServer()).toEqual([]);
      expect(delivered).toEqual([]);

      const shown = ["Alpha anchor.", "Gamma anchor."];
      await page.reload();
      await browserExpect.poll(highlighted).toEqual(shown);
      await browserExpect(submit).toHaveText("Submit (1)");
      expect(await onServer()).toEqual([]);
      await page.evaluate(() => {
        const set = CSS.highlights.set.bind(CSS.highlights);
        const counts = new Set<number>();
        (globalThis as any).shownCounts = counts;
        CSS.highlights.set = (name, value) => {
          if (name === "artifact-comment") counts.add(value.size);
          return set(name, value);
        };
      });
      writes.release();
      await browserExpect
        .poll(onServer)
        .toEqual(["draft For later", "sent On Gamma", "sent Say it plainly"]);
      await browserExpect.poll(() => delivered.length).toBe(1);
      expect(delivered[0]).toMatch(
        /> Alpha anchor\.\nSay it plainly[\s\S]*> Gamma anchor\.\nOn Gamma/,
      );
      expect(delivered[0]).not.toContain("On Beta");
      expect(delivered[0]).not.toContain("For later");
      await browserExpect(pane.getByText("Sending…")).toHaveCount(0);
      expect(await highlighted()).toEqual(shown);
      expect(
        await page.evaluate(() => [...(globalThis as any).shownCounts]),
      ).toEqual([2]);
      expect(view.errors).toEqual([]);
      await view.context.close();
    }
  },
  async function test_artifact_comments_changed_elsewhere(browser, base, data) {
    const doc = await slowDoc(data, "Changed elsewhere");
    const view = await docPage(browser, base, doc);
    const { context, page, thread, delivered } = view;
    const onServer = () => commentsOnServer(doc);
    const draft = async () =>
      (await listComments(doc.store, doc.owner, doc.id, reader)).find(
        (item) => item.status === "draft",
      )!;
    const post = (name: string, text: string) =>
      postArtifactComment(page, "mouse", `${name} anchor.`, text);
    await view.openWide();
    const writes = await gateWrites(page, doc);
    writes.release();

    await post("Delta", "For later");
    await browserExpect.poll(onServer).toEqual(["draft For later"]);
    writes.hold();
    const delta = thread("Delta anchor.");
    await edit(view, delta, "For much later");
    const { id, rev } = await draft();
    await sendComments(doc.store, doc.owner, doc.id, reader, {
      batch: "0123456789abcdef",
      comments: [{ id, rev }],
    });
    writes.release();
    await browserExpect
      .poll(onServer)
      .toEqual(["draft For much later", "sent For later"]);
    await browserExpect(delta).toContainText("For much later");
    const replacement = await draft();
    await deleteComment(
      doc.store,
      doc.owner,
      doc.id,
      replacement.id,
      reader,
      replacement.rev,
    );

    const beta = thread("Beta anchor.");
    await post("Beta", "Second");
    await browserExpect.poll(onServer).toContain("draft Second");
    writes.hold();
    await edit(view, beta, "Third");
    const gone = await draft();
    await deleteComment(
      doc.store,
      doc.owner,
      doc.id,
      gone.id,
      reader,
      gone.rev,
    );
    writes.release();
    await browserExpect.poll(onServer).toContain("draft Third");
    writes.hold();
    await edit(view, beta, "Older words");
    const newer = await draft();
    await updateComment(doc.store, doc.owner, doc.id, newer.id, reader, {
      rev: newer.rev,
      text: "Newer words",
    });
    writes.release();
    await browserExpect(beta).toContainText("Newer words");
    expect(await onServer()).toEqual(["draft Newer words", "sent For later"]);

    writes.hold();
    await post("Alpha", "Fourth");
    await post("Gamma", "Fifth");
    const tab = await context.newPage();
    await tab.goto(page.url());
    await tab.getByRole("button", { name: "Close Chat", exact: true }).click();
    const inTab = (hasText: string) =>
      tab.locator(".report-comments .comment-thread", { hasText });
    await inTab("Fifth")
      .getByRole("button", { name: /^Delete unsent/ })
      .click();
    await edit(view, inTab("Alpha anchor."), "Changed in the other tab");
    writes.release();
    await browserExpect
      .poll(onServer)
      .toEqual([
        "draft Changed in the other tab",
        "draft Newer words",
        "sent For later",
      ]);
    await startEdit(view, beta.first(), "Typed while deleted");
    await inTab("Beta anchor.")
      .getByRole("button", { name: /^Delete unsent/ })
      .click();
    await browserExpect.poll(onServer).toContain("draft Typed while deleted");
    await startEdit(view, beta.first(), "Typed before a refusal");
    const sending = `**/api/artifacts/${doc.id}/comments/send?*`;
    await tab.route(sending, (route) =>
      route.fulfill({ status: 409, json: { detail: "changed" } }),
    );
    const submit = tab.locator(".comment-bar-submit");
    await submit.click();
    await browserExpect
      .poll(onServer)
      .toContain("draft Typed before a refusal");
    await browserExpect(inTab("Typed before a refusal")).toHaveCount(1);
    await tab.unroute(sending);
    await startEdit(view, beta.first(), "Still typing");
    await submit.click();
    await browserExpect.poll(onServer).toContain("sent Typed before a refusal");
    await browserExpect.poll(onServer).toContain("draft Still typing");
    await browserExpect
      .poll(() =>
        page.evaluate(() =>
          Object.keys(localStorage).filter((key) =>
            key.startsWith("recurse-comment-outbox"),
          ),
        ),
      )
      .toEqual([]);
    await browserExpect.poll(() => delivered.length).toBe(1);
    expect(delivered[0]).toContain("Typed before a refusal");
    expect(view.errors).toEqual([]);
    await context.close();
  },
  async function test_artifact_comments_retry_failures(browser, base, data) {
    const doc = await slowDoc(data, "Failing server");
    const view = await docPage(browser, base, doc, 412);
    const { page, pane, submit, alert, delivered } = view;
    const onServer = () => commentsOnServer(doc);
    await view.open();
    const writes = await gateWrites(page, doc);
    writes.release();
    writes.answer = "busy";
    await postArtifactComment(page, "touch", "Beta anchor.", "Fix bta");
    await browserExpect.poll(onServer).toEqual(["draft Fix bta"]);
    await pane
      .locator(".report-doc")
      .getByText("Beta anchor.")
      .tap({ position: { x: 8, y: 8 } });
    const beta = view.thread("Beta anchor.");
    writes.answer = "down";
    await edit(view, beta, "Fix betta");
    const unsaved = alert(
      "Couldn’t save your comments yet. They’re kept in this browser.",
    );
    await failUntil(page, unsaved);
    await screenshot(page, "artifact-comment-unsynced-412");
    await browserExpect(beta).toContainText("Fix betta");
    expect(await onServer()).toEqual(["draft Fix bta"]);
    writes.hold();
    writes.answer = "normal";
    await unsaved.getByRole("button", { name: "Retry" }).tap();
    writes.release();
    await unsaved.waitFor({ state: "detached" });
    await browserExpect.poll(onServer).toEqual(["draft Fix betta"]);

    await page.evaluate(() => {
      const setItem = Storage.prototype.setItem;
      (globalThis as any).restoreStorage = () =>
        (Storage.prototype.setItem = setItem);
      Storage.prototype.setItem = function (key: string, value: string) {
        if (key.startsWith("recurse-comment-outbox")) throw new Error("full");
        return setItem.call(this, key, value);
      };
    });
    await submit.tap();
    const unqueued = alert(
      "Couldn’t keep your comments in this browser to send them. Try again.",
    );
    await unqueued.waitFor();
    await browserExpect(submit).toHaveText("Submit (1)");
    await screenshot(page, "artifact-comment-unqueued-412");
    await page.evaluate(() => (globalThis as any).restoreStorage());

    const sends: string[] = [];
    await page.route(
      (url) => url.pathname === `/api/artifacts/${doc.id}/comments/send`,
      async (route) => {
        sends.push(route.request().postData()!);
        if (sends.length === 1)
          return route.fulfill({ status: 413, json: { detail: "full" } });
        if (sends.length === 2)
          return route.fulfill({ status: 500, json: { detail: "down" } });
        if (sends.length > 3) return route.fallback();
        await route.fetch();
        await route.abort();
      },
    );
    const deliver = `**/api/conversations/${doc.owner}/deliver`;
    let down = true;
    const retried = Promise.withResolvers<void>();
    await page.route(deliver, async (route) => {
      if (down) return route.fulfill({ status: 500, json: { detail: "down" } });
      await retried.promise;
      await route.fallback();
    });
    await submit.tap();
    await alert("This Artifact’s comments are full.").waitFor();
    await browserExpect(unqueued).toHaveCount(0);
    await browserExpect(submit).toHaveText("Submit (1)");
    await edit(view, beta, "Fix beta");
    await submit.tap();
    await browserExpect(beta).toContainText("Sending…");
    await browserExpect(submit).toHaveCount(0);
    const undelivered = alert("Couldn’t send your comments to the agent.");
    await failUntil(page, undelivered);
    await screenshot(page, "artifact-comment-undelivered-412");
    expect(sends).toHaveLength(4);
    expect(new Set(sends.slice(1)).size).toBe(1);
    expect(sends[0]).not.toBe(sends[1]);
    down = false;
    await undelivered.getByRole("button", { name: "Retry" }).tap();
    retried.resolve();
    await undelivered.waitFor({ state: "detached" });
    await browserExpect.poll(() => delivered.length).toBe(1);
    expect(delivered[0]).toContain("> Beta anchor.\nFix beta");

    await page.route(deliver, (route) => route.abort());
    await postArtifactComment(page, "touch", "Alpha anchor.", "Last words");
    await submit.tap();
    await browserExpect.poll(onServer).toContain("sent Last words");
    await artifacts.deleteArtifact(doc.store, doc.owner, doc.id, doc.version);
    await page.reload();
    await page.locator("[data-comment-send]").waitFor({ state: "attached" });
    await page.unroute(deliver);
    await page.evaluate(() => dispatchEvent(new Event("online")));
    await browserExpect.poll(() => delivered.length).toBe(2);
    expect(delivered[1]).toContain("Last words");
    expect(view.errors).toEqual([]);
    await view.context.close();
  },
  // Regression: #3247 refresh must not reopen a submitted pane over comment retry controls.
  async function test_artifact_comment_retry_after_closing_the_pane(
    browser,
    base,
    data,
  ) {
    const doc = await slowDoc(data, "Closed pane");
    const { context, page, pane, submit, errors } = await docPage(
      browser,
      base,
      doc,
      390,
    );
    const messages: string[] = [];
    let down = true;
    const retried = Promise.withResolvers<void>();
    await page.route(
      `**/api/conversations/${rootAgentId()}/deliver`,
      async (route) => {
        messages.push(route.request().postDataJSON().client_message_id);
        if (down)
          return route.fulfill({ status: 500, json: { detail: "retry" } });
        await retried.promise;
        await route.fulfill({ json: { steer: false } });
      },
    );
    const pending = page.locator("[data-comment-send]");
    const submitAndClose = async (quote: string, note: string) => {
      await postArtifactComment(page, "touch", quote, note);
      await submit.tap();
      await browserExpect(submit).toHaveCount(0);
      await page
        .getByRole("button", { name: "Close Artifacts", exact: true })
        .tap();
      await failUntil(page, pending.getByRole("alert"));
    };
    await gotoRoot(page, base);
    await openPhonePane(page, "Artifacts");
    await page.getByLabel("Select artifact").selectOption(doc.id);
    await pane.getByText("Delta anchor.").waitFor();
    await submitAndClose("Alpha anchor.", "First note");
    await browserExpect(pending).toContainText("First note");
    down = false;
    await pending.getByRole("button", { name: "Retry" }).tap();
    retried.resolve();
    await browserExpect(pending).toHaveCount(0);
    expect(messages.length).toBeGreaterThan(1);
    expect(new Set(messages).size).toBe(1);

    down = true;
    await openPhonePane(page, "Artifacts");
    await submitAndClose("Beta anchor.", "Discard this note");
    const refreshed = page.waitForResponse(
      (response) =>
        response.request().method() === "GET" &&
        new URL(response.url()).pathname ===
          `/api/conversations/${rootAgentId()}`,
    );
    await page.evaluate(() => dispatchEvent(new Event("focus")));
    await (await refreshed).finished();
    await pending.getByRole("button", { name: "Discard" }).tap();
    await answerDialog(page, "Discard");
    await browserExpect(pending).toHaveCount(0);
    expect(errors).toEqual([]);
    await context.close();
  },
];

if (import.meta.main)
  await runBrowserTests([["artifact-comment-recovery", tests]]);
