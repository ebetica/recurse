import { expect } from "bun:test";
import { expect as browserExpect } from "playwright/test";
import { captureErrors, postFixture, type BrowserTest } from "./harness";
import { expectHitCorners } from "./page_checks";

export const tests: BrowserTest[] = [
  // Feature: #4223 A blocked prompt's failed turns can be removed from later model requests.
  async function test_durable_blocked_prompt_is_removed_from_context(
    browser,
    base,
  ) {
    const { agent } = await postFixture(base, "seed-durable-rejected", {
      agent: "durable-rejected-prompt-blocked",
      kind: "prompt-blocked",
      errorMessage: "Google prompt blocked: OTHER",
    });
    const page = await browser.newPage({
      viewport: { width: 412, height: 844 },
      isMobile: true,
      hasTouch: true,
    });
    const errors = captureErrors(page);
    const removeUrl = `${base}api/conversations/${agent}/remove-blocked-prompt`;
    const deliver = async (id: string, content: string) => {
      const response = await page.request.post(
        `${base}api/conversations/${agent}/deliver`,
        { data: { content, client_message_id: id } },
      );
      expect(response.ok()).toBeTrue();
    };
    const notes = page.locator(".msg.assistant .error-note");
    const remove = page.getByRole("button", { name: "Remove from context" });
    try {
      await page.goto(`${base}#agent=${agent}`, {
        waitUntil: "domcontentloaded",
      });
      await page.locator("#input").waitFor();
      await deliver("blocked-1", "First question");
      await page.getByText("First answer.", { exact: true }).waitFor();
      await page.locator("#conv-status.running").waitFor({ state: "detached" });
      await deliver("blocked-2", "Rejected question");
      await notes.waitFor();
      await browserExpect(remove).toHaveCount(1);
      await page.locator("#conv-status.running").waitFor({ state: "detached" });
      await deliver("blocked-3", "Really?");
      await browserExpect(notes).toHaveCount(2);
      await browserExpect(remove).toHaveCount(1);
      expect(await notes.nth(1).innerText()).toContain(
        "Google prompt blocked: OTHER",
      );
      await browserExpect(notes.nth(1).locator("button")).toHaveCount(1);
      const reply = Number(
        await page
          .locator(".msg.assistant")
          .filter({ has: remove })
          .getAttribute("data-message-offset"),
      );
      const { session } = await (
        await page.request.get(`${base}api/conversations/${agent}/view`)
      ).json();
      const otherStorage = await page.request.post(removeUrl, {
        data: { session: `${agent}:d-0`, reply },
      });
      expect(otherStorage.status()).toBe(409);
      const agentCall = await page.request.post(removeUrl, {
        data: { session, reply },
        headers: { "x-recurse-agent": agent },
      });
      expect(agentCall.status()).toBe(403);
      await expectHitCorners(remove);
      await remove.tap();
      await page
        .getByText("Removed the 2 messages above from context.", {
          exact: true,
        })
        .waitFor();
      await browserExpect(remove).toHaveCount(0);
      const again = await page.request.post(removeUrl, {
        data: { session, reply },
      });
      expect(await again.json()).toEqual({ removed: 2 });
      await page.reload({ waitUntil: "domcontentloaded" });
      await page
        .getByText("Removed the 2 messages above from context.", {
          exact: true,
        })
        .waitFor();
      expect(await remove.count()).toBe(0);
      expect(await page.getByText("Really?", { exact: true }).count()).toBe(1);
      await page.locator("#input").fill("Next question");
      await page.locator("#send").tap();
      try {
        await browserExpect(page.locator("#send.stop")).toHaveCount(1);
      } finally {
        await postFixture(base, "release", { agent });
      }
      await page
        .getByText("The rejected question is not in my context.", {
          exact: true,
        })
        .waitFor();
      const prompt = await page.request.get(
        `${base}api/conversations/${agent}/prompt`,
      );
      const sent = JSON.stringify(
        (await prompt.json()).request.context.messages,
      );
      expect(sent).toContain("First question");
      expect(sent).toContain("Next question");
      expect(sent).not.toContain("Rejected question");
      expect(sent).not.toContain("Really?");
      const stale = await page.request.post(removeUrl, {
        data: { session, reply },
      });
      expect(stale.status()).toBe(409);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  },
];
