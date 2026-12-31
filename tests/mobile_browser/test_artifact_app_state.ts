import { expect } from "bun:test";
import { expect as browserExpect } from "playwright/test";
import { type ToolResultMessage } from "@earendil-works/pi-ai";
import {
  postFixture,
  openPage,
  screenshot,
  rootAgentId,
  runBrowserTests,
  type BrowserTest,
} from "./harness";
import { type Locator } from "playwright";
import { answerDialog, expectHitCorners } from "./page_checks";

async function useArtifactTool(
  base: string,
  action: "state" | "list" | "delete" | "create",
  id?: string,
  replacement?: unknown,
) {
  const { result } = (await postFixture(base, "run-artifact-tool", {
    action,
    id,
    replacement,
  })) as { result: ToolResultMessage };
  return { isError: result.isError, output: result.content[0] };
}

export const tests: BrowserTest[] = [
  // Feature: #3560 App Artifacts save and restore JSON only while selected.
  async function test_saved_app_state(browser, base) {
    const app = await postFixture(base, "seed-saved-app-state");
    const other = await postFixture(base, "seed-saved-app-state");
    const page = await browser.newPage({
      viewport: { width: 1280, height: 844 },
    });
    const putRequests: string[] = [];
    page.on("request", (request) => {
      if (request.method() === "PUT" && request.url().includes("/app-state?"))
        putRequests.push(request.postData()!);
    });
    await page.addInitScript(() => {
      window.addEventListener("message", ({ source }) => {
        const rogue = document.querySelector<HTMLIFrameElement>("#other-frame");
        if (rogue && source === rogue.contentWindow)
          document.body.dataset.otherFrameMessage = "seen";
      });
      const hold = (event: Event) => {
        const root = document.documentElement;
        if (root.dataset.holdHistory !== "on") return;
        event.stopImmediatePropagation();
        root.dataset.heldHistory = event.type;
      };
      window.addEventListener("popstate", hold, true);
      window.addEventListener("hashchange", hold, true);
    });
    const appPageGate = Promise.withResolvers<void>();
    const appPageRequested = Promise.withResolvers<void>();
    await page.route(`**/api/artifacts/${app.id}/page**`, async (route) => {
      appPageRequested.resolve();
      await appPageGate.promise;
      await route.continue();
    });
    await page.goto(`${base}#agent=${rootAgentId()}&artifact=${app.id}`);
    const locator = page.locator("iframe.artifact-embed-page");
    const frame = locator.contentFrame();
    const count = frame.locator("#count");
    const feedback = frame.locator("#status");
    const move = frame.getByRole("button", { name: "Move attendee" });
    await appPageRequested.promise;
    const connect = {
      type: "recurse-app-state:connect",
      token: (await locator.getAttribute("src"))!.split(
        "#recurse-app-state=",
      )[1],
    };
    try {
      await page.evaluate(() => {
        const rogue = document.createElement("iframe");
        rogue.id = "other-frame";
        rogue.sandbox.add("allow-scripts");
        rogue.srcdoc = "<p>Other frame</p>";
        document.body.appendChild(rogue);
      });
      await page
        .frameLocator("#other-frame")
        .getByText("Other frame")
        .evaluate((_, data) => {
          const channel = new MessageChannel();
          window.parent.postMessage(data, "*", [channel.port2]);
          channel.port1.postMessage({
            type: "save",
            json: '{"attendees":99}',
          });
        }, connect);
      await browserExpect(page.locator("body")).toHaveAttribute(
        "data-other-frame-message",
        "seen",
      );
    } finally {
      appPageGate.resolve();
    }
    await browserExpect(count).toHaveText("0");
    await move.click();
    await browserExpect(feedback).toHaveText("Saved");
    expect(await useArtifactTool(base, "state", app.id)).toEqual({
      isError: false,
      output: { type: "text", text: '{"attendees":1}' },
    });
    await frame.getByRole("button", { name: "Save too much" }).click();
    await browserExpect(feedback).toHaveText("Saved App state exceeds 256 KiB");
    await frame.getByRole("button", { name: "Save invalid value" }).click();
    await browserExpect(feedback).toHaveText("Saved App state must be JSON");
    await move.click();
    await browserExpect(count).toHaveText("2");
    const refusal = await count.evaluate(async (_, connect) => {
      const replay = new MessageChannel();
      const refused = new Promise<unknown>((resolve) => {
        replay.port1.onmessage = ({ data }) => resolve(data);
      });
      window.parent.postMessage(connect, "*", [replay.port2]);
      replay.port1.postMessage({ type: "save", json: '{"attendees":98}' });
      return refused;
    }, connect);
    expect(refusal).toEqual({
      type: "refused",
      error: "Refresh the App to reconnect saved App state",
    });
    await count.evaluate(async (_, id) => {
      const send = MessagePort.prototype.postMessage;
      MessagePort.prototype.postMessage = function (
        this: MessagePort,
        message: unknown,
      ) {
        if ((message as { type?: unknown } | null)?.type !== "save")
          return send.call(this, message);
        MessagePort.prototype.postMessage = send;
        send.call(this, { type: "save", id, json: '{"attendees":99}' });
        send.call(this, message);
      } as typeof send;
      const { recurse } = window as Window & {
        recurse?: { setState(value: unknown): Promise<void> };
      };
      if (!recurse) throw new Error("Missing saved app state API");
      await recurse.setState({ attendees: 3 });
    }, other.id);
    expect(putRequests).toEqual([
      '{"attendees":1}',
      '{"attendees":2}',
      '{"attendees":3}',
    ]);
    expect(await useArtifactTool(base, "state", other.id)).toEqual({
      isError: false,
      output: { type: "text", text: "null" },
    });
    await page.reload();
    await browserExpect(count).toHaveText("3");
    const { promise: resumeReads, resolve: resume } =
      Promise.withResolvers<void>();
    await page.route(
      `**/api/artifacts/${app.id}/app-state?*`,
      async (route) => {
        if (route.request().method() === "GET") await resumeReads;
        await route.continue();
      },
    );
    try {
      await move.click();
      await browserExpect(count).toHaveText("4");
      expect(
        await useArtifactTool(base, "state", app.id, { attendees: 3 }),
      ).toEqual({
        isError: false,
        output: { type: "text", text: '{"attendees":3}' },
      });
    } finally {
      resume();
    }
    await browserExpect(count).toHaveText("3");
    await count.evaluate(() => void setTimeout(() => location.reload()));
    await browserExpect(feedback).toHaveText(
      "Refresh the App to reconnect saved App state",
    );
    await page.getByRole("button", { name: "Refresh artifact" }).click();
    await browserExpect(count).toHaveText("3");
    const linked = await postFixture(base, "publish-review-artifact", {
      agent: rootAgentId(),
      markdown: `# Linked document\n\n[Open the app](#artifact=${app.id})`,
    });
    const destination = await postFixture(base, "publish-review-artifact", {
      agent: rootAgentId(),
      markdown: "# Destination document",
    });
    const content = Promise.withResolvers<void>();
    const contentRequested = Promise.withResolvers<void>();
    await page.route(`**/api/artifacts/${linked.id}/file?**`, async (route) => {
      contentRequested.resolve();
      await content.promise;
      await route.continue();
    });
    const oldFrame = page.frame({
      url: (url) => url.pathname === `/api/artifacts/${app.id}/page`,
    })!;
    try {
      await page.goto(`${base}#agent=${rootAgentId()}&artifact=${linked.id}`);
      await contentRequested.promise;
      await browserExpect(page.getByLabel("Select artifact")).toHaveValue(
        linked.id,
      );
      const priorPuts = putRequests.length;
      await oldFrame
        .evaluate(async () => {
          const { recurse } = window as Window & {
            recurse?: { setState(value: unknown): Promise<void> };
          };
          if (!recurse) throw new Error("Missing saved app state API");
          await recurse.setState({ attendees: 99 });
        })
        .catch((error) => {
          if (!oldFrame.isDetached()) throw error;
        });
      expect(putRequests.slice(priorPuts)).toEqual([]);
      expect(oldFrame.isDetached()).toBe(true);
    } finally {
      content.resolve();
    }
    await browserExpect(
      page.getByRole("heading", { name: "Linked document" }),
    ).toBeVisible();
    await page.getByRole("link", { name: "Open the app" }).click();
    await browserExpect(count).toHaveText("3");
    const picker = page.getByLabel("Select artifact");
    await page.evaluate(() => {
      document.documentElement.dataset.holdHistory = "on";
    });
    await picker.selectOption(destination.id);
    await browserExpect(page.locator("html")).toHaveAttribute(
      "data-held-history",
    );
    const late = await postFixture(base, "publish-review-artifact", {
      agent: rootAgentId(),
      markdown: "# Late document",
    });
    await page.evaluate((agentId) => {
      dispatchEvent(
        new CustomEvent("recurse:revision:artifacts", { detail: { agentId } }),
      );
    }, rootAgentId());
    await browserExpect(
      picker.locator(`option[value="${late.id}"]`),
    ).toHaveCount(1);
    expect(await locator.count()).toBe(0);
    await page.evaluate(() => {
      delete document.documentElement.dataset.holdHistory;
      dispatchEvent(new PopStateEvent("popstate", { state: history.state }));
    });
    await browserExpect(
      page.getByRole("heading", { name: "Destination document" }),
    ).toBeVisible();
    await browserExpect(picker).toHaveValue(destination.id);
    await picker.selectOption(app.id);
    await browserExpect(count).toHaveText("3");
    const selectedFrame = page
      .getByTitle(`${app.title} live preview`, { exact: true })
      .and(page.locator(`iframe[src*="/api/artifacts/${app.id}/page?"]`));
    await browserExpect(selectedFrame).toBeVisible();
    const removed = await useArtifactTool(base, "delete", app.id);
    expect(removed).toEqual({
      isError: false,
      output: { type: "text", text: `Deleted Artifact ${app.id}.` },
    });
    await browserExpect(
      picker.locator(`option[value="${app.id}"]`),
    ).toHaveCount(0);
    await browserExpect(selectedFrame).toHaveCount(0);
    const listed = await useArtifactTool(base, "list");
    expect(listed.isError).toBe(false);
    expect(listed.output).toMatchObject({
      text: expect.stringContaining(other.id),
    });
    expect(listed.output).not.toMatchObject({
      text: expect.stringContaining(app.id),
    });
    for (const action of ["delete", "state"] as const) {
      expect(await useArtifactTool(base, action, app.id)).toEqual({
        isError: true,
        output: {
          type: "text",
          text: expect.stringContaining("artifact not found"),
        },
      });
    }
    expect(
      await Bun.file(`${app.repo_path}/.git/recurse-app-state.json`).exists(),
    ).toBe(false);
    const draft = await postFixture(base, "seed-saved-app-state", {
      draft: true,
    });
    expect(await useArtifactTool(base, "delete", draft.id)).toEqual({
      isError: false,
      output: {
        type: "text",
        text: `Deleted Artifact ${draft.id}.`,
      },
    });
    expect(await Bun.file(`${draft.repo_path}/.git/HEAD`).exists()).toBe(false);
    await picker.selectOption(other.id);
    await browserExpect(count).toHaveText("0");
    await move.click();
    await browserExpect(feedback).toHaveText("Saved");
    const otherState = Bun.file(
      `${other.repo_path}/.git/recurse-app-state.json`,
    );
    expect(await otherState.json()).toEqual({ attendees: 1 });
    const deletion = page.waitForResponse(
      (response) =>
        response.request().method() === "DELETE" &&
        response.url().endsWith(`/api/artifacts/${other.id}`),
    );
    await page.locator(".artifact-delete-btn").click();
    await answerDialog(page, "Delete");
    expect((await deletion).status()).toBe(200);
    await browserExpect(
      picker.locator(`option[value="${other.id}"]`),
    ).toHaveCount(0);
    expect(await otherState.exists()).toBe(false);
    await page.close();
  },
  // Feature: #4362 an App's errors reach its agent once each, three per user message.
  async function test_app_errors_reach_its_agent(browser, base) {
    const { agent, id, version } = await postFixture(base, "seed-broken-app");
    const received = async () =>
      (await postFixture(base, "app-prompts", { agent })).prompts as string[];
    const tabs = await Promise.all(
      [1280, 412].map((width) =>
        openPage(browser, {
          viewport: { width, height: 844 },
          touch: width === 412,
        }),
      ),
    );
    const url = `${base}#agent=${agent}&artifact=${id}`;
    const everyTab = async (error: string, notice: string) => {
      for (const { page } of tabs) {
        const strip = page.locator(".artifact-errors");
        await strip.locator("li", { hasText: error }).waitFor();
        await strip.locator(".artifact-notice").waitFor();
        await browserExpect(strip.locator("li")).toHaveText([error]);
        await browserExpect(strip.locator(".artifact-notice")).toHaveText(
          notice,
        );
        await expectHitCorners(
          strip.getByRole("button", { name: "Send to agent" }),
        );
      }
    };
    const lastError = "chart 4 is empty";
    const stopped =
      "Not sent: Chart maker already got 3 error reports since your last message";
    try {
      await Promise.all(tabs.map(({ page }) => page.goto(url)));
      await everyTab(lastError, stopped);
      await Promise.all(tabs.map(({ page }) => page.reload()));
      await everyTab(lastError, stopped);
      for (const [index, { page }] of tabs.entries())
        await screenshot(page, `app-errors/stopped-${index}`);
      const prompts = await received();
      expect(prompts).toHaveLength(3);
      for (const [index, prompt] of prompts.entries()) {
        expect(prompt).toContain(
          `[recurse-origin: app]\\n[recurse-from: app.${id}]`,
        );
        expect(prompt).toContain(
          `- TypeError: chart ${index + 1} is empty (app.ts:3:31)\\n`,
        );
      }
      const old = await tabs[0]!.context.request.post(
        `${base}api/artifacts/${id}/errors?agent=${agent}`,
        {
          data: {
            version,
            errors: [{ text: "Error: an old version", at: [] }],
          },
        },
      );
      expect(old.status()).toBe(409);

      const { page } = tabs[0]!;
      await page.locator("#input").fill("How is the chart?");
      await page.locator("#input").press("Enter");
      await browserExpect(
        page.locator("#messages .msg.user", { hasText: "How is the chart?" }),
      ).toBeVisible();
      for (let visit = 0; visit < 2; visit++) {
        await Promise.all(tabs.map((tab) => tab.page.reload()));
        await everyTab(lastError, "Error sent to Chart maker");
      }
      for (const [index, tab] of tabs.entries())
        await screenshot(tab.page, `app-errors/sent-${index}`);
      const all = await received();
      expect(all).toHaveLength(4);
      expect(all[3]).toMatch(/- chart 4 is empty \(app\.ts:3:\d+\)/);
      await browserExpect(page.locator("#messages .msg.user")).toHaveCount(2);
      const read = await tabs[0]!.context.request.get(
        `${base}api/conversations/${agent}`,
      );
      expect(await read.json()).toMatchObject({ title: "Chart maker" });
      expect(await read.json()).not.toHaveProperty("app_error_reports");
      const strip = page.locator(".artifact-errors");
      await strip.getByRole("button", { name: "Send to agent" }).click();
      await strip.getByRole("button", { name: "Sent" }).waitFor();
      await browserExpect(strip.locator(".artifact-notice")).toHaveCount(0);
      for (const { errors } of tabs)
        expect(
          errors.filter((error) => !/chart \d is empty/.test(error)),
        ).toEqual([]);
    } finally {
      for (const { context } of tabs) await context.close();
    }
  },
  // Feature: #4346 a click in an App messages the agent that owns it.
  async function test_app_messages_its_agent(browser, base) {
    for (const width of [1280, 412]) {
      const { agent, id, old } = await postFixture(base, "seed-lunch-picker");
      const { context, page, errors } = await openPage(browser, {
        viewport: { width, height: 844 },
        touch: width === 412,
      });
      try {
        const url = `${base}#agent=${agent}&artifact=${id}`;
        const app = page.locator("iframe.artifact-embed-page").contentFrame();
        const choose = app.getByRole("button", { name: "Send choice" });
        const status = app.locator("#status");
        const press = async () => {
          await expectHitCorners(choose);
          await (width === 412 ? choose.tap() : choose.click());
        };
        const received = async () =>
          (await postFixture(base, "app-prompts", { agent })).prompts;
        await page.clock.install();
        await page.goto(url);
        await browserExpect(app.locator("#unattended")).toHaveText(
          "Click or type in the App to send a message",
        );
        await page.route(
          "**/api/artifacts/*/message?*",
          (route) =>
            route.fulfill({ contentType: "text/html", body: "Sign in" }),
          { times: 1 },
        );
        await press();
        await browserExpect(status).toHaveText("Sent");
        await browserExpect(page.locator(".artifact-notice.on")).toHaveText(
          "Lunch picker sent a message to Lunch orders",
        );
        await screenshot(page, `app-message/pane-${width}`);
        if (width === 1280) {
          await page.locator("#input").click();
          await page.keyboard.type("draft");
          await status.evaluate(async (element) => {
            const { recurse } = window as unknown as {
              recurse: { send(value: unknown): Promise<void> };
            };
            element.textContent = await recurse.send("While typing").then(
              () => "Sent",
              (error: Error) => error.message,
            );
          });
          await browserExpect(status).toHaveText(
            "Click or type in the App to send a message",
          );
        }
        const answer = Promise.withResolvers<void>();
        const messages = "**/api/artifacts/*/message?*";
        await page.route(messages, async (route) => {
          await answer.promise;
          await route.fulfill({ status: 409, json: { detail: "Too late" } });
        });
        try {
          const asked = page.waitForRequest(messages);
          await press();
          await asked;
          await page.clock.fastForward(120_000);
          const unanswered =
            "Recurse didn't confirm that the message was sent. Check the chat, then refresh the page before you send it again.";
          await browserExpect(status).toHaveText(unanswered);
          await status.evaluate((element) => (element.textContent = ""));
          await press();
          await browserExpect(status).toHaveText(unanswered);
        } finally {
          answer.resolve();
        }
        await page.goto("about:blank");
        await page.unroute(messages);
        for (const [suffix, reason] of [
          [
            `&version=${old}`,
            "This is an old version of the App. Open the current version to send messages.",
          ],
          [
            "&view=artifact",
            "Open this App in the Artifacts pane beside its agent to send messages",
          ],
        ]) {
          await page.goto("about:blank");
          await page.goto(url + suffix);
          await press();
          await browserExpect(status).toHaveText(reason!);
        }
        await page.goto("about:blank");
        await page.goto(`${base}#agent=${agent}`);
        if (width === 412)
          await page
            .getByRole("button", { name: "Close Artifacts", exact: true })
            .tap();
        const message = page.locator("#messages .agent-message");
        await browserExpect(message.locator(".report-sender")).toHaveText(
          /Lunch picker\s+\(App\)/,
        );
        for (const text of ["1 App message", "Ordered."])
          await browserExpect(page.locator("#messages")).toContainText(text);
        await message
          .getByRole("button", { name: /^Show message from Lunch picker/ })
          .click();
        await browserExpect(
          message.locator(".agent-message-content"),
        ).toHaveText('{"lunch":"pizza"}');
        await browserExpect(page.locator("#messages .msg.user")).toHaveCount(0);
        await screenshot(page, `app-message/chat-${width}`);
        const prompts = await received();
        expect(prompts).toHaveLength(1);
        expect(prompts[0]).toContain(
          JSON.stringify(
            `[recurse-origin: app]\n[recurse-from: app.${id}]\n[recurse-from-name: Lunch picker]\n{"lunch":"pizza"}`,
          ).slice(1, -1),
        );
        expect(errors).toEqual([]);
      } finally {
        await context.close();
      }
    }
  },
  // Regression: #3839 App Artifacts were refused fullscreen, modals and the network.
  async function test_app_capabilities(browser, base) {
    const app = await postFixture(base, "seed-saved-app-state");
    const page = await browser.newPage({
      viewport: { width: 1280, height: 844 },
    });
    const dialogs: string[] = [];
    page.on("dialog", (dialog) => {
      dialogs.push(dialog.message());
      void dialog.dismiss();
    });
    await page.goto(`${base}#agent=${rootAgentId()}&artifact=${app.id}`);
    const frame = page.locator("iframe.artifact-embed-page").contentFrame();
    const body = frame.locator("body");
    await body.evaluate((element) => {
      const button = document.createElement("button");
      button.textContent = "Present";
      button.onclick = () =>
        document.documentElement.requestFullscreen().then(
          () => (element.dataset.fullscreen = "entered"),
          (error: Error) => (element.dataset.fullscreen = error.message),
        );
      element.append(button);
    });
    await frame.getByRole("button", { name: "Present" }).click();
    await browserExpect(body).toHaveAttribute("data-fullscreen", "entered");
    expect(
      await page.evaluate(() => document.fullscreenElement?.className),
    ).toContain("artifact-embed-page");
    const reach = await body.evaluate(async (_, url) => {
      alert("hello");
      const image = await fetch("data:text/plain,network").then((r) =>
        r.text(),
      );
      const api = await fetch(url, { credentials: "include" }).then(
        (r) => `read ${r.status}`,
        () => "refused",
      );
      let parentDom = "refused";
      try {
        parentDom = String(window.parent.document.title);
      } catch {}
      let storage = "refused";
      try {
        localStorage.setItem("k", "v");
        storage = "allowed";
      } catch {}
      return { origin: self.origin, image, api, parentDom, storage };
    }, `${base}api/artifacts?agent=${rootAgentId()}`);
    expect(reach).toEqual({
      origin: "null",
      image: "network",
      api: "refused",
      parentDom: "refused",
      storage: "refused",
    });
    expect(dialogs).toEqual(["hello"]);
    await page.close();
  },
  // Feature: #4228 Restore older content while another editor has a pending draft.
  async function test_restore_artifact_version(browser, base) {
    for (const width of [1280, 412]) {
      const phone = width === 412;
      const { id, agent } = await postFixture(base, "seed-doc-editor", {
        markdown: "# Survey\n\nOne bird\n",
      });
      const url = `${base}#agent=${agent}&artifact=${id}`;
      const { context, page, errors } = await openPage(browser, {
        viewport: { width, height: 844 },
        touch: phone,
      });
      const other = await openPage(browser);
      try {
        await page.goto(url);
        await page.getByRole("button", { name: "Edit", exact: true }).click();
        const body = page.getByRole("textbox", { name: "Doc text" });
        const edit = base + "api/artifacts/" + id + "/edit";
        for (const word of [" sings", " loudly"]) {
          await body.getByText(/^One bird/).click();
          await page.keyboard.press("End");
          await page.keyboard.insertText(word);
          await page.keyboard.press("Control+s");
          await browserExpect(
            page.locator(".doc-mode [role=status]"),
          ).toHaveText("Saved");
        }
        await other.page.goto(url);
        await other.page
          .getByRole("button", { name: "Edit", exact: true })
          .click();
        const draft = other.page.getByRole("textbox", { name: "Doc text" });
        await draft.getByText("One bird sings loudly").click();
        const release = Promise.withResolvers<void>();
        await other.page.route(
          edit,
          async (route) => {
            await release.promise;
            await route.continue();
          },
          { times: 1 },
        );
        const pending = other.page.waitForRequest(edit);
        await other.page.keyboard.press("End");
        await other.page.keyboard.insertText(" at dawn");
        await other.page.keyboard.press("Control+s");
        await pending;
        try {
          const act = phone ? "tap" : "click";
          const history = page.getByRole("button", { name: "Version history" });
          await history[act]();
          const menu = page.getByRole("menu", { name: "Version history" });
          const group = menu.getByRole("menuitem", { name: /2 autosaves/ });
          const items = menu.getByRole("menuitemradio");
          await browserExpect(group).toHaveAttribute("aria-expanded", "false");
          await expectHitCorners(group);
          await browserExpect(items).toHaveCount(1);
          await screenshot(page, "autosaves-" + width);
          if (phone) await group.tap();
          else await group.press("Enter");
          await browserExpect(group).toHaveAttribute("aria-expanded", "true");
          await browserExpect(items).toHaveCount(3);
          await expectHitCorners(items.nth(1));
          await screenshot(page, "expanded-" + width);
          if (phone) await items.nth(1).tap();
          else {
            await page.keyboard.press("ArrowDown");
            await page.keyboard.press("ArrowDown");
            await browserExpect(items.nth(1)).toBeFocused();
            await page.keyboard.press("Enter");
          }
          await history[act]();
          await menu
            .getByRole("menuitem", { name: /^Restore selected/ })
            [act]();
          const restore = page
            .getByRole("dialog")
            .getByRole("button", { name: "Restore", exact: true });
          await expectHitCorners(restore);
          await restore[act]();
          const restored = page.locator(
            '.pane-col[data-pane="report"] .report-doc',
          );
          await browserExpect(restored).toContainText("One bird sings");
          await browserExpect(restored).not.toContainText("loudly");
          await history[act]();
          await browserExpect(items.first()).toContainText("Restore version");
          await browserExpect(group).toBeVisible();
          await screenshot(page, "restored-" + width);
        } finally {
          release.resolve();
        }
        const sides = other.page.locator(".doc-conflict .doc-side");
        await browserExpect(sides.first()).toContainText("at dawn");
        await browserExpect(sides.last()).toContainText("One bird sings");
        expect([...errors, ...other.errors]).toEqual([]);
      } finally {
        await other.context.close();
        await context.close();
      }
    }
  },
  // Regression: #3827 Restore shows the server’s missing-git error.
  async function test_artifacts_without_git(browser, base) {
    const agent = rootAgentId();
    const { id, version } = (await postFixture(
      base,
      "publish-review-artifact",
      {
        agent,
        markdown: "# Saved notes",
      },
    )) as { id: string; version: string };
    await postFixture(base, "publish-review-artifact", {
      agent,
      id,
      markdown: "# Updated notes",
    });
    const url = `${base}#agent=${agent}&artifact=${id}`;
    const phone = await browser.newPage({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
    });
    const tap = async (control: Locator) => {
      await expectHitCorners(control, {
        horizontalInset: 4,
        verticalInset: 4,
      });
      await control.tap();
    };
    try {
      await phone.goto(`${url}&version=${version}`);
      await browserExpect(
        phone.getByRole("heading", { name: "Saved notes", exact: true }),
      ).toBeVisible();
      await tap(phone.getByRole("button", { name: "Version history" }));
      await browserExpect(phone.getByRole("menuitemradio")).toHaveCount(2);
      await tap(phone.getByRole("menuitem", { name: /^Restore selected/ }));
      const restore = phone.getByRole("dialog").getByRole("button", {
        name: "Restore",
        exact: true,
      });
      await browserExpect(restore).toBeVisible();
      await expectHitCorners(restore);
      await postFixture(base, "hide-git", { hidden: true });
      const [response] = await Promise.all([
        phone.waitForResponse((r) =>
          r.url().endsWith(`/api/artifacts/${id}/restore`),
        ),
        restore.tap(),
      ]);
      expect(response.status()).toBe(503);
      await browserExpect(phone.locator(".artifact-notice.error")).toHaveText(
        "Install git to use Artifacts.",
      );
      const created = await useArtifactTool(base, "create");
      expect(created.isError).toBe(true);
      expect(created.output).toMatchObject({
        text: expect.stringContaining(
          "[error] Install git to use Artifacts.\n",
        ),
      });
      for (const width of [1280, 390]) {
        const page = await browser.newPage({
          viewport: { width, height: 844 },
        });
        await page.goto(url);
        await browserExpect(
          page.getByText("Install git to use Artifacts.", { exact: true }),
        ).toBeVisible();
        await page.close();
      }
    } finally {
      await postFixture(base, "hide-git", { hidden: false });
      await phone.close();
    }
  },
];

if (import.meta.main) await runBrowserTests([["artifact-app-state", tests]]);
