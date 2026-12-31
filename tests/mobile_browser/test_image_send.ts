import { expect } from "bun:test";
import type { Locator, Route } from "playwright";
import { expect as browserExpect } from "playwright/test";
import {
  openPage,
  rootAgentId,
  runBrowserTests,
  screenshot,
  type BrowserTest,
} from "./harness";
import { reselect, startNewAgent } from "./app_page";
import { expectHitCorners } from "./page_checks";

// Feature: #4375 a message can be sent before its files finish uploading.
const beforeUploadEnds: BrowserTest = async (browser, base) => {
  for (const width of [1280, 412]) {
    const touch = width === 412;
    const { context, page, errors } = await openPage(browser, {
      viewport: { width, height: 915 },
      touch,
    });
    const press = (target: Locator) => (touch ? target.tap() : target.click());
    const deliveries: { path: string; content: string; id: string }[] = [];
    context.on("request", (request) => {
      const { pathname } = new URL(request.url());
      if (request.method() !== "POST") return;
      if (!pathname.endsWith("/deliver")) return;
      const { content, client_message_id: id } = request.postDataJSON();
      if (!deliveries.some((delivery) => delivery.id === id))
        deliveries.push({ path: pathname, content, id });
    });
    let release = () => {};
    let held = Promise.resolve();
    const hold = () => {
      held = new Promise((resolve) => (release = resolve));
    };
    const uploads: (string | null)[] = [];
    let answer: (route: Route) => Promise<void> = (route) => route.continue();
    await context.route(
      (url) => url.pathname === "/api/attachments",
      async (route) => {
        const { searchParams } = new URL(route.request().url());
        uploads.push(searchParams.get("owner"));
        await held;
        if (route.request().failure()) return;
        await answer(route).catch(() => {});
      },
    );
    const input = page.locator("#input");
    const send = page.locator("#send");
    const pending = page.locator("#messages .msg.user.pending");
    const picture = await page.evaluate(() => {
      const canvas = document.createElement("canvas");
      canvas.width = 320;
      canvas.height = 200;
      const paint = canvas.getContext("2d")!;
      paint.fillStyle = "#3477a0";
      paint.fillRect(0, 0, 320, 200);
      paint.fillStyle = "#e8b04a";
      paint.fillRect(40, 40, 120, 120);
      return canvas.toDataURL("image/png").split(",")[1]!;
    });
    const pick = async (name: string) => {
      const chooser = page.waitForEvent("filechooser");
      await press(page.locator("#attach"));
      if (touch)
        await press(page.getByRole("button", { name: "Photos", exact: true }));
      await (
        await chooser
      ).setFiles({
        name,
        mimeType: "image/png",
        buffer: Buffer.from(picture, "base64"),
      });
      await shows(page.locator(`#attachments img`));
    };
    const shows = async (image: Locator) => {
      await image.waitFor();
      await browserExpect
        .poll(() => image.evaluate((img: any) => img.naturalWidth))
        .toBe(320);
    };
    const say = async (text: string) => {
      await input.fill(text);
      await browserExpect(send).toBeEnabled();
      await press(send);
      await browserExpect(input).toHaveValue("");
    };
    const inSecondTab = async (label: string, agent: string) => {
      const second = await context.newPage();
      await second.goto(`${base}#agent=${agent}`);
      await shows(second.locator(`#messages img[alt="${label}.png"]`));
      return second;
    };
    const agentShown = () => new URL(page.url()).hash.slice("#agent=".length);
    const reloadOnceSaved = async (label: string) => {
      await (await inSecondTab(label, agentShown())).close();
      await page.reload();
    };
    const sendBoth = async (label: string) => {
      hold();
      deliveries.length = 0;
      await pick(`${label}.png`);
      await say(`Look at ${label}`);
      await browserExpect(page.locator("#attachments img")).toHaveCount(0);
      await shows(pending.locator(`img[alt="${label}.png"]`));
      await say(`Reply only After ${label}`);
      await browserExpect(pending).toHaveCount(2);
      expect(deliveries).toEqual([]);
    };
    const arrivesOnce = async (label: string) => {
      release();
      await browserExpect.poll(() => deliveries.length).toBe(2);
      expect(deliveries.map(({ content }) => content)).toEqual([
        expect.stringMatching(
          new RegExp(
            `^Look at ${label}\\n\\n!\\[${label}\\.png\\]\\(/api/conversations/[^)]+\\)$`,
          ),
        ),
        `Reply only After ${label}`,
      ]);
      await browserExpect(pending).toHaveCount(0);
      for (const text of [`Look at ${label}`, `Reply only After ${label}`])
        await browserExpect(
          page.locator("#messages .msg.user", { hasText: text }),
        ).toHaveCount(1);
      await shows(page.locator(`#messages img[alt="${label}.png"]`));
      expect(deliveries).toHaveLength(2);
      expect(deliveries[0]!.path).toBe(deliveries[1]!.path);
    };
    try {
      const seeded = await page.request.post(
        `${base}__browser-test/seed-posted-quadrants`,
        { data: Buffer.from(picture, "base64") },
      );
      const { demo } = await seeded.json();
      await page.goto(`${base}#agent=${demo}`);
      await page.locator("#attach:enabled").waitFor();

      const setFiles = async (on: boolean) => {
        const response = await page.request.post(
          `${base}api/settings/plugins`,
          {
            data: { name: "files", on },
          },
        );
        expect(response.status()).toBe(200);
        await browserExpect(page.locator("#attach")).toHaveCount(on ? 1 : 0);
      };
      await sendBoth("held");
      if (!touch) await setFiles(false);
      await screenshot(page, `image-send/uploading-${width}`);
      const other = await inSecondTab("held", demo);
      const copy = other.locator('#messages img[alt="held.png"]');
      if (touch) await page.goBack();
      await reselect(page, rootAgentId());
      await browserExpect(pending).toHaveCount(0);
      release();
      await browserExpect.poll(() => deliveries.length).toBe(2);
      if (touch) await page.goBack();
      await reselect(page, demo);
      await arrivesOnce("held");
      if (!touch) await setFiles(true);
      expect(deliveries[0]!.path).toContain(demo);
      await browserExpect(
        other.locator("#messages .msg.user.pending"),
      ).toHaveCount(0);
      await shows(copy);
      expect(deliveries).toHaveLength(2);
      await other.close();
      await screenshot(page, `image-send/sent-${width}`);

      let tries = 0;
      answer = async (route) => {
        const response = await route.fetch();
        if (++tries === 1) return route.abort("connectionreset");
        return route.fulfill({ response });
      };
      let showStored = () => {};
      const previews = new Promise<void>((resolve) => (showStored = resolve));
      await sendBoth("reload");
      await reloadOnceSaved("reload");
      await shows(pending.locator('img[alt="reload.png"]'));
      await browserExpect(pending).toHaveCount(2);
      expect(deliveries).toEqual([]);
      await page.route(/\/attachments\/[^/]+\/(preview|thumbnail)$/, (route) =>
        previews.then(() => route.continue()).catch(() => {}),
      );
      await arrivesOnce("reload");
      showStored();
      expect(tries).toBe(2);

      answer = (route) =>
        route.fulfill({ status: 413, json: { detail: "file too large" } });
      deliveries.length = 0;
      await pick("refused.png");
      await say("Keep these words");
      const status = page.locator("#send-status");
      await browserExpect(status).toHaveText(
        "Couldn't upload refused.png: file too large. — Retry now",
      );
      const edit = pending.getByRole("button", { name: "Edit" });
      await expectHitCorners(edit);
      await screenshot(page, `image-send/failed-${width}`);
      answer = (route) => route.continue();
      hold();
      await pick("behind.png");
      await say("Look at behind");
      await browserExpect(pending).toHaveCount(2);
      await browserExpect(pending.last()).toContainText("Uploading…");
      release();
      await browserExpect(pending.last()).not.toContainText("Uploading…");
      await shows(pending.last().locator('img[alt="behind.png"]'));
      expect(deliveries).toEqual([]);
      await press(edit);
      await browserExpect(input).toHaveValue("Keep these words");
      await shows(page.locator("#attachments img"));
      await browserExpect(pending).toHaveCount(0);
      await browserExpect(status).toHaveText("");
      expect(deliveries).toHaveLength(1);
      expect(deliveries[0]!.content).toContain("![behind.png](/api/");
      await press(send);
      await browserExpect.poll(() => deliveries.length).toBe(2);
      expect(deliveries[1]!.content).toContain("![refused.png](/api/");
      await page
        .locator("#messages .msg.user:not(.pending)", {
          hasText: "Keep these words",
        })
        .locator("xpath=following-sibling::*")
        .getByText("Acknowledged. Images: 1", { exact: true })
        .waitFor();

      const queuing = Promise.withResolvers<void>();
      const delivering = Promise.withResolvers<void>();
      await page.route(/\/deliver$/, async (route) => {
        const { content } = route.request().postDataJSON();
        if (content === "Already queued") await queuing.promise;
        if (content.startsWith("Look at later")) await delivering.promise;
        await route.continue().catch(() => {});
      });
      await say("Hold this reply");
      await say("Already queued");
      await browserExpect(pending).toHaveText([/Already queued/]);
      hold();
      await pick("later.png");
      await say("Look at later");
      const inOrder = [/Already queued/, /Look at later/];
      await browserExpect(pending).toHaveText(inOrder);
      release();
      await browserExpect(pending.last()).not.toContainText("Uploading…");
      await browserExpect(pending).toHaveText(inOrder);
      const laterSent = page.waitForRequest(
        (request) =>
          request.url().endsWith("/deliver") &&
          request.postDataJSON().content.startsWith("Look at later"),
      );
      queuing.resolve();
      await laterSent;
      await browserExpect(pending).toHaveText(inOrder);
      delivering.resolve();
      await page.request.post(`${base}__browser-test/release-quadrants`, {
        data: { agent: demo },
      });
      await browserExpect(pending).toHaveCount(0);

      const agents = async () => {
        const tree = await page.request.get(`${base}api/tree`);
        return ((await tree.json()) as unknown[]).length;
      };
      const before = await agents();
      hold();
      deliveries.length = 0;
      if (touch) await page.goBack();
      await startNewAgent(page);
      const backInBox = async () => {
        await browserExpect(input).toHaveValue("Look at first");
        await shows(page.locator("#attachments img"));
      };
      const createAnswers = (reply: (route: Route) => unknown) =>
        page.route(`${base}api/conversations`, (route) => void reply(route), {
          times: 1,
        });

      let expired = true;
      await page.route(`${base}**`, (route) => {
        if (route.request().isNavigationRequest()) expired = false;
        const { pathname } = new URL(route.request().url());
        return expired && pathname.startsWith("/api/")
          ? route.fulfill({ status: 401, json: { detail: "Not signed in" } })
          : route.fallback();
      });
      await pick("first.png");
      await say("Look at first");
      await browserExpect(status).toContainText("Session expired");
      await press(page.getByRole("button", { name: "Log in", exact: true }));
      await backInBox();

      const creating = Promise.withResolvers<void>();
      await createAnswers(() => creating.resolve());
      await browserExpect(send).toBeEnabled();
      await press(send);
      await creating.promise;
      await shows(pending.locator('img[alt="first.png"]'));
      await input.fill("Too early");
      await browserExpect(send).toBeDisabled();
      const listing = Promise.withResolvers<void>();
      await page.route(`${base}api/backends`, (route) =>
        listing.promise.then(() => route.continue()).catch(() => {}),
      );
      await page.reload();
      await backInBox();

      await createAnswers((route) =>
        route.fulfill({ status: 422, json: { detail: "No room" } }),
      );
      await press(send);
      await browserExpect(status).toHaveText("No room");
      const listed = page.evaluate(
        () =>
          new Promise<void>((resolve) =>
            window.addEventListener(
              "recurse:backends-change",
              () => resolve(),
              { once: true },
            ),
          ),
      );
      listing.resolve();
      await listed;
      expect(await status.textContent()).toBe("No room");
      await backInBox();

      await createAnswers(async (route) => {
        await route.fetch();
        await route.abort("connectionreset");
      });
      await press(send);
      await page.waitForURL((url) => url.hash.startsWith("#agent="));
      await say("Reply only After first");
      await browserExpect(pending).toHaveCount(2);
      await reloadOnceSaved("first");
      await shows(pending.locator('img[alt="first.png"]'));
      await arrivesOnce("first");
      expect(await agents()).toBe(before + 1);
      expect(deliveries[0]!.path).not.toContain(demo);

      const open = (agent: string) => page.goto(`${base}#agent=${agent}`);
      const created = agentShown();
      hold();
      deliveries.length = 0;
      await pick("deleted.png");
      await say("Never sent");
      await open(demo);
      await pick("kept.png");
      await say("Look at kept");
      await open(created);
      await browserExpect(pending).toContainText("Never sent");
      const deleted = await page.request.delete(
        `${base}api/conversations/${created}`,
      );
      expect(deleted.ok()).toBeTrue();
      await page.waitForURL((url) => !url.hash.includes(created));
      await open(demo);
      await (await inSecondTab("kept", demo)).close();
      uploads.length = 0;
      await page.reload();
      await browserExpect(pending).toContainText("Look at kept");
      release();
      await shows(page.locator('#messages img[alt="kept.png"]'));
      await browserExpect(pending).toHaveCount(0);
      expect(uploads).toEqual([demo]);
      expect(deliveries.map(({ path }) => path)).toEqual([
        `/api/conversations/${demo}/deliver`,
      ]);
      expect(errors).toEqual([]);
    } finally {
      release();
      await context.close();
    }
  }
};

export const tests = [beforeUploadEnds];
if (import.meta.main) await runBrowserTests([["image-send", tests]]);
