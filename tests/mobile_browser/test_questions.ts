import { expect } from "bun:test";
import { rm } from "node:fs/promises";
import { dirname } from "node:path";
import { expect as browserExpect } from "playwright/test";
import {
  openPage,
  screenshot,
  startServer,
  stopServer,
  type BrowserTest,
} from "./harness";
import { expectHitCorners } from "./page_checks";

export const tests: BrowserTest[] = [
  // Feature: #4415 A permission prompt is a card above the message box that the owner answers once, on any device, while the agent works on.
  async function test_question_card(browser) {
    const server = await startServer({
      auth: true,
      pluginSwitches: { sandbox: true },
    });
    const post = (path: string, body: unknown, headers = {}) =>
      fetch(`${server.base}${path}`, {
        method: "POST",
        headers: {
          cookie: server.cookie,
          "content-type": "application/json",
          origin: server.base.slice(0, -1),
          ...headers,
        },
        body: JSON.stringify(body),
      });
    const [name, value] = server.cookie.split(/=(.*)/s) as [string, string];
    const cookie = { name, value, url: server.base };
    const phone = await openPage(browser, {
      viewport: { width: 412, height: 844 },
      touch: true,
    });
    const desktop = await openPage(browser, {
      viewport: { width: 1280, height: 844 },
    });
    const guest = await openPage(browser, {
      viewport: { width: 1280, height: 844 },
    });
    const { agent, report } = (await (
      await post("__browser-test/seed-questions", {})
    ).json()) as { agent: string; report: string };
    try {
      await phone.context.addCookies([cookie]);
      await desktop.context.addCookies([cookie]);
      for (const { page } of [phone, desktop])
        await page.goto(`${server.base}#agent=${agent}`);
      const answer = (question: string, text: string, headers = {}) =>
        post(
          `api/conversations/${agent}/answer`,
          { question, answer: text },
          headers,
        );
      const send = (content: string, client_message_id?: string) =>
        post(`api/conversations/${agent}/deliver`, {
          content,
          client_message_id,
        });
      const cards = [phone, desktop].map(({ page }) =>
        page.locator("#question-dock .question-card"),
      );
      const waiting = desktop.page.getByRole("img", {
        name: "Waiting for your answer",
      });
      const view = async (cid: string) => {
        const response = await fetch(
          `${server.base}api/conversations/${cid}/view`,
          { headers: { cookie: server.cookie } },
        );
        return (await response.json()) as { questions?: { id: string }[] };
      };
      const openIds = async () =>
        ((await view(agent)).questions ?? []).map(({ id }) => id);

      const clickAtOnce = () =>
        desktop.page.evaluate(() => {
          const dock = document.querySelector("#question-dock")!;
          new MutationObserver(() => {
            const button = dock.querySelector<HTMLButtonElement>(".btn");
            if (!button) return;
            const { x, y } = button.getBoundingClientRect();
            const hit = document.elementFromPoint(x + 20, y + 20)!;
            for (const target of [button, hit as HTMLElement]) target.click();
          }).observe(dock, { childList: true });
        });
      await browserExpect(desktop.page.locator("#send")).toBeVisible();
      await clickAtOnce();
      await send("Write a report");
      for (const card of cards)
        await browserExpect(card).toContainText("Allow this agent to do this?");
      await browserExpect(waiting.first()).toBeVisible();
      const slow = await desktop.context.newPage();
      await slow.route("**/static/app.js*", () => {});
      await slow.goto(desktop.page.url(), { waitUntil: "commit" });
      await slow.waitForFunction(() => "recurseOpening" in globalThis);
      const note = (await desktop.context.cookies()).find(
        (c) => c.name === "recurse_plugins",
      );
      await slow.close();
      if (note)
        await desktop.context.addCookies([
          { ...note, value: note.value.replace(/\.\d+$/, ".1000") },
        ]);
      await desktop.page.reload();
      await browserExpect(cards[1]!).toBeVisible();
      await screenshot(phone.page, "questions/open-412-dark");
      await screenshot(desktop.page, "questions/open-1280-dark");
      await post("api/settings/theme", {
        theme: "Tokyo Night",
        appearance: "light",
      });
      for (const { page } of [phone, desktop]) await page.reload();
      for (const card of cards) await browserExpect(card).toBeVisible();
      await screenshot(phone.page, "questions/open-412-light");
      await screenshot(desktop.page, "questions/open-1280-light");

      const link = (await (
        await post("api/settings/share-links", {
          label: "Chat",
          agent,
          can_message: true,
        })
      ).json()) as { path: string };
      await guest.page.goto(`${server.base}${link.path.slice(1)}`);
      await guest.page.getByLabel("Your name").fill("Visitor");
      await guest.page.getByRole("button", { name: "Continue" }).click();
      const shown = guest.page.locator(".question-card");
      await browserExpect(shown).toContainText(
        "Only the owner can answer this.",
      );
      await browserExpect(shown.getByRole("button")).toHaveCount(0);

      await clickAtOnce();
      const [first] = await openIds();
      const agentCall = await answer(first!, "Deny", {
        "x-recurse-agent": agent,
      });
      expect(agentCall.status).toBe(403);
      expect((await answer(first!, "Neither")).status).toBe(422);
      const start = "I need another folder.";
      await browserExpect(
        desktop.page.getByRole("treeitem", {
          name: /Running this agent's current turn Write a report Waiting for your answer/,
        }),
      ).toBeVisible();
      for (const { page } of [phone, desktop]) {
        await browserExpect(page.locator("#send.stop")).toBeVisible();
        await browserExpect(page.getByText(start)).not.toBeInViewport();
        await page.locator("#messages").hover();
        await page.mouse.wheel(0, -20_000);
        await browserExpect(page.getByText(start)).toBeInViewport();
        await browserExpect(
          page.locator(".question-card strong"),
        ).toBeInViewport();
      }
      await screenshot(phone.page, "questions/scrolled-412");
      await screenshot(desktop.page, "questions/scrolled-1280");
      await desktop.page.locator("#input").fill("Keep it short");
      await desktop.page.keyboard.press("Enter");
      await browserExpect(desktop.page.locator("#messages")).toContainText(
        "Keep it short",
      );
      await phone.page.locator("#input").tap();
      await phone.page.keyboard.type("Then");
      const tap = cards[0]!.getByRole("button", { name: "Allow once" });
      await expectHitCorners(tap);
      await tap.tap();
      for (const card of cards) await browserExpect(card).toHaveCount(0);
      await browserExpect(phone.page.locator("#input")).toBeFocused();
      await phone.page.locator("#input").fill("");
      for (const { page } of [phone, desktop])
        await browserExpect(page.getByText(start)).toBeInViewport();
      await post("__browser-test/release", { agent });
      for (const { page } of [phone, desktop]) {
        await browserExpect(page.locator(".question-answered")).toHaveText([
          "Allow this agent to do this? Allow once You may do this until this run ends.",
        ]);
        await page.getByText("Heard: Allow once", { exact: true }).waitFor();
      }
      expect(await Bun.file(report).text()).toBe("Finished.");
      expect((await answer(first!, "Deny")).status).toBe(409);
      await browserExpect(waiting).toHaveCount(0);
      await screenshot(phone.page, "questions/answered-412");
      await screenshot(desktop.page, "questions/answered-1280");

      await send("Export it", "when");
      await browserExpect(cards[0]!).toContainText("/srv/exports");
      await browserExpect(desktop.page.locator("#tree-announcer")).toHaveText(
        "Waiting for your answer: Allow this agent to do this?",
      );
      expect((await send("Export it", "when")).status).toBe(200);
      await browserExpect(desktop.page.locator("#send.stop")).toHaveCount(0);
      const open = await openIds();
      expect(open).toHaveLength(1);
      await post("__browser-test/reopen-agents", {});
      expect(await openIds()).toEqual(open);
      await phone.page.reload();
      await browserExpect(cards[0]!.getByRole("listitem")).toHaveCount(10);
      const deny = cards[0]!.getByRole("button", { name: "Deny" });
      await deny.click({ trial: true });
      await deny.scrollIntoViewIfNeeded();
      await expectHitCorners(deny);
      await screenshot(phone.page, "questions/ten-412");
      await screenshot(desktop.page, "questions/ten-1280");
      for (const [{ page }, width] of [
        [desktop, 1280],
        [phone, 412],
      ] as const) {
        await page.getByRole("button", { name: /^Permissions: / }).click();
        await screenshot(page, `questions/badge-${width}`);
      }
      await phone.page
        .getByRole("button", { name: "Limit to its parents and subagents" })
        .tap();
      await browserExpect(
        phone.page.getByText(
          "Message, read, stop and delete its parents and subagents",
        ),
      ).toBeVisible();
      for (const { page } of [phone, desktop])
        await page.keyboard.press("Escape");
      await phone.page.locator("#input").fill("Let me think first");
      await phone.page.locator("#send").tap();
      await phone.page
        .getByText("Heard your message.", { exact: true })
        .waitFor();
      await send("Anything else?");
      for (const card of cards) {
        await browserExpect(card).toHaveCount(2);
        await browserExpect(card.first()).toContainText("/srv/exports");
        await browserExpect(card.last()).toContainText("/srv/logs");
      }
      await screenshot(phone.page, "questions/two-412");
      await screenshot(desktop.page, "questions/two-1280");
      await phone.page.locator("#input").tap();
      await phone.page.keyboard.type("Before that");
      await phone.page.setViewportSize({ width: 412, height: 480 });
      await expectHitCorners(phone.page.locator("#send"));
      await screenshot(phone.page, "questions/keyboard-412");
      await phone.page.setViewportSize({ width: 844, height: 260 });
      await browserExpect(
        phone.page.getByRole("tab", { name: "Chat" }),
      ).toBeVisible();
      await browserExpect(phone.page.locator("#send")).toBeInViewport({
        ratio: 1,
      });
      await screenshot(phone.page, "questions/keyboard-844");
      await phone.page.locator("#input").fill("");
      await phone.page.locator("#send.stop").tap();
      await phone.page.locator("#send.stop.armed").tap();
      for (const card of cards) await browserExpect(card).toHaveCount(0);
      const parent = JSON.stringify(await view(server.root));
      expect(parent).toContain(
        "It waits for the user to answer: Allow this agent to do this?",
      );
      expect(phone.errors).toEqual([]);
      expect(desktop.errors).toEqual([]);
    } finally {
      for (const { context } of [phone, desktop, guest]) await context.close();
      await stopServer(server);
      await rm(dirname(dirname(report)), { recursive: true, force: true });
    }
  },
];
