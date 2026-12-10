import { expect } from "bun:test";
import { expect as browserExpect } from "playwright/test";
import { openPage, screenshot, type BrowserTest } from "./harness";
import { gotoRoot, openSettingsPanel, startNewAgent } from "./app_page";
import { expectHitCorners } from "./page_checks";

export const tests: BrowserTest[] = [
  // Feature: #3906 a permission set made in Settings is picked under New agent and named in the header.
  async function test_permission_set_settings_pill_and_chip(browser, base) {
    for (const [width, name] of [
      [1280, "reviewer"],
      [412, "phone-set"],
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
        await openSettingsPanel(page);
        await page.locator('#settings-nav button[data-cat="agents"]').click();
        await page.getByRole("button", { name: /^Permissions/ }).click();
        const add = page.getByRole("button", { name: "Add set" });
        await expectHitCorners(add, phone ? 44 : 36);
        await add.click();
        await page.getByLabel("Name", { exact: true }).fill(name);
        await page
          .getByRole("group", { name: "Tools" })
          .getByLabel("Only these")
          .check();
        await page.getByLabel("Read and edit files").check();
        await page.getByLabel("Its whole tree").check();
        const settings = page.getByRole("group", {
          name: "Settings it may change",
        });
        await settings.getByLabel("Only these").check();
        await settings.getByLabel("View settings").check();
        await expectHitCorners(
          settings.locator("label", { hasText: "Sidebar script" }),
          phone ? 44 : 36,
        );
        await settings.scrollIntoViewIfNeeded();
        await screenshot(page, `permissions/editor-${width}`);
        await page.getByRole("button", { name: "Save" }).click();
        const row = page
          .locator(".permissions-list .mcp-server")
          .filter({ hasText: name });
        await browserExpect(row).toContainText(
          "Tools: files · Messages: its whole tree · Subagents · Settings: view settings",
        );
        await browserExpect(
          page
            .locator(".permissions-list .mcp-server")
            .filter({ hasText: "read-only" }),
        ).toContainText("Built in");
        await screenshot(page, `permissions/settings-${width}`);
        if (phone) await page.keyboard.press("Escape");
        await page.getByRole("button", { name: "Close settings" }).click();
        await page.locator("#settings-overlay.on").waitFor({ state: "hidden" });

        await startNewAgent(page);
        const pill = page.locator("#draft-permissions");
        const select = pill.getByLabel("Permissions");
        await browserExpect(select).toHaveValue("permissive");
        await expectHitCorners(pill, phone ? 44 : 36);
        await select.selectOption(name);
        await screenshot(page, `permissions/draft-pill-${width}`);
        const created = page.waitForResponse(
          (response) =>
            response.url() === `${base}api/conversations` &&
            response.request().method() === "POST",
        );
        await page.locator("#input").fill("check the permission set");
        await page.locator("#send").click();
        const response = await created;
        expect(response.ok()).toBeTrue();
        expect(response.request().postDataJSON().permissions).toBe(name);
        const chip = page.locator("#chip-permissions");
        await browserExpect(chip).toHaveText(name);
        await browserExpect(chip).toHaveAttribute(
          "aria-label",
          `Permissions: ${name}`,
        );
        expect(
          await chip.evaluate((element) => {
            const box = element.getBoundingClientRect();
            return element.contains(
              element.ownerDocument.elementFromPoint(
                box.left + box.width / 2,
                box.top + box.height / 2,
              ),
            );
          }),
        ).toBeTrue();
        await browserExpect(
          page.locator("#agent-list #chip-permissions, #agent-list .chip", {
            hasText: name,
          }),
        ).toHaveCount(0);
        await screenshot(page, `permissions/header-chip-${width}`);
      } finally {
        await context.close();
      }
    }
  },
];
