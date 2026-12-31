import { expect } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect as browserExpect } from "playwright/test";
import type { PermissionSets } from "../../src/shared/api";
import { startEnvironment } from "../backend/fixtures/environment";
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
            page.locator(
              `.agent[data-id="${rootAgentId()}"] .environment-chip`,
            ),
          ).toHaveCount(0);
          await openSettingsPanel(page);
          await page.locator('#settings-nav button[data-cat="agents"]').click();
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

          if (!phone) {
            const { cid } = await postFixture(base, "environment-picture", {
              label,
            });
            await page.goto(`${base}#agent=${cid}`);
            const plots = page.locator('#messages img[alt="plot"]');
            await browserExpect(plots.first()).toHaveJSProperty(
              "naturalWidth",
              20,
            );
            await postFixture(base, "environment-picture", { move: true });
            await browserExpect(header).toBeHidden();
            await postFixture(base, "environment-picture");
            const second = await plots
              .nth(1)
              .evaluate(async (img: HTMLImageElement) => {
                await img.decode();
                return img.naturalWidth;
              });
            await page
              .locator("#messages a[data-file-environment]")
              .filter({ hasText: "picture.svg" })
              .click();
            const viewer = page.locator(".image-view");
            const picture = viewer.locator("img.files-image");
            await browserExpect(picture).toHaveJSProperty("naturalWidth", 20);
            const requested = page.waitForRequest((req) => {
              const url = new URL(req.url());
              return (
                url.pathname.endsWith("/path-image") &&
                url.searchParams.has("download")
              );
            });
            const downloading = page.waitForEvent("download");
            await viewer.getByRole("button", { name: "Download" }).click();
            const download = await downloading;
            expect(await Bun.file((await download.path())!).text()).toContain(
              'width="20"',
            );
            await page.reload();
            await browserExpect(picture).toHaveJSProperty("naturalWidth", 20);
            expect({
              second,
              download: new URL((await requested).url()).searchParams.get(
                "machine",
              ),
              restored: new URL(
                (await picture.getAttribute("src"))!,
                base,
              ).searchParams.get("machine"),
            }).toEqual({ second: 40, download: label, restored: label });
            await gotoRoot(page, base);
            await startNewAgent(page);
            await picker.click();
            await option.click();
          }
          const set = "paired-" + width;
          const environments = ["local", label, "unavailable", "new:demo"];
          const saveUrl = base + "api/settings/permissions/set";
          expect(
            (
              await page.request.post(saveUrl, {
                data: { name: set, set: { environments } },
              })
            ).ok(),
          ).toBeTrue();
          const switchPlugin = async (on: boolean) => {
            await openSettingsPanel(page);
            await page
              .locator('#settings-nav button[data-cat="plugins"]')
              .click();
            const toggle = page.getByRole("switch", {
              name: "Environments",
              exact: true,
            });
            await toggle.click();
            await browserExpect(toggle).toBeEnabled();
            await browserExpect(toggle).toBeChecked({ checked: on });
            if (phone) await page.keyboard.press("Escape");
            await page.getByRole("button", { name: "Close settings" }).click();
          };
          await switchPlugin(false);
          await openSettingsPanel(page);
          await page.locator('#settings-nav button[data-cat="agents"]').click();
          const permissions = page.getByRole("button", {
            name: /^Permissions/,
          });
          await browserExpect(permissions).toBeVisible();
          await browserExpect(
            page.locator(".environments-settings"),
          ).toHaveCount(0);
          await screenshot(page, `environments/off-${width}`);
          await permissions.click();
          await page.getByRole("button", { name: "Edit " + set }).click();
          await browserExpect(
            page.getByLabel(label, { exact: true }),
          ).toBeChecked();
          await page.getByLabel("Its whole tree").check();
          const saved = page.waitForResponse(saveUrl);
          await page.getByRole("button", { name: "Save" }).click();
          const result = await saved;
          expect(result.ok()).toBeTrue();
          const { sets }: PermissionSets = await result.json();
          expect(sets.find((entry) => entry.name === set)?.set).toEqual({
            environments,
            messages: "tree",
          });
          await closeDetails(page);
          if (phone) await page.keyboard.press("Escape");
          await page.getByRole("button", { name: "Close settings" }).click();
          if (!phone) {
            await browserExpect(picker).toHaveCount(0);
            const refused = page.waitForResponse(
              (response) =>
                response.url() === base + "api/conversations" &&
                response.request().method() === "POST",
            );
            await page.locator("#input").fill("do not run here");
            await page.locator("#send").click();
            expect((await refused).status()).toBe(422);
            expect((await refused).request().postDataJSON().environment).toBe(
              label,
            );
          }
          await page.goto(base + "#agent=" + id);
          await browserExpect(header).toHaveText(chip);
          await browserExpect(
            page.locator(`.agent[data-id="${id}"] .environment-chip`),
          ).toHaveText(chip);
          await screenshot(page, `environments/off-chip-${width}`);
          await switchPlugin(true);

          await openSettingsPanel(page);
          await page.locator('#settings-nav button[data-cat="agents"]').click();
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
          await browserExpect(header).toHaveText(chip);
          await browserExpect(
            page.locator(`.agent[data-id="${id}"] .environment-chip`),
          ).toHaveText(chip);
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
              .locator('#settings-nav button[data-cat="agents"]')
              .click();
            const settings = page.locator(".environments-settings");
            await browserExpect(settings).toContainText(
              "Launchers: broken, demo",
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
