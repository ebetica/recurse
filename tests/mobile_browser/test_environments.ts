import { expect } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect as browserExpect } from "playwright/test";
import { startEnvironment } from "../../src/environments/serve";
import {
  openPage,
  postFixture,
  rootAgentId,
  screenshot,
  type BrowserTest,
} from "./harness";
import { gotoRoot, openSettingsPanel, startNewAgent } from "./app_page";
import { checkedTap, expectHitCorners } from "./page_checks";
import { closeDetails } from "./settings_support";

const TOKEN = "rmt_browser-token-0123456789abcdef";

export const tests: BrowserTest[] = [
  // Feature: #4218 #3914 choose a configured environment by key or tap, see its label on the agent, and confirm removal.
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
          await browserExpect(picker).toHaveAccessibleName(
            "Environment: local",
          );
          await expectHitCorners(picker);
          const option = page.getByRole("menuitemradio", { name: label });
          if (phone) {
            await checkedTap(picker);
            await expectHitCorners(option);
            await checkedTap(option);
          } else {
            await picker.press("Enter");
            await browserExpect(
              page.getByRole("menuitemradio", { name: "local", checked: true }),
            ).toBeFocused();
            await page.keyboard.press("ArrowDown");
            await browserExpect(option).toBeFocused();
            await page.keyboard.press("Enter");
            await browserExpect(picker).toBeFocused();
          }
          await browserExpect(picker).toHaveAccessibleName(
            `Environment: ${label}`,
          );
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
          await expectHitCorners(remove);
          await remove.click();
          const dialog = page.locator("dialog.confirm-dialog");
          await browserExpect(dialog).toContainText(
            "stop running commands until it's added again",
          );
          await screenshot(page, `environments/remove-confirm-${width}`);
          const confirm = dialog.getByRole("button", { name: "Remove" });
          await expectHitCorners(confirm);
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
  // Feature: #4175 Settings lists launched environments with their launcher, agent, state and last error, and Stop asks first.
  async function test_launched_environments_in_settings(browser, base) {
    try {
      const { demo, broken } = await postFixture(base, "seed-launched");
      for (const width of [1280, 412] as const)
        for (const colorScheme of ["light", "dark"] as const) {
          const phone = width === 412;
          const { context, page } = await openPage(browser, {
            viewport: { width, height: 844 },
            isMobile: phone,
            hasTouch: phone,
            colorScheme,
          });
          try {
            const theme = await page.request.post(`${base}api/settings/theme`, {
              data: { theme: "Tokyo Night", appearance: colorScheme },
            });
            expect(theme.ok()).toBeTrue();
            await gotoRoot(page, base);
            await page.locator(".agent").first().waitFor();
            await openSettingsPanel(page);
            await page
              .locator('#settings-nav button[data-cat="environments"]')
              .click();
            const settings = page.locator(".environments-settings");
            await browserExpect(settings).toContainText(
              "Launchers: broken, demo. An agent created on new:broken gets its own computer",
            );
            const running = page.locator(
              `.environment-entry[data-environment="${demo}"]`,
            );
            const failed = page.locator(
              `.environment-entry[data-environment="${broken}"]`,
            );
            await browserExpect(
              running.locator(":scope > .settings-row"),
            ).toContainText("Running");
            await browserExpect(
              failed.locator(":scope > .settings-row"),
            ).toContainText("Start failed");
            await screenshot(
              page,
              `environments/launched-${width}-${colorScheme}`,
            );
            await failed.locator(":scope > .settings-row").click();
            await browserExpect(failed).toContainText(
              "Started by launcher broken for Release check",
            );
            await browserExpect(failed).toContainText(
              "Last error: no capacity in us-east",
            );
            await browserExpect(failed).toContainText(
              "Starts when its agent next runs a command",
            );
            await browserExpect(
              failed.locator(`button[aria-label="Stop ${broken}"]`),
            ).toBeHidden();
            await screenshot(
              page,
              `environments/launched-error-${width}-${colorScheme}`,
            );
            await closeDetails(page);
            await running.locator(":scope > .settings-row").click();
            await browserExpect(running).toContainText(
              "Started by launcher demo for Build box",
            );
            const stop = running.getByRole("button", { name: `Stop ${demo}` });
            await expectHitCorners(stop);
            if (width === 412 && colorScheme === "dark") {
              await stop.click();
              const dialog = page.locator("dialog.confirm-dialog");
              await browserExpect(dialog).toContainText(
                "files on it that were not saved elsewhere are lost",
              );
              await screenshot(page, `environments/stop-confirm-${width}`);
              const stopped = page.waitForResponse(
                async (response) =>
                  response.url().endsWith("/api/v1/environments") &&
                  response.request().method() === "GET" &&
                  (
                    (await response.json()) as {
                      launched: { label: string; state: string }[];
                    }
                  ).launched.some(
                    (box) => box.label === demo && box.state === "placed",
                  ),
              );
              await dialog.getByRole("button", { name: "Stop" }).click();
              await stopped;
              await browserExpect(running).toContainText(
                "Starts when its agent next runs a command",
              );
              await browserExpect(stop).toBeHidden();
              await closeDetails(page);
              await browserExpect(
                running.locator(":scope > .settings-row"),
              ).toContainText("Not started");
            }
            await closeDetails(page);
          } finally {
            await context.close();
          }
        }
    } finally {
      await postFixture(base, "stop-launched");
    }
  },
];
