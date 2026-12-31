import { expect } from "bun:test";
import { join } from "node:path";
import { expect as browserExpect } from "playwright/test";
import {
  addServerCookie,
  startServer,
  stopServer,
  captureErrors,
  screenshot,
  runBrowserTests,
  type BrowserTest,
} from "./harness";
import { gotoRoot, openSettingsPanel } from "./app_page";
import { startOAuthMcpServer } from "../backend/fixtures/mcp_oauth_server";

export const tests: BrowserTest[] = [
  // Feature: #4344 owners can sign in to MCP from chat without exposing the request to guests.
  async function test_mcp_chat_sign_in(browser) {
    const server = await startServer({ auth: true });
    const { base } = server;
    try {
      for (const width of [1280, 412]) {
        const oauth = startOAuthMcpServer();
        const page = await browser.newPage({
          viewport: { width, height: 915 },
          hasTouch: width === 412,
        });
        const errors = captureErrors(page);
        try {
          await addServerCookie(page.context(), server);
          const configured = await page.request.put(
            `${base}api/settings/mcp-servers`,
            {
              data: {
                text: JSON.stringify({
                  mcpServers: { tracker: { url: oauth.url } },
                }),
              },
            },
          );
          expect(configured.ok()).toBeTrue();
          const requestAccess = async () => {
            const { agent } = await (
              await page.request.post(`${base}__browser-test/seed-mcp-sign-in`)
            ).json();
            await page.goto("about:blank");
            await page.goto(`${base}#agent=${agent}`);
            await page
              .locator("#input:enabled")
              .fill("Check my tracker account.");
            await page.locator("#send").click();
            await page.getByText("Please sign in.", { exact: true }).waitFor();
            return agent;
          };
          const refused = await requestAccess();
          const card = page.locator("#question-dock .question-card");
          await card.getByRole("button", { name: "Not now" }).click();
          await page.getByText("Went on without it.").waitFor();
          await browserExpect(card).toHaveCount(0);
          const other = await requestAccess();
          const agent = await requestAccess();
          await browserExpect(card).toContainText(
            "Sign in to the MCP server tracker?",
          );
          const view = `${base}api/conversations/${agent}/view`;
          const details = `${base}api/conversations/${agent}`;
          for (const url of [view, details])
            expect(await (await page.request.get(url)).text()).toContain(
              "signInTo",
            );
          const link = await page.request.post(
            `${base}api/settings/share-links`,
            { data: { label: "Review tracker", agent } },
          );
          expect(link.ok()).toBeTrue();
          const guest = await browser.newPage({
            viewport: { width, height: 915 },
          });
          try {
            await guest.goto(new URL((await link.json()).path, base).href);
            await guest.getByText("Please sign in.", { exact: true }).waitFor();
            await browserExpect(guest.locator(".question-card")).toHaveCount(0);
            for (const url of [view, details]) {
              const guestView = await guest.request.get(url);
              expect(guestView.ok()).toBeTrue();
              expect(await guestView.text()).not.toContain("signInTo");
            }
          } finally {
            await guest.close();
          }
          await page.reload();
          await browserExpect(card).toContainText(new URL(oauth.url).host);
          const shots = process.env.RECURSE_BROWSER_SCREENSHOT_DIR;
          if (shots)
            await page.screenshot({ path: `${shots}/mcp-${width}.png` });
          const activate = async (name: string) => {
            const button = card.getByRole("button", { name, exact: true });
            await browserExpect(
              page.locator("#question-dock.moved"),
            ).toHaveCount(0);
            await browserExpect(button).toBeEnabled();
            await button.scrollIntoViewIfNeeded();
            expect(
              await button.evaluate((el) => {
                const { left, right, top, bottom } = el.getBoundingClientRect();
                return [left + 8, right - 8].every((x) =>
                  [top + 8, bottom - 8].every((y) =>
                    el.contains(el.ownerDocument.elementFromPoint(x, y)),
                  ),
                );
              }),
            ).toBeTrue();
            if (width === 412) await button.tap();
            else await button.press("Enter");
          };
          oauth.denyNext();
          await activate("Sign in");
          await browserExpect(card).toContainText("Sign-in cancelled");
          await activate("Try again");
          await page.getByText("Checked account.", { exact: true }).waitFor();
          await browserExpect(card).toHaveCount(0);
          await page.reload();
          await page.getByText("Checked account.", { exact: true }).waitFor();
          const history = await (await page.request.get(view)).json();
          expect(
            history.blocks.filter(
              (row: { role: string; text: string }) =>
                row.role === "user" && row.text.includes("Answer: Signed in"),
            ),
          ).toHaveLength(1);
          await page.goto(`${base}#agent=${other}`);
          await page.getByText("Checked account.", { exact: true }).waitFor();
          await browserExpect(card).toHaveCount(0);
          expect(oauth.calls).toEqual(["whoami", "whoami"]);
          await page.goto(`${base}#agent=${refused}`);
          await page.getByText("Went on without it.").waitFor();
          await browserExpect(card).toHaveCount(0);
          expect(oauth.grants).toEqual(["authorization_code"]);
          expect(errors).toEqual([]);
        } finally {
          await page.close();
          await oauth.stop();
        }
      }
    } finally {
      await stopServer(server);
    }
  },
  // Regression: #3539 typed MCP servers JSON survives the settings load.
  async function test_real_mcp_checks_show_safe_status_without_a_conversation(
    browser,
    base,
  ) {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 900 },
    });
    const page = await context.newPage();
    const errors = captureErrors(page);
    const oauth = startOAuthMcpServer();
    const probe = join(
      import.meta.dir,
      "../backend/fixtures/mcp_probe_server.mjs",
    );
    const config = {
      mcpServers: {
        healthy: {
          command: process.execPath,
          args: [probe, "--stubborn", "--spawn-child"],
        },
        broken_stdio: {
          command: process.execPath,
          args: [probe, "--exit-17"],
          env: { TOKEN: "private-mcp-browser-token" },
        },
        closed_http: { url: "http://127.0.0.1:0/mcp?token=private-url-token" },
        disabled: { command: "unused", enabled: false },
        unused: { command: process.execPath, args: [probe] },
        tracker: { url: oauth.url },
      },
    };
    try {
      await gotoRoot(page, base);
      await page.locator(".agent").first().waitFor();
      const agents = await page.locator(".agent").count();
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      let releaseSave!: () => void;
      const saving = new Promise<void>((resolve) => (releaseSave = resolve));
      await page.route("**/api/settings/mcp-servers", async (route) => {
        const method = route.request().method();
        if (method === "GET") await held;
        if (method === "PUT") await saving;
        await route.fallback();
      });
      await page.locator("#settings-btn").click();
      await page.locator('#settings-nav button[data-cat="plugins"]').click();
      await page.getByRole("button", { name: "Servers None" }).click();
      await page
        .getByRole("region", { name: "Servers", exact: true })
        .waitFor();
      const section = page.getByRole("region", {
        name: "Servers",
        exact: true,
      });
      const callback = page.getByRole("textbox", {
        name: "OAuth callback URL",
      });
      expect(await callback.inputValue()).toBe(
        new URL("/api/settings/mcp-servers/oauth-callback", base).href,
      );
      expect(await callback.getAttribute("readonly")).not.toBeNull();
      await section
        .getByRole("button", { name: "Copy callback URL", exact: true })
        .waitFor();
      const input = page.getByRole("textbox", { name: "MCP servers JSON" });
      await browserExpect(input).toBeDisabled();
      release();
      await browserExpect(input).toBeEnabled();
      await input.fill(JSON.stringify(config, null, 2));
      await section.getByRole("button", { name: "Save", exact: true }).click();
      await browserExpect(input).not.toBeEditable();
      releaseSave();
      await section.locator(".msg.ok").waitFor();
      await browserExpect(input).toBeEditable();
      const row = (name: string) =>
        page
          .locator(".mcp-server")
          .filter({ has: page.getByText(name, { exact: true }) });
      await row("unused").getByText("Not used", { exact: true }).waitFor();
      expect(
        await row("disabled")
          .getByRole("button", { name: "Check disabled", exact: true })
          .isDisabled(),
      ).toBe(true);
      expect(await row("unused").innerText()).toContain("Never checked");
      await row("healthy")
        .getByRole("button", { name: "Check healthy", exact: true })
        .click();
      await row("healthy")
        .getByText("Checking…", { exact: true })
        .first()
        .waitFor();
      await row("healthy").getByText("Connected", { exact: true }).waitFor();
      expect(await row("healthy").innerText()).toContain("5 tools");
      for (const name of ["broken_stdio", "closed_http"]) {
        await row(name)
          .getByRole("button", { name: `Check ${name}`, exact: true })
          .click();
        await row(name).getByText("Failed", { exact: true }).waitFor();
      }
      expect(await row("broken_stdio").innerText()).toContain(
        "exited with code 17",
      );
      expect(await row("closed_http").innerText()).toContain(
        "connection refused",
      );
      expect(await row("closed_http").innerText()).not.toContain("Retry");
      await page.keyboard.press("Escape");
      await page.getByRole("button", { name: "Servers 2 failed" }).click();
      await row("tracker")
        .getByRole("button", { name: "Check tracker", exact: true })
        .click();
      await row("tracker")
        .getByText("Needs sign-in", { exact: true })
        .waitFor();
      await page.keyboard.press("Escape");
      await page
        .getByRole("button", { name: "Servers 1 needs sign-in" })
        .click();
      await Promise.all([
        page.waitForURL((url) => url.href === new URL("/", base).href),
        row("tracker")
          .getByRole("button", { name: "Sign in to tracker", exact: true })
          .click(),
      ]);
      expect(oauth.grants).toEqual(["authorization_code"]);
      await page.locator(".agent").first().waitFor();
      await page.locator("#settings-btn").click();
      await page.locator('#settings-nav button[data-cat="plugins"]').click();
      await page.getByRole("button", { name: /^Servers/ }).click();
      await page
        .getByRole("region", { name: "Servers", exact: true })
        .waitFor();
      await row("tracker").getByText("Connected", { exact: true }).waitFor();
      expect(await row("tracker").innerText()).toContain("1 tools");
      await row("tracker")
        .getByRole("button", { name: "Sign out of tracker", exact: true })
        .click();
      await row("tracker")
        .getByText("Needs sign-in", { exact: true })
        .waitFor();
      expect(oauth.revoked).toHaveLength(1);
      expect(await row("healthy").innerText()).toContain("Last checked:");
      const status = page.locator(".mcp-status");
      expect(await status.innerText()).not.toContain(
        "private-mcp-browser-token",
      );
      expect(await status.innerText()).not.toContain("secret-looking-stderr");
      expect(await status.innerText()).not.toContain("http://");
      expect(await status.innerText()).not.toContain("private-url-token");
      expect(await status.innerText()).not.toContain(process.execPath);
      await page.setViewportSize({ width: 412, height: 915 });
      await browserExpect(
        page.getByRole("button", { name: "Close Servers", exact: true }),
      ).toBeVisible();
      await row("healthy").scrollIntoViewIfNeeded();
      const box = await row("healthy").boundingBox();
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(412);
      await row("healthy")
        .getByRole("button", { name: "Check healthy", exact: true })
        .click();
      await page
        .getByRole("button", { name: "Close Servers", exact: true })
        .click();
      await page.locator("#settings-close").click();
      await page.waitForFunction(async () => {
        const response = await fetch("/api/settings/mcp-servers/status");
        const result = (await response.json()) as {
          servers: { checking?: boolean }[];
        };
        return !result.servers.some(
          (server: { checking?: boolean }) => server.checking,
        );
      });
      expect(await page.locator(".agent").count()).toBe(agents);
      expect(errors).toEqual([]);
    } finally {
      await context.close();
      await oauth.stop();
    }
  },
  // Regression: #3440 #2839 sign-in waits for check admission.
  async function test_mcp_sign_in_by_pasting_the_loopback_address(
    browser,
    base,
  ) {
    const port = new URL(base).port;
    const remote = `http://recurse.tailnet.example:${port}/`;
    const oauth = startOAuthMcpServer();
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
      proxy: { server: `http://127.0.0.1:${port}` },
    });
    await context.route(`${oauth.origin}/**`, async (route) => {
      const answer = await fetch(route.request().url(), { redirect: "manual" });
      await route.fulfill({
        status: answer.status,
        headers: Object.fromEntries(answer.headers),
        body: await answer.text(),
      });
    });
    await context.route("http://127.0.0.1/mcp-oauth-callback**", (route) =>
      route.fulfill({ status: 404, body: "unreachable" }),
    );
    const page = await context.newPage();
    const errors = captureErrors(page);
    try {
      const configured = await fetch(`${base}api/settings/mcp-servers`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          text: JSON.stringify({
            mcpServers: {
              paste: { url: oauth.url },
              tracker: { url: oauth.url },
            },
          }),
        }),
      });
      expect(configured.status).toBe(200);
      await gotoRoot(page, remote);
      await page.locator(".agent").first().waitFor();
      expect(
        await page.evaluate(
          () => (globalThis as any).matchMedia("(pointer: coarse)").matches,
        ),
      ).toBe(true);
      await openSettingsPanel(page);
      await page.locator('#settings-nav button[data-cat="plugins"]').click();
      await page.getByRole("button", { name: /^Servers/ }).click();
      expect(
        await page
          .getByRole("textbox", { name: "OAuth callback URL" })
          .inputValue(),
      ).toBe("http://127.0.0.1/mcp-oauth-callback");
      const row = page
        .locator(".mcp-server")
        .filter({ has: page.getByText("paste", { exact: true }) });
      const needsSignIn = row.getByText("Needs sign-in", { exact: true });
      for (let tries = 0; !(await needsSignIn.isVisible()); tries++) {
        expect(tries).toBeLessThan(50);
        const check = row.getByRole("button", {
          name: "Check paste",
          exact: true,
        });
        if (await check.isEnabled()) await check.click();
        await Bun.sleep(200);
      }
      await row
        .getByRole("button", { name: "Sign in to paste", exact: true })
        .click();
      const open = page.getByRole("link", { name: "Open paste sign-in" });
      const answer = page.getByRole("textbox", {
        name: "Address after signing in to paste",
      });
      const finish = page.getByRole("button", { name: "Finish sign-in" });
      for (const control of [open, answer, finish]) await control.waitFor();
      const [provider] = await Promise.all([
        context.waitForEvent("page"),
        open.tap(),
      ]);
      await provider.waitForURL(/^http:\/\/127\.0\.0\.1\/mcp-oauth-callback\?/);
      await answer.fill(
        `http://127.0.0.1/somewhere-else${new URL(provider.url()).search}`,
      );
      await finish.tap();
      await page
        .getByText("Paste the full address", { exact: false })
        .waitFor();
      const admission = async (action: string) => {
        const response = await fetch(
          `${base}__browser-test/mcp-check-admission`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ action }),
          },
        );
        expect(response.status).toBe(200);
        return (await response.json()) as { returnedBeforeAdmission: boolean };
      };
      await admission("hold");
      try {
        await answer.fill(provider.url());
        await finish.tap();
        await admission("entered");
        expect((await admission("status")).returnedBeforeAdmission).toBe(false);
      } finally {
        await admission("release");
      }
      await row.getByText("Connected", { exact: true }).waitFor();
      expect(oauth.grants).toEqual(["authorization_code"]);
      expect(await answer.count()).toBe(0);
      const seeded = await fetch(`${base}__browser-test/seed-mcp-sign-in`, {
        method: "POST",
      });
      const { agent } = (await seeded.json()) as { agent: string };
      await page.goto("about:blank");
      await page.goto(`${remote}#agent=${agent}`);
      await page.locator("#input:enabled").fill("Check my tracker account.");
      await page.locator("#send").tap();
      const card = page.locator("#question-dock .question-card");
      await browserExpect(card).toContainText(new URL(oauth.url).host);
      await screenshot(page, "mcp-card/asked-390");
      await card.getByRole("button", { name: "Sign in", exact: true }).tap();
      const [approval] = await Promise.all([
        context.waitForEvent("page"),
        card.getByRole("link", { name: "Open tracker sign-in" }).tap(),
      ]);
      await approval.waitForURL(/^http:\/\/127\.0\.0\.1\/mcp-oauth-callback\?/);
      const pasted = card.getByRole("textbox");
      await pasted.fill(
        `http://127.0.0.1/somewhere-else${new URL(approval.url()).search}`,
      );
      await card.getByRole("button", { name: "Finish sign-in" }).tap();
      await browserExpect(card).toContainText("Paste the full address");
      await screenshot(page, "mcp-card/paste-390");
      await page.route(
        "**/api/settings/mcp-servers/status",
        (route) => route.abort(),
        { times: 1 },
      );
      await page.evaluate(() =>
        document.dispatchEvent(new Event("visibilitychange")),
      );
      await browserExpect(card).toContainText("Couldn’t check MCP sign-in");
      await browserExpect(pasted).toHaveValue(/somewhere-else/);
      await pasted.fill(approval.url());
      await card.getByRole("button", { name: "Finish sign-in" }).tap();
      await page.getByText("Checked account.", { exact: true }).waitFor();
      await browserExpect(card).toHaveCount(0);
      expect(errors).toEqual([]);
    } finally {
      await context.close();
      await oauth.stop();
    }
  },
];

if (import.meta.main) await runBrowserTests([["mcp-settings", tests]]);
