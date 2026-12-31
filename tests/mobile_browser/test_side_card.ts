import { expect } from "bun:test";
import type { Page } from "playwright";
import { expect as browserExpect } from "playwright/test";
import {
  openPage,
  postFixture,
  runBrowserTests,
  screenshot,
  type BrowserTest,
} from "./harness";
import { checkedHitPoint, checkedTap, expectHitCorners } from "./page_checks";

async function dragBubble(page: Page, remove = false) {
  const start = await checkedHitPoint(page.locator(".side-bubble"));
  const session = await page.context().newCDPSession(page);
  const move = (x: number, y: number) =>
    session.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [{ x, y }],
    });
  await session.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [start],
  });
  try {
    await move(180, 240);
    const target = page.locator(".side-bubble-target");
    await target.waitFor();
    if (remove) {
      const box = (await target.boundingBox())!;
      await move(box.x + box.width / 2, box.y + box.height / 2);
      await page.locator(".side-bubble-target.over").waitFor();
    } else await move(106, 520);
  } finally {
    await session.send("Input.dispatchTouchEvent", {
      type: "touchEnd",
      touchPoints: [],
    });
    await session.detach();
  }
}

async function holdSend(page: Page) {
  const { x, y } = await checkedHitPoint(
    page.getByRole("button", { name: "Send message" }),
  );
  const session = await page.context().newCDPSession(page);
  await session.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [{ x, y }],
  });
  try {
    await page.getByRole("menu", { name: "Send options" }).waitFor();
  } finally {
    await session.send("Input.dispatchTouchEvent", {
      type: "touchEnd",
      touchPoints: [],
    });
    await session.detach();
  }
}

