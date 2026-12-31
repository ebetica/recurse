import { expect } from "bun:test";
import { expect as browserExpect } from "playwright/test";
import {
  openPage,
  screenshot,
  startServer,
  stopServer,
  type BrowserTest,
} from "./harness";
import { gotoRoot, openSettingsPanel, startNewAgent } from "./app_page";
import { checkedTap, expectHitCorners } from "./page_checks";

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
      let on = true;
      await page.route("**/api/settings/plugins", async (route) => {
        const response = await route.fetch();
        const json = await response.json();
        json.plugins.find((p: { name: string }) => p.name === "sandbox").on =
          on;
        await route.fulfill({ response, json });
      });
      try {
        await gotoRoot(page, base);
        await page.locator(".agent").first().waitFor();
        await openSettingsPanel(page);
        await page.locator('#settings-nav button[data-cat="agents"]').click();
        await page.getByRole("button", { name: /^Permissions/ }).click();
        const add = page.getByRole("button", { name: "Add set" });
        await expectHitCorners(add);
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
        );
        await settings.scrollIntoViewIfNeeded();
        await screenshot(page, `permissions/editor-${width}`);
        const sandbox = page.getByRole("group", { name: "Sandbox" });
        await browserExpect(
          sandbox.getByRole("img", { name: "From the Sandbox plugin" }),
        ).toBeVisible();
        await sandbox.getByLabel("Only these").check();
        await sandbox
          .getByLabel("Allowed websites")
          .fill("GitHub.com, *.npmjs.org");
        await sandbox.getByLabel("Memory limit").fill("4g");
        await sandbox.getByLabel("Core limit").fill("2");
        await sandbox.scrollIntoViewIfNeeded();
        await screenshot(page, `permissions/sandbox-limits-${width}`);
        await page.getByRole("button", { name: "Save" }).click();
        const row = page
          .locator(".permissions-list .mcp-server")
          .filter({ hasText: name });
        const limits =
          " · Subagents · Settings: view settings · Each command: up to 4G of memory, 2 cores · Websites: github.com, *.npmjs.org";
        await browserExpect(row).toContainText(
          `Tools: files · Messages: its whole tree${limits}`,
        );
        on = false;
        const known = page.waitForResponse("**/api/settings/plugins");
        await page.getByRole("button", { name: `Edit ${name}` }).click();
        await known;
        await browserExpect(sandbox).toHaveCount(0);
        await page.getByLabel("Any agent").check();
        await page
          .getByRole("button", { name: "Save" })
          .scrollIntoViewIfNeeded();
        await screenshot(page, `permissions/sandbox-off-${width}`);
        await page.getByRole("button", { name: "Save" }).click();
        await browserExpect(row).toContainText(
          `Tools: files · Messages: any agent${limits}`,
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
        await browserExpect(pill).toHaveAccessibleName(
          "Permissions: permissive",
        );
        await expectHitCorners(pill);
        const option = page.getByRole("menuitemradio", { name });
        if (phone) {
          await checkedTap(pill);
          await expectHitCorners(option);
          await checkedTap(option);
        } else {
          await pill.press("Enter");
          await browserExpect(
            page.getByRole("menuitemradio", {
              name: "permissive",
              checked: true,
            }),
          ).toBeFocused();
          await page.keyboard.press("ArrowUp");
          await browserExpect(option).toBeFocused();
          await page.keyboard.press("Enter");
          await browserExpect(pill).toBeFocused();
        }
        await browserExpect(pill).toHaveAccessibleName(`Permissions: ${name}`);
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
  // Feature: #4417 Settings says when the sandbox can't work here, and the header lists an agent's extra folders to take back. (also Regression: #4460 Escape left the Permissions panel open on desktop.)
  async function test_sandbox_switch_and_taking_folders_back(browser) {
    const server = await startServer({ auth: true });
    const [name, value] = server.cookie.split(/=(.*)/s) as [string, string];
    try {
      const seeded = await fetch(
        `${server.base}__browser-test/seed-permission-folders`,
        {
          method: "POST",
          headers: {
            cookie: server.cookie,
            "content-type": "application/json",
            origin: server.base.slice(0, -1),
          },
          body: "{}",
        },
      );
      const { agent } = (await seeded.json()) as { agent: string };
      for (const [width, folder, set] of [
        [1280, "/srv/reports", "permissive"],
        [412, "/srv/projects/billing/exports", "custom"],
      ] as const) {
        const phone = width === 412;
        const { context, page } = await openPage(browser, {
          viewport: { width, height: 844 },
          isMobile: phone,
          hasTouch: phone,
        });
        try {
          await context.addCookies([{ name, value, url: server.base }]);
          await page.goto(`${server.base}#agent=${agent}`);
          const chip = page.locator("#chip-permissions");
          await browserExpect(chip).toHaveAccessibleName(`Permissions: ${set}`);
          await expectHitCorners(chip);
          await chip.click();
          const panel = page.locator("#permissions-panel");
          await browserExpect(panel).toContainText(folder);
          await screenshot(page, `permissions/folders-${width}`);
          const remove = panel.getByRole("button", {
            name: `Remove: Write in ${folder}`,
          });
          await expectHitCorners(remove);
          if (!phone) {
            await page.keyboard.press("o");
            const finder = page.locator("#pane-finder-query");
            await browserExpect(finder).toBeFocused();
            await page.keyboard.press("Escape");
            await browserExpect(finder).toBeHidden();
            await browserExpect(panel).toBeVisible();
            await page.keyboard.press("i");
            await browserExpect(page.locator("#input")).toBeFocused();
            await page.keyboard.press("Escape");
            await browserExpect(page.locator("#input")).not.toBeFocused();
            await browserExpect(panel).toBeVisible();
            await page.keyboard.press("Escape");
            await browserExpect(panel).toBeHidden();
            await browserExpect(chip).toBeFocused();
            await page.keyboard.press("Enter");
            await remove.focus();
            await page.keyboard.press("Escape");
            await browserExpect(panel).toBeHidden();
            await browserExpect(chip).toBeFocused();
            await chip.click();
          }
          await remove.click();
          await browserExpect(remove).toHaveCount(0);
          await page.reload();
          await browserExpect(page.locator("#conv-title")).toHaveText(
            "Write the report",
          );
          await browserExpect(chip).toHaveText("custom");
          const node = await fetch(`${server.base}api/tree`, {
            headers: { cookie: server.cookie },
          });
          expect((await node.text()).includes(folder)).toBe(false);

          await openSettingsPanel(page);
          await page
            .locator('#settings-nav button[data-cat="plugins"]')
            .click();
          const limits = page.getByRole("switch", { name: "Sandbox" });
          await browserExpect(limits).toBeEnabled();
          await browserExpect(limits).not.toBeChecked();
          await screenshot(page, `permissions/sandbox-${width}`);
          await expectHitCorners(
            page.locator("label.item.check").filter({ has: limits }),
          );
          await limits.click();
          const refused = page
            .locator(".plugins-settings .item")
            .filter({ has: limits })
            .getByRole("alert");
          await browserExpect(refused).toHaveText(
            "Couldn't load: Not available on this machine: no Landlock here",
          );
          await browserExpect(refused).toBeInViewport();
          await browserExpect(limits).not.toBeChecked();
          await screenshot(page, `permissions/sandbox-refused-${width}`);
        } finally {
          await context.close();
        }
      }
    } finally {
      await stopServer(server);
    }
  },
];
