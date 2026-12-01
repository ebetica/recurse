import { expect } from "bun:test";
import { expect as browserExpect } from "playwright/test";
import { screenshot } from "../harness";
import { sectionOf, tagWithSubagent } from "../sidebar_support";
import type { RemoteWorld } from "./world";

export async function remoteSections(
  world: RemoteWorld,
  size: "desktop" | "mobile",
  id: string,
  qualified: string,
) {
  const {
    remote,
    page,
    remoteApi,
    responded,
    agent,
    section,
    agentRow,
    omitTags,
  } = world;
  const row = agentRow(id);
  const rowSection = () => sectionOf(page, qualified);
  await browserExpect.poll(rowSection).toBe("project/Inbox");
  await remoteApi.post("api/v1/agents/tags", {
    ids: [id],
    set: { project: null },
    clear: [],
  });
  await browserExpect(row.getByTitle("Tag: project")).toBeVisible();
  await browserExpect.poll(rowSection).toBe("project/Inbox");
  const projectInbox = section.locator(
    `.tree-section-header[data-section-key='${JSON.stringify(["Laptop", "project", "Inbox"])}'] .tree-section-toggle`,
  );
  await projectInbox.click();
  await browserExpect(projectInbox).toHaveAttribute("aria-expanded", "false");
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
  const tag = `agent-${size}`;
  await tagWithSubagent({ data: remote.data, agent }, id, tag);
  await browserExpect(row.getByTitle(`Tag: ${tag}`)).toBeVisible();
  await browserExpect.poll(rowSection).toBe(`${tag}/Inbox`);
  await browserExpect(
    section.locator(
      `.tree-section-header[data-section-key='${JSON.stringify(["Laptop", tag, "Inbox"])}'] .tree-section-toggle`,
    ),
  ).toHaveAttribute("aria-expanded", "true");
  await page.clock.resume();
  await remoteApi.post("api/v1/agents/tags", {
    ids: [id],
    clear: ["project", tag],
  });
  await browserExpect.poll(rowSection).toBe("Inbox");
  for (const [action, destination] of [
    ["Pin", "Pinned"],
    ["Unpin", "Inbox"],
    ["Archive", "Archive"],
    ["Restore", "Inbox"],
  ]) {
    const saved = responded("/api/backends/Laptop/v1/agents/tags", "POST");
    await row.hover();
    await row
      .getByRole("button", {
        name: new RegExp(`^${action} `),
      })
      .click();
    expect((await saved).ok()).toBe(true);
    await browserExpect.poll(rowSection).toBe(destination);
    const tags = (await remoteApi.get(`api/v1/agents/${id}`)).tags;
    await browserExpect(
      section.locator('.tree-section-header[data-section="Pinned"]'),
    ).toHaveCount(action === "Pin" ? 1 : 0);
    await browserExpect(
      page.locator('#agent-list > .tree-section-header[data-section="Pinned"]'),
    ).toHaveCount(0);
    if (action === "Pin") expect(tags.pinned.by).toBe("operator");
    if (action === "Archive") expect(tags.archived.by).toBe("operator");
  }
  await row.hover();
  await row
    .getByRole("button", {
      name: /^Snooze /,
    })
    .click();
  const snoozed = responded("/api/backends/Laptop/v1/agents/tags", "POST");
  await page
    .getByRole("dialog", { name: "Snooze until" })
    .getByRole("button", { name: "1 hour", exact: true })
    .click();
  expect((await snoozed).ok()).toBe(true);
  await browserExpect.poll(rowSection).toBe("Archive");
  const restored = responded("/api/backends/Laptop/v1/agents/tags", "POST");
  await row.hover();
  await row
    .getByRole("button", {
      name: /^Restore /,
    })
    .click();
  expect((await restored).ok()).toBe(true);
  await browserExpect.poll(rowSection).toBe("Inbox");
  await remoteApi.post("api/v1/agents/tags", {
    ids: [id],
    set: { project: null },
  });
  await browserExpect.poll(rowSection).toBe("project/Inbox");
  await browserExpect(projectInbox).toHaveAttribute("aria-expanded", "false");
  await screenshot(page, "remote-sections-desktop");
  omitTags(true);
  await page.reload();
  await browserExpect(row.getByTitle("Tag: project")).toBeVisible();
  await browserExpect(row.locator(".row-actions button")).toHaveCount(0);
  omitTags(false);
  await page.addInitScript(() => {
    const w = globalThis as any;
    const original = w.fetch;
    w.fetch = (input: unknown, init?: RequestInit) => {
      if (w.top !== w || String(input) !== "/api/backends")
        return original(input, init);
      const headers = new Headers(init?.headers);
      headers.set("x-reloaded-document", "1");
      return original(input, { ...init, headers });
    };
  });
  const listings: number[] = [];
  const listing = (url: URL) => url.pathname === "/api/backends";
  await page.route(listing, async (route) => {
    if (!route.request().headers()["x-reloaded-document"])
      return route.continue();
    if (!listings.length) {
      listings.push(502);
      return route.fulfill({ status: 502 });
    }
    const response = await route.fetch();
    listings.push(response.status());
    return route.fulfill({ response });
  });
  await page.reload();
  await browserExpect(row).toHaveClass(/\bselected\b/);
  expect(listings.slice(0, 2)).toEqual([502, 200]);
  expect(new URL(page.url()).hash).toBe(
    `#agent=${encodeURIComponent(qualified)}`,
  );
  await browserExpect(row.locator(".row-actions button")).toHaveCount(3);
  await page.unroute(listing);
}
