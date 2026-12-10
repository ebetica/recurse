import { expect } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect as browserExpect } from "playwright/test";
import { startEnvironment } from "../../src/environments/serve";
import { openPage, rootAgentId, screenshot, type BrowserTest } from "./harness";
import { gotoRoot, openSettingsPanel, startNewAgent } from "./app_page";
import { expectHitCorners } from "./page_checks";
import { closeDetails } from "./settings_support";

const TOKEN = "rmt_browser-token-0123456789abcdef";

export const tests: BrowserTest[] = [
  // Feature: #3914 Settings adds a loopback environment, a new agent placed there shows its label on its row and header, and removal asks first.
  async function test_environment_settings_picker_and_chip(browser, base) {
    const environment = await startEnvironment({
      dataDir: await mkdtemp(join(tmpdir(), "browser-environment-")),
      port: 0,
      hostname: "127.0.0.1",
      token: TOKEN,
      release: "test",
      env: { ...process.env, RECURSE_ENVIRONMENT_TOKEN: TOKEN },
    });
    try {
      for (const [width, label, chip] of [
        [1280, "recurse-sandbox-7f9c2d4b8e-xk2pq", "recur…"],
        [412, "phone-pod-5d8b7c9f4-q2wzx", "phone…"],
      ] as const) {
        const phone = width === 412;
        const { context, page } = await openPage(browser, {
          viewport: { width, height: 844 },
          isMobile: phone,
          hasTouch: phone,
        });
        try {
          await gotoRoot(page, base);
          await page.locator(".agent").first().waitFor();
          await browserExpect(
            page.locator(".agent .environment-chip"),
          ).toHaveCount(0);
          await openSettingsPanel(page);
          await page
            .locator('#settings-nav button[data-cat="environments"]')
            .click();
          await page
            .getByRole("button", { name: /^Add an environment/ })
            .click();
          await page.getByLabel("Label", { exact: true }).fill(label);
          await page
            .getByLabel("Address", { exact: true })
            .fill(environment.address("127.0.0.1"));
          const token = page.getByLabel("Token", { exact: true });
          await token.fill(TOKEN);
          const added = page.waitForResponse(
            (response) =>
              response.url() === `${base}api/v1/environments` &&
              response.request().method() === "POST",
          );
          await page.getByRole("button", { name: "Add environment" }).click();
          expect((await added).ok()).toBeTrue();
          const entry = page.locator(
            `.environment-entry[data-environment="${label}"]`,
          );
          const opener = entry.locator(":scope > .settings-row");
          await browserExpect(opener).toContainText("Connected");
          await opener.click();
          await browserExpect(entry).toContainText(/SHA-256 [0-9A-F]{64}/);
          await browserExpect(
            page.locator(".environments-settings"),
          ).not.toContainText(TOKEN);
          await screenshot(page, `environments/settings-${width}`);
          await closeDetails(page);
          if (phone) await page.keyboard.press("Escape");
          await page.getByRole("button", { name: "Close settings" }).click();
          await page
            .locator("#settings-overlay.on")
            .waitFor({ state: "hidden" });

          await startNewAgent(page);
          const picker = page.locator("#draft-environment");
          const select = picker.getByLabel("Environment");
          await browserExpect(select).toHaveValue("local");
          await expectHitCorners(picker, phone ? 44 : 36);
          await select.selectOption(label);
          const created = page.waitForResponse(
            (response) =>
              response.url() === `${base}api/conversations` &&
              response.request().method() === "POST",
          );
          await page.locator("#input").fill("run on the other computer");
          await page.locator("#send").click();
          const response = await created;
          expect(response.ok()).toBeTrue();
          expect(response.request().postDataJSON().environment).toBe(label);
          const id = ((await response.json()) as { id: string }).id;
          const header = page.locator("#chip-environment");
          await browserExpect(header).toHaveText(chip);
          await browserExpect(header).toHaveAttribute(
            "title",
            `Environment: ${label}`,
          );
          await browserExpect(header).toBeVisible();
          await browserExpect(
            page.locator(`.agent[data-id="${id}"] .environment-chip`),
          ).toHaveText(chip);
          await browserExpect(
            page.locator(
              `.agent[data-id="${rootAgentId()}"] .environment-chip`,
            ),
          ).toHaveCount(0);
          await screenshot(page, `environments/header-chip-${width}`);

          await openSettingsPanel(page);
          await page
            .locator('#settings-nav button[data-cat="environments"]')
            .click();
          await opener.click();
          const remove = entry.getByRole("button", { name: `Remove ${label}` });
          await expectHitCorners(remove, phone ? 44 : 36);
          await remove.click();
          const dialog = page.locator("dialog.confirm-dialog");
          await browserExpect(dialog).toContainText(
            "stop running commands until it's added again",
          );
          await screenshot(page, `environments/remove-confirm-${width}`);
          const confirm = dialog.getByRole("button", { name: "Remove" });
          await expectHitCorners(confirm, phone ? 44 : 36);
          await confirm.click();
          await browserExpect(entry).toHaveCount(0);
          await browserExpect(
            page.locator(".environments-settings"),
          ).toContainText(`1 agent still on ${label}: New agent.`);
          await screenshot(page, `environments/removed-${width}`);
          if (phone) await page.keyboard.press("Escape");
          await page.getByRole("button", { name: "Close settings" }).click();
          await browserExpect(
            page.locator(".environment-chip:visible"),
          ).toHaveCount(0);
        } finally {
          await context.close();
        }
      }
    } finally {
      await environment.stop();
    }
  },
];
