import { expect } from "bun:test";
import { expect as browserExpect } from "playwright/test";
import type { Route } from "playwright";
import { openSettingsPanel } from "../app_page";
import { holdRoutes } from "../route_queue";
import type { RemoteWorld } from "./world";

export async function remoteSettings(world: RemoteWorld) {
  const { base, page, remoteApi, homeApi, responded } = world;
  const localUpdates = await holdRoutes(page, `${base}api/settings/update`);
  const updateReads: string[] = [];
  const recordUpdateRead = (request: { url(): string }) => {
    if (new URL(request.url()).pathname.endsWith("/settings/update"))
      updateReads.push(request.url());
  };
  page.on("request", recordUpdateRead);
  await page.route(`${base}api/backends/Laptop/version`, (route) =>
    route.fulfill({
      json: { release: { version: "9.9.9", commit: "remote1" } },
    }),
  );
  const localStatus = (checking: boolean) => ({
    json: {
      release: { version: "0.1.0", commit: null },
      skipped: null,
      checking,
      channel: "release",
      installed: checking ? null : "v0.1.0",
      available: checking ? null : "v0.2.0",
      checked_at: 1,
      error: null,
      update: null,
    },
  });
  const footer = page.locator("#settings-release");
  const switchToRemote = async (held: Route) => {
    const cancelled = page.waitForEvent(
      "requestfailed",
      (request) => request === held.request(),
    );
    updateReads.length = 0;
    await page.locator("#settings-backend").selectOption("Laptop");
    await cancelled;
    await browserExpect(footer.locator(".settings-version")).toHaveText(
      "Recurse 9.9.9 (remote1)",
    );
    expect(updateReads).toEqual([]);
    await held.fulfill(localStatus(false));
    await browserExpect(footer.locator(".settings-version")).toHaveText(
      "Recurse 9.9.9 (remote1)",
    );
    await browserExpect(footer.locator(".settings-version")).toBeVisible();
    await browserExpect(footer.getByRole("status")).toHaveText("");
    await browserExpect(footer.locator(".update-now")).toBeHidden();
  };
  await openSettingsPanel(page);
  const settingsNav = page.locator("#settings-nav button");
  await browserExpect(settingsNav).toHaveCount(7);
  await switchToRemote(await localUpdates.next());
  await page.locator("#settings-backend").selectOption("");
  await (await localUpdates.next()).fulfill(localStatus(true));
  await browserExpect(footer.getByRole("status")).toHaveText(
    "Checking for updates…",
  );
  await switchToRemote(await localUpdates.next());
  expect(localUpdates.pending()).toBe(0);
  page.off("request", recordUpdateRead);
  await page.unroute(`${base}api/settings/update`);
  await browserExpect(settingsNav).toHaveText([
    "Providers",
    "Models",
    "Agents",
  ]);
  const loginUrl = `${base}api/backends/Laptop/pi/auth/login-url`;
  let releaseLogin!: () => void;
  const loginHeld = new Promise<void>((resolve) => (releaseLogin = resolve));
  let loginFetched!: () => void;
  const loginSeen = new Promise<void>((resolve) => (loginFetched = resolve));
  await page.route(loginUrl, async (route) => {
    const response = await route.fetch();
    loginFetched();
    await loginHeld;
    await route.fulfill({ response });
  });
  await settingsNav.getByText("Providers", { exact: true }).click();
  const claudeDetails = page.getByRole("region", {
    name: "Claude",
    exact: true,
  });
  await page.getByRole("button", { name: /^Claude / }).click();
  await claudeDetails.locator(".sub").click();
  await loginSeen;
  await page.locator("#settings-backend").selectOption("");
  const loginFinished = page.waitForEvent(
    "requestfinished",
    (request) => request.url() === loginUrl,
  );
  releaseLogin();
  await loginFinished;
  expect(await page.locator(".paste-sign-in").count()).toBe(0);
  await page.unroute(loginUrl);
  await page.locator("#settings-backend").selectOption("Laptop");
  await settingsNav.getByText("Models", { exact: true }).click();
  await page.getByRole("button", { name: /^Maximum context window / }).click();
  const windowDetails = page.getByRole("region", {
    name: "Maximum context window",
    exact: true,
  });
  const windowInput = windowDetails.locator("#maximum-context-window");
  await browserExpect(windowInput).not.toHaveValue("");
  await windowInput.fill("123456");
  const savedWindow = responded(
    "/api/backends/Laptop/settings/maximum-context-window",
    "POST",
  );
  await windowInput.press("Enter");
  expect((await savedWindow).ok()).toBe(true);
  const windowOf = async (api: typeof homeApi) =>
    (await api.get("api/settings/maximum-context-window"))
      .maximum_context_window;
  expect(await windowOf(remoteApi)).toBe(123456);
  expect(await windowOf(homeApi)).not.toBe(123456);
  await settingsNav.getByText("Agents", { exact: true }).click();
  await browserExpect(page.locator(".settings-section h3")).toHaveText([
    "MCP servers",
  ]);
  await page.getByRole("button", { name: /^MCP servers / }).click();
  const mcpDetails = page.getByRole("region", {
    name: "MCP servers",
    exact: true,
  });
  await mcpDetails
    .getByText("Sign in to MCP servers on Laptop from its own page", {
      exact: false,
    })
    .waitFor();
  const customKeysUrl = `${base}api/backends/Laptop/pi/custom-provider-auth`;
  for (const failure of [
    (route: Route) =>
      route.fulfill({ status: 403, json: { error: "Forbidden" } }),
    (route: Route) => route.abort("failed"),
  ]) {
    await page.route(customKeysUrl, failure, { times: 1 });
    await settingsNav.getByText("Agents", { exact: true }).click();
    const read = page.waitForRequest(customKeysUrl);
    await settingsNav.getByText("Providers", { exact: true }).click();
    await read;
    const customKeys = page.locator('.customkeys[aria-busy="false"]');
    await customKeys.waitFor({ state: "attached" });
    await browserExpect(
      page.getByRole("heading", { name: "Custom model keys", exact: true }),
    ).toBeVisible();
    await browserExpect(customKeys.locator("> *")).toHaveCount(0);
    const message = page.locator(".customkeys + .msg");
    await browserExpect(message).toHaveText("Couldn't load custom model keys.");
    await browserExpect(message).toBeVisible();
  }
  await page.locator("#settings-backend").selectOption("");
  await browserExpect(settingsNav).toHaveCount(7);
  await page.locator("#settings-close").click();
}