export const tests: BrowserTest[] = [
  // Feature: #3608 phone side conversations pop out as a card over their parent
  async function test_phone_side_card(browser, base) {
    const shots = process.env.RECURSE_BROWSER_SCREENSHOT_DIR;
    const agent = "side-card-parent";
    const switchSide = async (page: Page, on: boolean) => {
      const result = await page.request.post(`${base}api/settings/plugins`, {
        data: { name: "side-chats", on },
      });
      expect(result.status()).toBe(200);
    };
    const page = await browser.newPage({
      viewport: { width: 1280, height: 800 },
    });
    await page.request.post(
      `${base}__browser-test/seed-model-selection-error`,
      { data: { agent, model: "fauxordinary/faux-1" } },
    );
    await page.goto(`${base}#agent=${agent}`);
    await page
      .locator("#input:enabled")
      .fill("Reply only Card parent ready. " + "Parent text. ".repeat(200));
    await page.locator("#input").press("Enter");
    await page
      .locator(".msg.assistant .content", { hasText: "Card parent ready" })
      .waitFor();
    const input = page.locator("#input");
    await input.press("ControlOrMeta+Enter");
    await browserExpect(page.locator("#send-status")).toHaveText(
      "/btw needs a question",
    );
    await page.getByText("Keyboard shortcuts", { exact: true }).click();
    const shortcut = page.locator("#shortcut-groups .k", {
      hasText: "ask in side chat",
    });
    await browserExpect(shortcut.locator("kbd")).toHaveText(
      /^(⌘|Ctrl\+)Enter$/,
    );
    await shortcut.scrollIntoViewIfNeeded();
    await screenshot(page, "send-btw-shortcut-1280");
    await input.fill("Reply only Side card answer");
    await input.press("ControlOrMeta+Enter");
    await page
      .frameLocator("iframe.side-frame")
      .locator(".msg.assistant .content", { hasText: "Side card answer" })
      .waitFor();
    await browserExpect(input).toHaveValue("");
    const id = await page
      .locator("iframe.side-frame")
      .getAttribute("data-side");
    expect(await page.locator("#pane-backdrop").isVisible()).toBe(false);
    await browserExpect(page.locator(".side-bubble")).toHaveCount(0);
    if (shots) await page.screenshot({ path: `${shots}/side-card-1280.png` });
    const path = `${base}api/conversations/${agent}/side`;
    const held = Promise.withResolvers<void>();
    await page.route(
      path,
      async (route) => {
        await held.promise;
        await route.continue();
      },
      { times: 1 },
    );
    const sending = page.waitForRequest(path);
    const created = page.waitForResponse(path);
    await input.fill("Keep this question");
    await input.press("ControlOrMeta+Enter");
    await sending;
    try {
      await switchSide(page, false);
      await browserExpect(shortcut).toHaveCount(0);
    } finally {
      held.resolve();
    }
    await browserExpect(input).toHaveValue("Keep this question");
    await browserExpect(page.locator("#send-status")).toHaveText(
      "Side chats was turned off. Your question may already be there.",
    );
    await browserExpect(
      page.locator("iframe.side-frame, .rail-btn[data-pane=side]"),
    ).toHaveCount(0);
    const hidden = (await (await created).json()).id;
    expect(hidden).not.toBe(id);
    expect(
      (
        await page.request.delete(`${base}api/conversations/${hidden}`)
      ).status(),
    ).toBe(202);
    await input.press("ControlOrMeta+Enter");
    await browserExpect(input).toHaveValue("Keep this question");
    await input.fill("/btw Keep this question");
    await input.press("Enter");
    await browserExpect(page.locator("#send-status")).toHaveText(
      "/btw unavailable",
    );
    await browserExpect(input).toHaveValue("/btw Keep this question");
    await switchSide(page, true);
    await browserExpect(shortcut).toHaveCount(1);
    await page.locator(".rail-btn[data-pane=side]").waitFor();
    const offline = Promise.withResolvers<void>();
    await page.route(
      path,
      async (route) => {
        await offline.promise;
        await route.abort("internetdisconnected");
      },
      { times: 1 },
    );
    const pending = page.waitForRequest(path);
    await input.press("Enter");
    await pending;
    try {
      await input.fill("Another draft");
    } finally {
      offline.resolve();
    }
    await browserExpect(page.locator("#send-status")).toHaveText(
      "/btw status unknown",
    );
    await browserExpect(input).toHaveValue(
      "/btw Keep this question\n\nAnother draft",
    );
    await page.close();
    for (const viewport of [
      { width: 390, height: 844 },
      { width: 412, height: 915 },
    ]) {
      const phone = await browser.newPage({
        viewport,
        isMobile: true,
        hasTouch: true,
      });
      await phone.goto(`${base}#agent=${agent}`);
      await phone
        .locator(".msg.assistant .content", { hasText: "Card parent ready" })
        .waitFor();
      await phone.locator("#pane-fab").tap();
      await phone.locator('.pane-menu-item[data-pane="side"]').tap();
      const side = phone.frameLocator(`iframe[data-side="${id}"]`);
      await side
        .locator(".msg.assistant .content", { hasText: "Side card answer" })
        .waitFor();
      await side.locator("#input").waitFor();
      const parent = await phone.evaluate(() => {
        const x = innerWidth / 2;
        const y =
          document.querySelector("#topbar")!.getBoundingClientRect().bottom + 8;
        const hits = document.elementsFromPoint(x, y);
        return {
          x,
          y,
          top: hits[0]?.id,
          thread: hits.some((node) => node.closest("#messages")),
        };
      });
      expect(parent).toMatchObject({ top: "pane-backdrop", thread: true });
      if (shots)
        await phone.screenshot({
          path: `${shots}/side-card-${viewport.width}.png`,
        });
      if (viewport.width === 412) {
        await phone.setViewportSize({ width: 412, height: 575 });
        await phone.waitForFunction("visualViewport.height === 575");
      } else
        await phone.evaluate(() => {
          const browser = globalThis as any;
          const viewport = browser.visualViewport;
          const height = Object.getOwnPropertyDescriptor(
            browser.VisualViewport.prototype,
            "height",
          )!;
          Object.defineProperty(viewport, "height", {
            configurable: true,
            get: () => height.get!.call(viewport) - 340,
          });
          viewport.dispatchEvent(new browser.Event("resize"));
        });
      await phone.waitForFunction(
        "document.querySelector('#panes').getBoundingClientRect().bottom <= visualViewport.offsetTop + visualViewport.height",
      );
      const composer = (await side.locator("#input").boundingBox())!;
      const tapAt = {
        x: composer.x + composer.width / 2,
        y: composer.y + composer.height / 2,
      };
      expect(
        await phone.evaluate(
          ({ x, y }) =>
            y < visualViewport!.offsetTop + visualViewport!.height &&
            document.elementFromPoint(x, y)?.matches("iframe.side-frame"),
          tapAt,
        ),
      ).toBe(true);
      await phone.touchscreen.tap(tapAt.x, tapAt.y);
      await side.locator("#input:focus").waitFor();
      await phone.touchscreen.tap(parent.x, parent.y);
      await phone.locator("#panes.overlay").waitFor({ state: "detached" });
      expect(await phone.locator(`iframe[data-side="${id}"]`).isVisible()).toBe(
        false,
      );
      if (viewport.width === 412) {
        const bubble = phone.locator(".side-bubble");
        await expectHitCorners(bubble);
        await checkedTap(bubble);
        const answer = "Held reply: bubble";
        await side.locator("#input").fill(`Reply only ${answer}`);
        await side.getByRole("button", { name: "Send message" }).tap();
        await browserExpect(bubble).toHaveAccessibleName(/running/);
        await checkedTap(bubble);
        await browserExpect(bubble).toHaveAccessibleName(/Expand.*running/);
        await screenshot(phone, "bubble-running-412");
        await dragBubble(phone);
        await browserExpect(bubble).toHaveAttribute("aria-expanded", "false");
        expect((await checkedHitPoint(bubble)).x).toBeLessThan(100);
        await postFixture(base, "release", { agent: answer });
        await browserExpect(bubble).toHaveAccessibleName(/unread reply/);
        await phone.setViewportSize(viewport);
        await phone.waitForFunction("visualViewport.height === 915");
        await expectHitCorners(bubble);
        await phone.waitForFunction(
          () =>
            document.querySelector(".side-bubble")!.getBoundingClientRect()
              .top >
            innerHeight / 2,
        );
        const moved = await checkedHitPoint(bubble);
        await phone.reload();
        await browserExpect(bubble).toHaveAccessibleName(
          "Expand side chat, unread reply",
        );
        await browserExpect(bubble).toHaveAttribute("aria-expanded", "false");
        await phone.waitForFunction(
          ({ x, y }) =>
            document.elementFromPoint(x, y)?.closest(".side-bubble"),
          moved,
        );
        await screenshot(phone, "bubble-unread-412");
        await phone.locator("#up-top").press("Enter");
        await browserExpect(phone.locator("#conv-title")).not.toHaveText(
          "Choose a model",
        );
        await browserExpect(bubble).toBeHidden();
        await phone.goBack();
        await phone
          .locator(`#sidebar.open .agent[data-id="${agent}"] .title`)
          .tap();
        await browserExpect(bubble).toHaveAccessibleName(/unread reply/);
        await checkedTap(bubble);
        await side.getByText(answer, { exact: true }).waitFor();
        await side.locator("#input").fill("Keep this draft");
        await phone.goBack();
        await browserExpect(bubble).toHaveAccessibleName("Expand side chat");
        await dragBubble(phone, true);
        await browserExpect(bubble).toBeHidden();
        await checkedTap(phone.locator("#pane-fab"));
        await checkedTap(phone.locator('.pane-menu-item[data-pane="side"]'));
        await side.getByText(answer, { exact: true }).waitFor();
        await browserExpect(side.locator("#input")).toHaveValue(
          "Keep this draft",
        );
        const remove = phone.getByRole("button", { name: "Remove bubble" });
        await expectHitCorners(remove);
        await checkedTap(remove);
        await browserExpect(bubble).toBeHidden();
        await browserExpect(phone.locator("#pane-fab")).toBeFocused();
        await phone.reload();
        await phone.locator("#pane-fab").tap();
        await browserExpect(bubble).toBeHidden();
        await phone.locator('.pane-menu-item[data-pane="side"]').tap();
        await browserExpect(side.locator("#input")).toHaveValue(
          "Keep this draft",
        );
        await phone.setViewportSize({ width: 640, height: 360 });
        await browserExpect(remove).toBeHidden();
        expect(
          (await phone.locator("#panes").boundingBox())!.height,
        ).toBeGreaterThanOrEqual(280);
        await phone.setViewportSize({ width: 412, height: 180 });
        await browserExpect(remove).toBeHidden();
        await expectHitCorners(bubble);
        await side.locator("#input").tap();
        await browserExpect(side.locator("#input")).toBeFocused();
        await screenshot(phone, "bubble-short-412");
        await phone.setViewportSize(viewport);
        await expectHitCorners(remove);
      }
      await phone.close();
    }

    const { context, page: phone } = await openPage(browser, {
      viewport: { width: 412, height: 915 },
      touch: true,
    });
    try {
      await phone.goto(`${base}#agent=${agent}`);
      await phone
        .locator(".msg.assistant .content", { hasText: "Card parent ready" })
        .waitFor();
      const parent = await phone.locator("#topbar").evaluate((titlebar) => ({
        x: innerWidth / 2,
        y: titlebar.getBoundingClientRect().bottom + 8,
      }));
      const draft = phone.locator("#input");
      const menu = phone.getByRole("menu", { name: "Send options" });
      const btw = menu.getByRole("menuitem", {
        name: "Ask in side chat",
        exact: true,
      });
      await checkedTap(draft);
      await holdSend(phone);
      await browserExpect(btw).toBeDisabled();
      await browserExpect(btw).toHaveAccessibleDescription(
        "/btw needs a question",
      );
      await phone.keyboard.press("Escape");
      await browserExpect(menu).toBeHidden();
      await browserExpect(draft).toBeFocused();

      const question = "Reply only Phone side answer";
      await draft.fill(question);
      await phone.locator("#file-input").setInputFiles({
        name: "notes.txt",
        mimeType: "text/plain",
        buffer: Buffer.from("Side questions cannot include attachments."),
      });
      const remove = phone.getByRole("button", { name: "Remove notes.txt" });
      await remove.waitFor();
      await holdSend(phone);
      await browserExpect(btw).toBeDisabled();
      await browserExpect(btw).toHaveAccessibleDescription(
        "Remove attachments to ask in side chat",
      );
      await phone.keyboard.press("Escape");
      await checkedTap(remove);
      await browserExpect(remove).toBeHidden();
      await draft.evaluate((input) => {
        const page = globalThis as any;
        page.blurs = 0;
        page.toggles = 0;
        page.exposed = 0;
        input.addEventListener("focusout", () => page.blurs++);
        addEventListener("touchstart", (event) => {
          if (document.activeElement === input && !event.defaultPrevented)
            page.exposed++;
        });
        document
          .querySelector("#send-menu")!
          .addEventListener("toggle", () => page.toggles++);
        document
          .querySelector("#send-alternate")!
          .addEventListener(
            "click",
            () => (page.chosen = `${document.activeElement?.id}:${page.blurs}`),
          );
      });
      const blurs = () =>
        phone.evaluate(() => {
          const page = globalThis as any;
          return page.blurs + page.exposed;
        });

      await holdSend(phone);
      await browserExpect(menu).toBeVisible();
      await browserExpect(btw).toHaveAccessibleDescription("");
      await browserExpect(draft).toBeFocused();
      expect(await blurs()).toBe(0);
      await browserExpect(draft).toHaveValue(question);
      await expectHitCorners(btw);
      await screenshot(phone, "send-btw-menu-412");
      await phone.touchscreen.tap(parent.x, parent.y);
      await browserExpect(menu).toBeHidden();
      await browserExpect(draft).toBeFocused();
      expect(await blurs()).toBe(0);
      if (process.env.RECURSE_BROWSER_SCREENSHOT_DIR) {
        await phone.setViewportSize({ width: 390, height: 844 });
        await holdSend(phone);
        await screenshot(phone, "send-btw-menu-390");
        await phone.touchscreen.tap(parent.x, parent.y);
        await browserExpect(menu).toBeHidden();
        await phone.setViewportSize({ width: 412, height: 915 });
      }

      await holdSend(phone);
      await checkedTap(btw);
      expect(await phone.evaluate(() => (globalThis as any).chosen)).toBe(
        "input:0",
      );
      expect(await blurs()).toBe(0);
      await phone
        .frameLocator("iframe.side-frame")
        .locator(".msg.assistant .content", { hasText: "Phone side answer" })
        .last()
        .waitFor();
      await browserExpect(
        phone.locator(".msg.user", { hasText: question }),
      ).toHaveCount(0);
      await phone.touchscreen.tap(parent.x, parent.y);
      await phone.locator("#panes.overlay").waitFor({ state: "detached" });
      await screenshot(phone, "bubble-collapsed-412");
      await draft.fill("Reply only Plain phone send");
      await holdSend(phone);
      await switchSide(phone, false);
      await browserExpect(menu).toBeHidden();
      await browserExpect(phone.locator(".side-bubble")).toHaveCount(0);
      await browserExpect(phone.locator("#send")).not.toHaveAttribute(
        "aria-haspopup",
        "menu",
      );
      await browserExpect(draft).toHaveValue("Reply only Plain phone send");
      await switchSide(phone, true);
      await browserExpect(phone.locator(".side-bubble")).toBeVisible();
      await browserExpect(phone.locator("#send")).toHaveAttribute(
        "aria-haspopup",
        "menu",
      );
      const opened = await phone.evaluate(() => (globalThis as any).toggles);
      await checkedTap(phone.getByRole("button", { name: "Send message" }));
      await phone
        .locator(".msg.assistant .content", { hasText: "Plain phone send" })
        .waitFor();
      expect(await phone.evaluate(() => (globalThis as any).toggles)).toBe(
        opened,
      );
      await browserExpect(
        phone.locator(".msg.user", { hasText: "Plain phone send" }),
      ).toHaveCount(1);
    } finally {
      await context.close();
    }
    const copy = await browser.newPage({
      viewport: { width: 1280, height: 800 },
    });
    await switchSide(copy, true);
    const gate = Promise.withResolvers<void>();
    const script = "**/plugins/side-chats/*/web.js";
    await copy.route(script, async (route) => {
      await gate.promise;
      await route.continue();
    });
    const loading = copy.waitForRequest(script);
    await copy.goto(`${base}#agent=${agent}`, {
      waitUntil: "domcontentloaded",
    });
    await loading;
    const question = "/btw Reply only Copied side answer";
    const editor = copy.locator("#input:enabled");
    try {
      await copy
        .locator(".msg.assistant .content", { hasText: "Plain phone send" })
        .waitFor();
      await editor.fill(question);
      await editor.press("Enter");
      await browserExpect(copy.locator("#send-status")).toHaveText(
        "/btw unavailable",
      );
      await browserExpect(editor).toHaveValue(question);
    } finally {
      gate.resolve();
    }
    await copy.locator(".rail-btn[data-pane=side]").waitFor();
    await editor.press("Enter");
    await copy
      .frameLocator("#panes iframe.side-frame")
      .getByText("Copied side answer", { exact: true })
      .waitFor();
    await browserExpect(
      copy.locator(".msg.user", { hasText: question }),
    ).toHaveCount(0);
    await copy.close();
  },
];
if (import.meta.main) await runBrowserTests([["side-card", tests]]);
