import { expect } from "bun:test";
import { expect as browserExpect } from "playwright/test";
import { LOGIN, rootAgentId } from "../harness";
import { openSettingsPanel } from "../app_page";
import { expectHitCorners } from "../page_checks";
import { holdRoutes } from "../route_queue";
import type { RemoteWorld } from "./world";

export async function revokeIncomingHomes(world: RemoteWorld) {
  const { base, remote, remoteContext, page, remotePage, writable } = world;
  await page.goto(`${base}#agent=Laptop/${writable.id}`);
  await page.locator("#input").waitFor();
  await page.evaluate(() => {
    (globalThis as any).remoteSidebarNoReload = true;
  });
  for (const name of ["spare-home", "spare-two", "spare-three"])
    expect(
      (
        await remoteContext.request.post(`${remote.base}api/backend-keys`, {
          data: { password: LOGIN, name },
        })
      ).status(),
    ).toBe(200);
  await openSettingsPanel(remotePage);
  await remotePage.locator('#settings-nav button[data-cat="remotes"]').click();
  const incoming = remotePage.locator(".remotes-settings .remote-incoming");
  const homesList = incoming.locator(".group");
  const homes = incoming.locator(".remote-entry");
  const homeLabels = homes.locator(
    ":scope > .settings-row .settings-row-label",
  );
  await browserExpect(homes).toHaveCount(4);
  const homeName = await homeLabels
    .filter({ hasNotText: /^spare-/ })
    .innerText();
  await browserExpect(homeLabels).toHaveText([
    homeName,
    "spare-home",
    "spare-two",
    "spare-three",
  ]);
  const openHome = (name: string) =>
    incoming.getByRole("button", { name: new RegExp(`^${name} `) }).click();
  const backToRemotes = remotePage.getByRole("button", {
    name: "Back to Remotes",
    exact: true,
  });
  await openHome(homeName);
  const homeDetails = remotePage.getByRole("region", {
    name: homeName,
    exact: true,
  });
  await browserExpect(
    homeDetails.getByText(
      /^Created .+ · last seen .+ · agents here reach it as @/,
    ),
  ).toBeVisible();
  await browserExpect(homeDetails.locator(".hint")).toHaveCount(0);
  const revoke = homeDetails.getByRole("button", {
    name: "Revoke access",
    exact: true,
  });
  await expectHitCorners(revoke);
  const backendKeys = await holdRoutes(
    remotePage,
    /\/api\/backend-keys(\/[^/]+)?$/,
  );
  const revokeHome = (name: string) =>
    remotePage
      .getByRole("region", { name, exact: true })
      .getByRole("button", { name: "Revoke access", exact: true })
      .click();
  await backToRemotes.click();
  await remotePage.setViewportSize({ width: 412, height: 800 });
  await openHome("spare-three");
  await revokeHome("spare-three");
  await (await backendKeys.next("DELETE")).continue();
  await (await backendKeys.next("GET")).continue();
  await browserExpect(homeLabels).toHaveText([
    homeName,
    "spare-home",
    "spare-two",
  ]);
  const focusedRow = remotePage.locator(
    ".settings-cat:not([hidden]) .settings-row:focus",
  );
  await browserExpect(focusedRow).toBeVisible();
  await expectHitCorners(focusedRow);
  await remotePage.setViewportSize({ width: 1280, height: 720 });
  await openHome("spare-two");
  await revokeHome("spare-two");
  const twoDelete = await backendKeys.next("DELETE");
  await backToRemotes.click();
  await openHome(homeName);
  await browserExpect(backToRemotes).toBeFocused();
  await twoDelete.continue();
  const twoRead = await backendKeys.next("GET");
  const listed = await (await twoRead.fetch()).json();
  await twoRead.fulfill({
    json: listed.map((home: { name: string }) =>
      home.name === homeName ? { ...home, label: "renamed-home" } : home,
    ),
  });
  await browserExpect(homeLabels).toHaveText([homeName, "spare-home"]);
  await browserExpect(homesList).toHaveAttribute("aria-busy", "false");
  await browserExpect(homeDetails).toBeVisible();
  await browserExpect(
    homeDetails.getByText(/ · agents here reach it as @renamed-home$/),
  ).toBeVisible();
  await browserExpect(backToRemotes).toBeVisible();
  await browserExpect(backToRemotes).toBeFocused();
  await backToRemotes.click();
  await openHome("spare-home");
  await revokeHome("spare-home");
  const spareDelete = await backendKeys.next("DELETE");
  await backToRemotes.click();
  await openHome(homeName);
  await revoke.click();
  const homeDelete = await backendKeys.next("DELETE");
  await spareDelete.continue();
  const olderRead = await backendKeys.next("GET");
  await browserExpect(homesList).toHaveAttribute("aria-busy", "true");
  await browserExpect(homeLabels).toHaveText([homeName, "spare-home"]);
  const olderCancelled = remotePage.waitForEvent(
    "requestfailed",
    (request) => request === olderRead.request(),
  );
  await homeDelete.continue();
  const newerRead = await backendKeys.next("GET");
  await olderCancelled;
  await browserExpect(homesList).toHaveAttribute("aria-busy", "true");
  await browserExpect(homesList).toBeVisible();
  await browserExpect(homeLabels).toHaveText([homeName, "spare-home"]);
  await newerRead.continue();
  await browserExpect(homesList).toHaveAttribute("aria-busy", "false");
  await browserExpect(incoming).toBeHidden();
  await browserExpect(
    remotePage.getByRole("button", { name: "Add a remote", exact: true }),
  ).toBeFocused();
  await olderRead.fulfill({
    json: [
      {
        id: "stale",
        name: "stale-home",
        created: 1_790_000_000,
        last_used: null,
        last_client: null,
        url: null,
        label: "stale-home",
      },
    ],
  });
  await browserExpect(homesList).toHaveAttribute("aria-busy", "false");
  await browserExpect(homesList).toHaveText("");
  await browserExpect(incoming).toBeHidden();
  expect(backendKeys.pending()).toBe(0);
  await remotePage.unroute(/\/api\/backend-keys(\/[^/]+)?$/);
  await remotePage.locator("#settings-close").click();
}

