import { expect } from "bun:test";
import { expect as browserExpect } from "playwright/test";
import { captureErrors, type BrowserTest } from "./harness";

declare const window: any;
declare const document: any;
declare const requestAnimationFrame: any;

export const tests: BrowserTest[] = [
  // Regression: #4459 a message sent to a working agent showed twice, or with blank space around it (#4469), until it was stored.
  async function test_recorded_websocket_steer(browser, base) {
    const page = await browser.newPage();
    const errors = captureErrors(page);
    try {
      for (let count = 0; count < 2; count++) {
        const seeded = await page.request.post(
          `${base}__browser-test/seed-provider-replay`,
          { data: { name: "openai-codex-auto", copies: 2 } },
        );
        const { agent } = await seeded.json();
        if (!count) await page.goto(base);
        await page.locator(`.agent[data-id="${agent}"]`).click();
        await page.locator(`.agent.selected[data-id="${agent}"]`).waitFor();
        await page.locator("#model-row.on").waitFor();
        await page.locator("#input").fill("Public steer message.");
        await page.locator("#send").click();
        await page.locator(".working.status-bar").waitFor();
        await browserExpect
          .poll(async () => {
            const status = await (
              await page.request.post(
                `${base}__browser-test/provider-replay-status`,
                { data: { agent } },
              )
            ).json();
            const view = await (
              await page.request.get(`${base}api/conversations/${agent}/view`)
            ).json();
            return { requests: status.requests, turn: view.turn_status };
          })
          .toEqual({ requests: 1, turn: "running" });
        await page.locator("#input").fill("Public steer message.");
        await page.locator("#messages .msg.user:not(.pending)").waitFor();
        await page.evaluate(() => {
          window.steerFrames = [];
          const frame = () => {
            const shown = [...document.querySelectorAll("#messages .msg.user")]
              .filter(
                (message) =>
                  message.querySelector(".bubble").textContent ===
                  "Public steer message.",
              )
              .map((message) =>
                message.dataset.clientMessageId
                  ? "unsent"
                  : message.matches(".pending")
                    ? "queued"
                    : "stored",
              )
              .join(" + ");
            if (shown !== window.steerFrames.at(-1))
              window.steerFrames.push(shown);
            requestAnimationFrame(frame);
          };
          frame();
        });
        const answered = Promise.withResolvers<void>();
        await page.route(
          `${base}api/conversations/${agent}/deliver`,
          async (route) => {
            const response = await route.fetch();
            await answered.promise;
            await route.fulfill({ response });
          },
        );
        const delivery = page.waitForResponse(
          (response) =>
            response.url().endsWith(`/api/conversations/${agent}/deliver`) &&
            response.request().method() === "POST",
        );
        await page.locator("#input").press("Enter");
        await page
          .locator("#messages .msg.user.pending:not([data-client-message-id])")
          .waitFor();
        answered.resolve();
        expect((await (await delivery).json()).steer).toBeTrue();
        const replies = page.getByText("RECORDED_PROVIDER_OK", { exact: true });
        await replies.nth(1).waitFor();
        await browserExpect(page.locator("#send.stop")).toHaveCount(0);
        await browserExpect
          .poll(async () => {
            const status = await (
              await page.request.post(
                `${base}__browser-test/provider-replay-status`,
                { data: { agent } },
              )
            ).json();
            const view = await (
              await page.request.get(`${base}api/conversations/${agent}/view`)
            ).json();
            return { requests: status.requests, turn: view.turn_status };
          })
          .toEqual({ requests: 2, turn: "idle" });
        await browserExpect(
          page.locator("#messages .msg.user:not(.pending)"),
        ).toHaveCount(2);
        const frames = await page.evaluate(() => window.steerFrames);
        expect(frames).toEqual([
          "stored",
          "stored + unsent",
          "stored + queued",
          "stored + stored",
        ]);
        const view = JSON.stringify(
          await (
            await page.request.get(`${base}api/conversations/${agent}/view`)
          ).json(),
        );
        const steer = view.lastIndexOf("Public steer message.");
        expect(view.indexOf("RECORDED_PROVIDER_OK")).toBeLessThan(steer);
        expect(view.lastIndexOf("RECORDED_PROVIDER_OK")).toBeGreaterThan(steer);
        const status = await page.request.post(
          `${base}__browser-test/provider-replay-status`,
          { data: { agent, close: true } },
        );
        expect(await status.json()).toEqual({ requests: 2, failures: [] });
        expect(
          await page.locator(".activity-group-toggle").allTextContents(),
        ).not.toContain("Summary");
      }
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  },
  // Regression: #2634 stop must consume the first recording before the agent message consumes the second.
  async function test_recorded_anthropic_stop_and_agent_message(browser, base) {
    const page = await browser.newPage();
    const errors = captureErrors(page);
    try {
      const seeded = await page.request.post(
        `${base}__browser-test/seed-provider-replay`,
        { data: { name: "anthropic-sse", copies: 2 } },
      );
      const { agent } = await seeded.json();
      await page.goto(`${base}#agent=${agent}`);
      await page.locator(`.agent.selected[data-id="${agent}"]`).waitFor();
      await page.locator("#model-row.on").waitFor();
      await page.locator("#input").fill("Public stopped message.");
      await page.locator("#send").click();
      await page.locator(".working.status-bar").waitFor();
      await browserExpect
        .poll(async () => {
          const status = await page.request.post(
            `${base}__browser-test/provider-replay-status`,
            { data: { agent } },
          );
          expect(status.ok()).toBeTrue();
          return (await status.json()).requests;
        })
        .toBe(1);
      await page.locator("#send.stop").click();
      await page.locator("#send.stop.armed").click();
      await browserExpect(page.locator("#send.stop")).toHaveCount(0);
      await browserExpect(page.locator(".working.status-bar")).toHaveCount(0);
      const delivered = await page.request.post(
        `${base}__browser-test/provider-replay-status`,
        { data: { agent, message: "PUBLIC_AGENT_MESSAGE" } },
      );
      expect(delivered.ok()).toBeTrue();
      await page.getByText("RECORDED_PROVIDER_OK", { exact: true }).waitFor();
      await browserExpect(page.locator("#send.stop")).toHaveCount(0);
      const status = await page.request.post(
        `${base}__browser-test/provider-replay-status`,
        { data: { agent, close: true } },
      );
      expect(await status.json()).toEqual({ requests: 2, failures: [] });
      const view = await (
        await page.request.get(`${base}api/conversations/${agent}/view`)
      ).json();
      expect(JSON.stringify(view)).toContain("PUBLIC_AGENT_MESSAGE");
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  },
];
