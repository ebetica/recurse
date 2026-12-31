import { expect } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Locator } from "playwright";
import { expect as browserExpect } from "playwright/test";
import { runBrowserTests, type BrowserTest } from "./harness";
import { gotoRoot, openSettingsPanel } from "./app_page";
import { answerDialog, expectHitCorners } from "./page_checks";

async function centreHits(target: Locator): Promise<boolean> {
  return target.evaluate((element) => {
    const box = element.getBoundingClientRect();
    return element.contains(
      element.ownerDocument.elementFromPoint(
        box.left + box.width / 2,
        box.top + box.height / 2,
      ),
    );
  });
}

export const tests: BrowserTest[] = [
  // Regression: #3538 a phone-width resize keeps focus in the open detail; #3537 typed history days survive the settings load. (also Feature #3480 desktop Settings rows open sub-pages with a back link.)
  async function test_desktop_settings_rows_open_sub_pages(browser, base) {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
    });
    const page = await context.newPage();
    try {
      await gotoRoot(page, base);
      await page.locator(".agent").first().waitFor();
      await openSettingsPanel(page);
      await page.locator('#settings-nav button[data-cat="agents"]').click();
      const row = page.getByRole("button", {
        name: /^History/,
      });
      const permissions = page.getByRole("button", { name: /^Permissions/ });
      const days = page.getByRole("spinbutton", {
        name: "Keep deleted agents' history (days)",
      });
      const title = page.getByRole("heading", {
        name: "Agents",
        exact: true,
      });
      const back = page.getByRole("button", {
        name: "Back to Agents",
        exact: true,
      });
      await browserExpect(row).toHaveAccessibleName("History 90 days");
      await browserExpect(row).toBeVisible();
      await browserExpect(days).toBeHidden();
      await expectHitCorners(row);
      await row.click();
      await browserExpect(back).toBeFocused();
      await browserExpect(back).toHaveText("Agents");
      await expectHitCorners(back);
      await browserExpect(
        page.getByRole("heading", {
          name: "History",
          level: 2,
        }),
      ).toBeVisible();
      await browserExpect(days).toBeVisible();
      const category = page.locator('.settings-cat[data-cat="agents"]');
      const permissionsRow = category
        .locator(".settings-row")
        .filter({ hasText: /^Permissions/ });
      await browserExpect(permissionsRow).toBeAttached();
      await browserExpect(permissionsRow).toBeHidden();
      await browserExpect(category.locator(":scope > header h2")).toBeHidden();
      await browserExpect(permissions).toHaveCount(0);
      await browserExpect(title).toHaveCount(0);
      await permissionsRow.evaluate((element) => (element as any).focus());
      await browserExpect(back).toBeFocused();
      const subPage = page.locator("dialog.settings-subpage[open]");
      expect(
        await category.evaluate((pane) => {
          const box = pane.getBoundingClientRect();
          const bottom = Math.min(box.bottom, (globalThis as any).innerHeight);
          const sheet = pane.querySelector("dialog.settings-subpage[open]")!;
          return [0.1, 0.5, 0.9].every((x) =>
            [0.1, 0.5, 0.9].every((y) =>
              sheet.contains(
                pane.ownerDocument.elementFromPoint(
                  box.left + box.width * x,
                  box.top + (bottom - box.top) * y,
                ),
              ),
            ),
          );
        }),
      ).toBe(true);
      await browserExpect(subPage).toHaveCount(1);
      const accessNav = page.locator('#settings-nav button[data-cat="access"]');
      await browserExpect(accessNav).toBeVisible();
      await expectHitCorners(accessNav);
      const version = page.locator("#settings-release .settings-version");
      await browserExpect(version).toHaveText(/\S/);
      await browserExpect(version).toBeVisible();
      expect(await centreHits(version)).toBe(true);
      const close = page.locator("#settings-close");
      const save = page
        .getByRole("region", { name: "History", exact: true })
        .getByRole("button", { name: "Save", exact: true });
      await save.focus();
      await page.keyboard.press("Tab");
      await browserExpect(close).toBeFocused();
      await page.keyboard.press("Shift+Tab");
      await browserExpect(save).toBeFocused();
      await page.keyboard.press("Escape");
      await browserExpect(row).toBeFocused();
      await browserExpect(days).toBeHidden();
      await browserExpect(title).toBeVisible();
      await browserExpect(permissions).toHaveAccessibleName(
        "Permissions New agents: permissive",
      );
      await row.click();
      await days.fill("30");
      await save.click();
      await browserExpect(
        page.getByText("Saved. Applies during the next cleanup.", {
          exact: true,
        }),
      ).toBeVisible();
      await back.click();
      await browserExpect(row).toBeFocused();
      await browserExpect(row).toHaveAccessibleName("History 30 days");
      await page.locator('#settings-nav button[data-cat="access"]').click();
      await browserExpect(
        page.getByRole("button", { name: "Change password", exact: true }),
      ).toBeVisible();
      await page.locator('#settings-nav button[data-cat="agents"]').click();
      await row.click();
      const left = await subPage.elementHandle();
      await accessNav.click();
      expect(await left!.evaluate((dialog) => (dialog as any).open)).toBe(
        false,
      );
      await browserExpect(page.locator("dialog[open]")).toHaveCount(0);
      await browserExpect(
        page.getByRole("heading", { name: "Access", exact: true, level: 2 }),
      ).toBeVisible();
      await browserExpect(
        page.getByRole("button", { name: "Change password", exact: true }),
      ).toBeVisible();
      await browserExpect(accessNav).toBeFocused();
      await page.locator('#settings-nav button[data-cat="agents"]').click();
      await browserExpect(row).toHaveAccessibleName("History 30 days");
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      await page.route(
        "**/api/settings/deleted-agent-history",
        async (route) => {
          if (route.request().method() === "GET") await held;
          await route.fallback();
        },
      );
      await page.reload();
      await openSettingsPanel(page);
      await row.click();
      await browserExpect(days).toBeDisabled();
      release();
      await browserExpect(days).toHaveValue("30");
      await days.fill("45");
      const done = page.getByRole("button", {
        name: "Close History",
        exact: true,
      });
      const sheet = page.locator("dialog.settings-sheet[open]");
      for (const [width, phone] of [
        [700, true],
        [701, false],
      ] as const) {
        await page.setViewportSize({ width, height: 800 });
        await browserExpect(phone ? done : back).toBeVisible();
        await browserExpect(phone ? back : done).toBeHidden();
        await browserExpect(sheet).toHaveCount(1);
        expect(await sheet.evaluate((dialog) => dialog.matches(":modal"))).toBe(
          phone,
        );
        await browserExpect(days).toBeVisible();
        await browserExpect(days).toHaveValue("45");
        await browserExpect(days).toBeFocused();
      }
    } finally {
      await context.close();
    }
  },
  // Feature: #4571 A plugin's editor appears and disappears with its switch.
  async function test_plugin_editor_follows_its_switch(browser, base, data) {
    const folder = join(data, "data", "plugins", "calendar");
    mkdirSync(folder, { recursive: true });
    writeFileSync(
      join(folder, "plugin.json"),
      JSON.stringify({ name: "calendar", title: "Calendar" }),
    );
    const install = (updated = false) =>
      writeFileSync(
        join(folder, "web.ts"),
        `export default ({wrap}) => wrap("settings.sections", next => remote => [
      ...next(remote), {title: "Calendar options", cat: "plugin:calendar", build(body, detail) {
        body.innerHTML = '<label>Calendar name<input></label>'; detail("Calendars", () => "None");
      }},
      ${updated ? '{title: "Alerts", cat: "unknown", build(body) { body.textContent = "Reminders"; }}' : ""}
    ]);`,
      );
    install();
    const page = await browser.newPage();
    const release = Promise.withResolvers<void>();
    const change = (action: string, name = "calendar") =>
      page.request.post(base + "api/settings/plugins", {
        data: { name, action },
      });
    try {
      await gotoRoot(page, base);
      await openSettingsPanel(page);
      await page.locator('#settings-nav button[data-cat="plugins"]').click();
      const toggle = page.getByRole("switch", { name: "Calendar" });
      const editor = page.getByRole("button", { name: "Calendars None" });
      await browserExpect(toggle).not.toBeChecked();
      await browserExpect(editor).toHaveCount(0);
      await toggle.click();
      const item = page
        .getByRole("group", { name: "Your plugins" })
        .locator(":scope > div")
        .filter({ has: page.locator("#plugin-calendar-switch") });
      await browserExpect(
        item.getByRole("button", { name: "Calendars None" }),
      ).toBeVisible();
      await editor.press("Enter");
      const name = page.getByLabel("Calendar name");
      await name.fill("Family");
      install(true);
      const updated = page.waitForResponse(
        /\/static\/plugins\/calendar\/.*web.js/,
      );
      expect((await change("update")).ok()).toBe(true);
      await updated;
      await browserExpect(name).toHaveValue("Family");
      await browserExpect(name).toBeFocused();
      await page.keyboard.press("Escape");
      await browserExpect(editor).toBeFocused();
      await browserExpect(
        page.getByRole("button", { name: "Alerts", exact: true }),
      ).toBeVisible();
      await toggle.click();
      await browserExpect(editor).toHaveCount(0);
      expect((await change("on")).ok()).toBe(true);
      await browserExpect(toggle).toBeChecked();
      await browserExpect(editor).toBeVisible();
      expect((await change("off")).ok()).toBe(true);
      await browserExpect(toggle).not.toBeChecked();
      await browserExpect(editor).toHaveCount(0);
      const from = join(data, "custom-hooks");
      mkdirSync(from);
      writeFileSync(
        join(from, "plugin.json"),
        JSON.stringify({ name: "custom-hooks", title: "Custom hooks" }),
      );
      writeFileSync(
        join(from, "web.ts"),
        'export default () => { document.title = "Custom hooks"; };',
      );
      await page.route("**/api/settings/plugins", async (route) => {
        if (route.request().method() === "POST") await release.promise;
        await route.continue();
      });
      await item.getByRole("button", { name: "Update" }).click();
      await page.getByRole("button", { name: /^Hook files/ }).click();
      await page.getByRole("button", { name: "Add hook" }).click();
      const file = page.getByRole("textbox", { name: "File name" });
      await file.fill("work.ts");
      const copy = await page.request.post(
        base + "api/settings/plugins/install",
        { data: { from } },
      );
      expect(copy.ok()).toBe(true);
      await browserExpect(page).toHaveTitle("Custom hooks");
      release.resolve();
      await browserExpect(
        page.locator("#plugin-calendar-Update"),
      ).toBeEnabled();
      await browserExpect(file).toHaveValue("work.ts");
      await browserExpect(file).toBeFocused();
      await page.keyboard.press("Escape");
      const own = page.getByRole("group", { name: "Your plugins" });
      await browserExpect(
        own.getByRole("switch", { name: "Custom hooks" }),
      ).toBeChecked();
      await browserExpect(
        own.getByRole("switch", { name: "Calendar" }),
      ).toBeVisible();
      await browserExpect(own.getByRole("switch")).toHaveCount(2);
      await own
        .locator(":scope > div")
        .filter({ hasText: "Custom hooks" })
        .getByRole("button", { name: "Remove…" })
        .click();
      await answerDialog(page, "Remove");
      await browserExpect(own.getByRole("switch")).toHaveCount(1);
      await item.getByRole("button", { name: "Remove…" }).click();
      await answerDialog(page, "Remove");
      await browserExpect(toggle).toHaveCount(0);
    } finally {
      release.resolve();
      for (const name of ["custom-hooks", "calendar"])
        await change("remove", name);
      await page.close();
    }
  },
  async function test_hooks_and_plugins_settings_keep_changes(
    browser,
    base,
    data,
  ) {
    const context = await browser.newContext({
      viewport: { width: 412, height: 860 },
      hasTouch: true,
      isMobile: true,
    });
    const page = await context.newPage();
    try {
      await gotoRoot(page, base);
      await page.locator(".agent").first().waitFor();
      await openSettingsPanel(page);
      await page.locator('#settings-nav button[data-cat="plugins"]').click();
      await page.getByRole("button", { name: /^Hook files/ }).click();
      const section = page.getByRole("region", {
        name: "Hook files",
        exact: true,
      });
      await browserExpect(section.getByRole("switch")).toHaveCount(0);
      await browserExpect(section.getByText("No hooks yet.")).toBeVisible();
      await section.getByRole("button", { name: "Add hook" }).click();
      await section
        .getByRole("textbox", { name: "File name" })
        .fill("no-force-push.ts");
      await section
        .getByRole("textbox", { name: "Code" })
        .fill(
          'export default function (pi) {\n  pi.on("tool_call", () => {});\n  pi.on("session_start", () => {});\n}\n',
        );
      await section.getByRole("button", { name: "Save", exact: true }).click();
      const row = section
        .locator(".mcp-server")
        .filter({ hasText: "no-force-push.ts" });
      await browserExpect(row).toContainText("Events show after its first run");
      await browserExpect(
        section.getByRole("textbox", { name: "Code" }),
      ).toBeHidden();
      const show = row.getByRole("button", { name: "Show code" });
      await expectHitCorners(show);
      await show.click();
      await browserExpect(row.locator("pre")).toContainText("session_start");
      await page.getByRole("button", { name: "Close Hook files" }).click();
      const enabled = page.getByRole("switch", { name: "Hooks", exact: true });
      await browserExpect(enabled).toBeChecked();
      const files = page.getByRole("button", { name: /^Hook files/ });
      await browserExpect(files).toHaveAccessibleName("Hook files 1");
      await enabled.click();
      await browserExpect(files).toHaveCount(0);
      await browserExpect(enabled).not.toBeChecked();
      await browserExpect(enabled).toBeEnabled();
      await page.reload();
      await openSettingsPanel(page);
      await page.locator('#settings-nav button[data-cat="plugins"]').click();
      await browserExpect(
        page.getByRole("button", { name: /^Hook files/ }),
      ).toHaveCount(0);
      await browserExpect(enabled).not.toBeChecked();
      await enabled.click();
      await browserExpect(files).toHaveAccessibleName("Hook files 1");
      await browserExpect(enabled).toBeChecked();
      await browserExpect(enabled).toBeEnabled();
      await page.reload();
      await openSettingsPanel(page);
      await page.locator('#settings-nav button[data-cat="plugins"]').click();
      await page.getByRole("button", { name: /^Hook files/ }).click();
      await browserExpect(row).toContainText("Events show after its first run");
      await row
        .getByRole("button", { name: "Delete no-force-push.ts" })
        .click();
      await answerDialog(page, "Delete");
      await browserExpect(row).toHaveCount(0);
      await browserExpect(section.getByText("No hooks yet.")).toBeVisible();
      await page.getByRole("button", { name: "Close Hook files" }).click();
      const plugins = page.getByRole("region", {
        name: "Plugins",
        exact: true,
      });
      const publish = plugins.getByRole("switch", { name: "Publish files" });
      await browserExpect(page.getByText("Included with Recurse")).toBeHidden();
      for (const name of ["Questions", "MCP servers", "Hooks"])
        await browserExpect(
          plugins.getByRole("switch", { name, exact: true }),
        ).toBeChecked();
      await browserExpect(
        plugins.getByRole("group", { name: "Your plugins" }),
      ).toHaveCount(0);
      const artifacts = plugins.getByRole("switch", { name: "Artifacts" });
      await browserExpect(artifacts).toBeChecked();
      await artifacts.click();
      await browserExpect(artifacts).not.toBeChecked();
      await browserExpect(artifacts).toBeEnabled();
      await browserExpect(publish).toBeChecked();
      const label = plugins.locator("label", { hasText: "Publish files" });
      await expectHitCorners(label);
      await label.click();
      await browserExpect(publish).not.toBeChecked();
      await browserExpect(publish).toBeEnabled();
      await page.reload();
      await openSettingsPanel(page);
      await page.locator('#settings-nav button[data-cat="plugins"]').click();
      await browserExpect(publish).not.toBeChecked();
      await browserExpect(
        plugins.getByRole("switch", { name: "Memory" }),
      ).toBeChecked();
      const folder = join(data, "data", "plugins", "team-notes");
      const server = join(folder, "server.ts");
      mkdirSync(folder, { recursive: true });
      writeFileSync(
        join(folder, "plugin.json"),
        JSON.stringify({
          name: "team-notes",
          title: "Team notes",
          description: "Keeps the team's notes beside each agent.",
        }),
      );
      writeFileSync(server, "export default () => {};");
      await page.reload();
      await openSettingsPanel(page);
      await page.locator('#settings-nav button[data-cat="plugins"]').click();
      const own = plugins.getByRole("group", { name: "Your plugins" });
      const notes = own.getByRole("switch", { name: "Team notes" });
      const update = own.getByRole("button", { name: "Update" });
      await browserExpect(notes).not.toBeChecked();
      await expectHitCorners(notes);
      await notes.click();
      await browserExpect(notes).toBeChecked();
      await browserExpect(notes).toBeFocused();
      writeFileSync(server, "export default () => {");
      await expectHitCorners(update);
      await update.press("Enter");
      await browserExpect(own).toContainText("server.ts:1:");
      await browserExpect(plugins.getByRole("alert")).toBeVisible();
      await browserExpect(notes).toBeChecked();
      await browserExpect(update).toBeFocused();
      writeFileSync(server, "export default () => {};");
      await update.press("Enter");
      await browserExpect(plugins.getByRole("alert")).toBeHidden();
      const clock = join(data, "clock-elsewhere");
      const add = plugins.getByRole("button", { name: "Add a plugin" });
      await add.click();
      const address = page.getByRole("textbox", {
        name: "Install from a Git address or folder",
      });
      const install = page.getByRole("button", { name: "Install…" });
      await address.fill(clock);
      await expectHitCorners(install);
      await install.click();
      const dialog = page.getByRole("dialog", {
        name: `Install the plugin from ${clock}?`,
      });
      await browserExpect(dialog).toHaveAccessibleDescription(/sign-ins/);
      await answerDialog(page, "Cancel");
      await install.click();
      await answerDialog(page, "Install");
      await browserExpect(page.getByRole("alert")).toContainText(
        `There is no plugin at ${clock}.`,
      );
      await browserExpect(address).toHaveValue(clock);
      const broken = join(data, "broken-watch");
      mkdirSync(broken);
      writeFileSync(
        join(broken, "plugin.json"),
        JSON.stringify({ name: "broken-watch" }),
      );
      writeFileSync(join(broken, "server.ts"), "export default () => {");
      await address.fill(broken);
      await install.click();
      await answerDialog(page, "Install");
      await browserExpect(
        page.getByRole("dialog", { name: "Add a plugin" }).getByRole("alert"),
      ).toContainText("server.ts:1:");
      await address.fill(clock);
      mkdirSync(clock);
      writeFileSync(
        join(clock, "plugin.json"),
        JSON.stringify({ name: "clock", title: "Clock" }),
      );
      writeFileSync(join(clock, "web.ts"), "export default () => {};");
      await address.press("Enter");
      await answerDialog(page, "Install");
      const switched = own.getByRole("switch", { name: "Clock" });
      await browserExpect(switched).toBeChecked();
      await browserExpect(switched).toBeFocused();
      await browserExpect(address).toBeHidden();
      const item = own
        .locator(":scope > div")
        .filter({ has: page.getByRole("switch", { name: "Clock" }) });
      const again = item.getByRole("button", { name: "Update" });
      await again.press("Enter");
      await browserExpect(again).toBeFocused();
      const remove = item.getByRole("button", { name: "Remove…" });
      await expectHitCorners(remove);
      await remove.click();
      await browserExpect(
        page.getByRole("checkbox", { name: "Also delete what it saved" }),
      ).not.toBeChecked();
      await answerDialog(page, "Remove");
      await browserExpect(switched).toHaveCount(0);
      await browserExpect(add).toBeFocused();
      await page.goto(`${base}plugins/off`);
      await page.getByRole("button", { name: "Turn all off" }).click();
      await page.getByRole("button", { name: "Open Recurse" }).click();
      await openSettingsPanel(page);
      await page.locator('#settings-nav button[data-cat="plugins"]').click();
      await browserExpect(notes).not.toBeChecked();
    } finally {
      await context.close();
    }
  },
];

if (import.meta.main) await runBrowserTests([["settings-subpages", tests]]);