export async function revokedKeyInHome(world: RemoteWorld) {
  const { base, context, page, reply, writable, section, create } = world;
  await page.locator("#input").fill("This send must fail visibly");
  await page.locator("#send").click();
  await page.getByText(/key was revoked.*Retry now/).waitFor();
  await section
    .getByText("key revoked", { exact: true })
    .waitFor({ timeout: 20_000 });
  await section.locator(".backend-settings").click();
  await browserExpect(
    page.locator('#settings-nav button[data-cat="remotes"]'),
  ).toBeFocused();
  await browserExpect(
    page.getByRole("heading", { name: "Remotes", exact: true }),
  ).toBeVisible();
  await page.locator("#settings-close").click();
  await browserExpect(create).toBeDisabled();
  expect(
    await page.evaluate(() => (globalThis as any).remoteSidebarNoReload),
  ).toBe(true);
  await page.locator(`.agent[data-id="${rootAgentId()}"]`).click();
  await browserExpect(page.locator("#input")).toBeEnabled();
  await page.locator("#input").fill("@Renamed rem");
  const offlineMention = page.locator("#agent-menu .agent-option");
  await browserExpect(offlineMention).toContainText(
    "Remote · Laptop · Offline",
  );
  await offlineMention.click();
  await browserExpect(page.locator("#input")).toHaveValue(
    `@Renamed remote (agent ${writable.id}@Laptop) `,
  );
  await reply("HOME_STILL_WORKS");
  expect((await context.request.get(base + "api/version")).ok()).toBe(true);
}
