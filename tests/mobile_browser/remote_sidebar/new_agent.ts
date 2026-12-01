import { expect } from "bun:test";
import { expect as browserExpect } from "playwright/test";
import { screenshot } from "../harness";
import type { RemoteWorld } from "./world";
import { remoteSections } from "./sections";

export async function createAtLevelSix(world: RemoteWorld) {
  const { base, page, remoteApi, agentRow, create } = world;
  await create.click();
  const effort = page.locator("#effort-range");
  await browserExpect(effort).toHaveAttribute("max", "6");
  await page.locator("#model-trigger").click();
  await effort.press("End");
  await page.locator("#input").fill("Reply only REMOTE_SIX_OK");
  const ladderUrl = `${base}api/backends/Laptop/settings/effort-levels`;
  const creationUrl = `${base}api/backends/Laptop/conversations`;
  const firstRequest = page.waitForRequest(
    (request) =>
      request.url() === ladderUrl ||
      (request.url() === creationUrl && request.method() === "POST"),
  );
  const atSix = page.waitForResponse(
    (response) =>
      response.url() === creationUrl && response.request().method() === "POST",
  );
  await page.locator("#send").click();
  expect((await firstRequest).url()).toBe(ladderUrl);
  const createdAtSix = await atSix;
  expect(createdAtSix.ok()).toBe(true);
  expect(createdAtSix.request().postDataJSON().level).toBe(6);
  await browserExpect(
    page.locator(".msg.assistant").filter({ hasText: "REMOTE_SIX_OK" }),
  ).toBeVisible();
  const sixthId = (await createdAtSix.json()).id;
  await remoteApi.del(`api/conversations/${sixthId}`);
  await browserExpect(agentRow(sixthId)).toHaveCount(0);
}

export async function newRemoteAgents(world: RemoteWorld) {
  const {
    remote,
    remoteContext,
    page,
    remoteApi,
    homeApi,
    remoteLadder,
    remoteDefault,
    pickRemoteLevel4,
    section,
    agentRow,
    create,
  } = world;
  for (const [size, width, height] of [
    ["desktop", 1280, 800],
    ["mobile", 390, 844],
  ] as const) {
    await page.setViewportSize({ width, height });
    if (size === "mobile") {
      await remoteApi.post("api/settings/effort-levels", {
        levels: remoteLadder.levels,
        default_level: remoteDefault,
      });
      await page.locator("#menu-btn").click();
    }
    await browserExpect(create).toBeEnabled();
    await create.scrollIntoViewIfNeeded();
    expect(
      await create.evaluate((button) => {
        const box = button.getBoundingClientRect();
        return [
          [-21, 0],
          [21, 0],
          [0, -21],
          [0, 21],
        ].every(([x, y]) =>
          button.contains(
            button.ownerDocument.elementFromPoint(
              box.x + box.width / 2 + x,
              box.y + box.height / 2 + y,
            ),
          ),
        );
      }),
    ).toBe(true);
    await create.click();
    await page.getByRole("heading", { name: "New agent" }).waitFor();
    await page.getByRole("button", { name: "No tag", exact: true }).click();
    await page
      .getByRole("textbox", { name: "Tag name", exact: true })
      .fill("project");
    await page
      .getByRole("textbox", { name: "Tag name", exact: true })
      .press("Enter");
    if (size === "desktop") {
      await page.evaluate(() => {
        (globalThis as any).sessionStorage.setItem(
          "recurse.authRecovery.v1",
          JSON.stringify({
            version: 1,
            owner: null,
            input: "Recovered remote draft",
            attachments: [],
            jobs: [],
            draft: {
              parent: null,
              backendLabel: "Laptop",
              tags: ["project"],
              creatorIndex: -1,
              level: 6,
            },
          }),
        );
      });
      await page.reload();
      await browserExpect(page.locator("#input")).toHaveValue(
        "Recovered remote draft",
      );
      await browserExpect(page.locator("#effort-range")).toHaveValue("6");
    }
    const level = size === "desktop" ? 4 : remoteDefault;
    if (size === "desktop") await pickRemoteLevel4("draft");
    else
      await browserExpect(page.locator("#effort-range")).toHaveValue(
        String(remoteDefault),
      );
    await browserExpect(section.locator(".draft-row")).toHaveCount(1);
    await browserExpect(page.locator("#agent-list > .draft-row")).toHaveCount(
      0,
    );
    const reply = `REMOTE_NEW_${size.toUpperCase()}_OK`;
    await page.locator("#file-input").setInputFiles({
      name: "first-message.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("Remote draft upload"),
    });
    await page.locator(".attach-chip:not(.uploading):not(.failed)").waitFor();
    await page.locator("#input").fill(`Reply only ${reply}`);
    const creation = page.waitForRequest(
      (request) =>
        request.method() === "POST" &&
        request.url().endsWith("/api/backends/Laptop/conversations"),
    );
    await page.locator("#send").click();
    const creationBody = (await creation).postDataJSON();
    expect(creationBody.level).toBe(size === "desktop" ? 4 : undefined);
    expect(creationBody.tags).toEqual(["project"]);
    await page.locator(".msg.assistant").filter({ hasText: reply }).waitFor();
    const qualified = new URLSearchParams(
      new URL(page.url()).hash.slice(1),
    ).get("agent")!;
    expect(qualified).toStartWith("Laptop/");
    const id = qualified.slice("Laptop/".length);
    const created = await remoteContext.request.get(
      `${remote.base}api/conversations/${id}`,
    );
    expect(created.ok()).toBe(true);
    const conversation = await created.json();
    expect(conversation.parent).toBeNull();
    expect(conversation.tags.project).toMatchObject({ by: "operator" });
    expect(conversation.safety_off).not.toBe(true);
    expect(conversation).toMatchObject({
      level,
      effort: remoteLadder.levels[String(level)].reasoning,
    });
    const createdView = await remoteApi.get(`api/conversations/${id}/view`);
    const first = createdView.blocks.find(
      (block: any) => block.role === "user" && block.text.includes(reply),
    );
    expect(first.origin).toBe("operator");
    expect(first.text).toContain("first-message.txt");
    const homeNodes = await homeApi.get("api/tree");
    expect(homeNodes.some((node: any) => node.id === id)).toBe(false);
    if (size === "mobile") {
      await page.locator("#input").blur();
      await page.locator("#menu-btn").click();
    }
    await browserExpect(agentRow(id)).toBeVisible();
    if (size === "desktop") {
      await remoteSections(world, size, id, qualified);
    }
    await screenshot(page, `remote-new-agent-${size}`);
    if (size === "mobile") {
      await page.locator("#sidebar .agent.selected").click();
      await remoteApi.del(`api/conversations/${id}`);
      await browserExpect(agentRow(id)).toHaveCount(0, { timeout: 20_000 });
      await browserExpect
        .poll(() =>
          new URLSearchParams(new URL(page.url()).hash.slice(1)).get("agent"),
        )
        .not.toBe(qualified);
    }
  }
}
