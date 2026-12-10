import { expect } from "bun:test";
import { expect as browserExpect } from "playwright/test";
import { rootAgentId, screenshot } from "../harness";
import { focusComposer } from "../app_page";
import { answerDialog, checkedHitPoint } from "../page_checks";
import { holdRoutes } from "../route_queue";
import type { Locator } from "playwright";
import { sectionOf } from "../sidebar_support";
import type { RemoteWorld } from "./world";

export async function remoteMention(world: RemoteWorld) {
  const { page, homeApi, writable } = world;
  await page.setViewportSize({ width: 1280, height: 800 });
  await browserExpect(page.locator("#input")).toBeEnabled();
  const homeMatch = await (await homeApi.post("api/conversations", {})).json();
  await homeApi.post(`api/conversations/${homeMatch.id}/rename`, {
    title: "Remote actions",
  });
  await browserExpect(
    page.locator(`.agent[data-id="${homeMatch.id}"] .title`),
  ).toHaveText("Remote actions");
  const homeRoot = rootAgentId();
  await page.locator(`.agent[data-id="${homeRoot}"]`).click();
  await browserExpect(page.locator("#input")).toBeEnabled();
  await page.locator("#input").fill("can you message @Remote act");
  const options = page.locator("#agent-menu .agent-option");
  await browserExpect(options).toHaveCount(2);
  await browserExpect(options.nth(0)).not.toContainText("Remote · Laptop");
  await browserExpect(options.nth(1)).toContainText("Remote · Laptop");
  await screenshot(page, "remote-agent-mention");
  await options.nth(1).click();
  await browserExpect(page.locator("#input")).toHaveValue(
    `can you message @Remote actions (agent ${writable.id}@Laptop) `,
  );
  await page.locator("#input").fill("");
}

export async function hostileRemoteTitle(world: RemoteWorld) {
  const { page, agent, hostileTitle, root, section, agentRow } = world;
  await agentRow(root).click();
  await browserExpect(agentRow(agent).locator(".title")).toHaveText(
    hostileTitle,
  );
  expect(await section.locator(".title img").count()).toBe(0);
  await agentRow(agent).click();
  await page
    .locator(".msg.assistant")
    .filter({ hasText: "RECORDED_READ_OK" })
    .waitFor();
  await browserExpect(page.locator("#input")).toBeEnabled();
}

export async function remoteSafety(world: RemoteWorld) {
  const { page, remoteApi, responded, agent, root, section, agentRow } = world;
  const press = async (control: Locator) => {
    const { x, y } = await checkedHitPoint(control);
    await page.mouse.click(x, y);
  };
  for (const off of [true, false]) {
    if (!off) {
      const row = agentRow(agent);
      const badge = row.locator(".safety-off-tag");
      await browserExpect(badge).toBeVisible();
      await press(section.locator(`.agent[data-id="Laptop/${root}"]`));
      await page.keyboard.press("l");
      await press(row);
      await browserExpect(page.locator("#input")).toBeEnabled();
      const remoteTree = /\/api\/backends\/Laptop\/tree([?]|$)/;
      const trees = await holdRoutes(page, remoteTree);
      const firstTree = await trees.next("GET");
      await page.route(
        `**/api/backends/Laptop/conversations/${agent}/safety`,
        (route) => route.fulfill({ status: 500 }),
        { times: 1 },
      );
      const failed = responded(
        `/api/backends/Laptop/conversations/${agent}/safety`,
      );
      await focusComposer(page);
      await press(page.locator("#model-trigger"));
      await press(
        page.getByRole("switch", { name: /^Safety review off \(Yolo mode\)/ }),
      );
      expect((await failed).status()).toBe(500);
      await browserExpect(badge).toHaveCount(0);
      await page.keyboard.press("Escape");
      await press(page.locator(`.agent[data-id="${rootAgentId()}"]`));
      await browserExpect(page.locator("#input")).toBeEnabled();
      await page.unroute(remoteTree);
      const held = [firstTree];
      while (trees.pending()) held.push(await trees.next());
      const snapshot = page.waitForResponse(
        (response) =>
          remoteTree.test(new URL(response.url()).pathname) &&
          !held.some((route) => route.request() === response.request()),
      );
      for (const route of held) await route.fallback();
      expect((await snapshot).ok()).toBe(true);
      await browserExpect(badge).toBeVisible();
      await press(row);
      await browserExpect(page.locator("#input")).toBeEnabled();
    }
    const toggled = responded(
      `/api/backends/Laptop/conversations/${agent}/safety`,
    );
    await focusComposer(page);
    await page.locator("#model-trigger").click();
    await (
      off
        ? page.locator("#safety-btn")
        : page.getByRole("switch", {
            name: /^Safety review off \(Yolo mode\)/,
          })
    ).click();
    if (off)
      await page
        .getByRole("button", {
          name: "Turn off safety review",
          exact: true,
        })
        .click();
    expect((await toggled).ok()).toBe(true);
    expect((await remoteApi.get(`api/conversations/${agent}`)).safety_off).toBe(
      off,
    );
  }
  expect(new URL(page.url()).hash).toContain(
    encodeURIComponent(`Laptop/${agent}`),
  );
}

export async function stalledDiscovery(world: RemoteWorld) {
  const { page } = world;
  await page.evaluate(() => {
    (globalThis as any).sessionStorage.setItem("stallRemoteDiscovery", "1");
  });
  await page.reload();
  await page.waitForFunction("globalThis.remoteDiscoveryStalled === true");
  await page
    .locator(".msg.assistant")
    .filter({ hasText: "RECORDED_READ_OK" })
    .waitFor();
  expect(
    await page.evaluate(() => (globalThis as any).remoteDiscoveryCancelled),
  ).toBe(true);
}

export async function remoteMedia(world: RemoteWorld) {
  const { base, context, page, root, files, artifact, agentRow } = world;
  await agentRow(files.demo).click();
  const image = page.locator('#messages img[alt="browser-image.png"]');
  await browserExpect
    .poll(() =>
      image.evaluate((img: any) => img.complete && img.naturalWidth > 0),
    )
    .toBe(true);
  expect(await image.getAttribute("src")).toStartWith("/api/backends/Laptop/");
  await page.goto(`${base}#agent=Laptop/${root}`);
  await page.locator(`a[href="#artifact=${artifact.id}"]`).click();
  const frame = page.frameLocator("iframe.artifact-embed-page");
  await frame.locator("body[data-ready]").waitFor();
  await frame.locator("#count").click();
  await browserExpect(frame.locator("#count")).toHaveText("1");
  expect(
    await frame
      .locator("img")
      .evaluate((img: any) => img.complete && img.naturalWidth > 0),
  ).toBe(true);
  expect(
    await frame.locator("body").evaluate((body: any) => {
      try {
        return !!body.ownerDocument.defaultView.parent.document;
      } catch {
        return false;
      }
    }),
  ).toBe(false);
  const src = await page
    .locator("iframe.artifact-embed-page")
    .getAttribute("src");
  expect(src).toStartWith("/api/backends/Laptop/");
  const response = await context.request.get(base.slice(0, -1) + src);
  expect(response.headers()["content-security-policy"]).toContain(
    "sandbox allow-scripts",
  );
  expect(response.headers()["content-security-policy"]).not.toContain(
    "allow-same-origin",
  );
}

export async function remoteModelAndAttachments(world: RemoteWorld) {
  const {
    base,
    page,
    remoteApi,
    responded,
    reply,
    writable,
    pickRemoteLevel4,
  } = world;
  await page.goto(`${base}#agent=Laptop/${writable.id}`);
  await browserExpect(page.locator("#input")).toBeEnabled();
  const switched = responded(
    `/api/backends/Laptop/conversations/${writable.id}/model`,
  );
  await pickRemoteLevel4("conversation");
  expect((await switched).ok()).toBe(true);
  await page.keyboard.press("Escape");
  await browserExpect(page.locator("#model-trigger")).toHaveAttribute(
    "aria-expanded",
    "false",
  );
  await page.locator("#input").fill("Reply only REMOTE_TEXT_OK");
  const sent = responded(`/conversations/${writable.id}/deliver`);
  await page.locator("#send").click();
  expect((await sent).status()).toBe(200);
  await page
    .locator(".msg.assistant")
    .filter({ hasText: "REMOTE_TEXT_OK" })
    .waitFor();
  expect((await remoteApi.get(`api/conversations/${writable.id}`)).level).toBe(
    4,
  );
  await page.locator("#file-input").setInputFiles({
    name: "remote-note.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("Remote attachment arrived"),
  });
  await page.locator(".attach-chip:not(.uploading):not(.failed)").waitFor();
  const deliverPath = `/conversations/${writable.id}/deliver`;
  await page.route(`**${deliverPath}`, async (route) => {
    const response = await route.fetch();
    await page
      .locator(".msg.assistant")
      .filter({ hasText: "REMOTE_ACTIONS_OK" })
      .waitFor();
    await route.fulfill({ response });
  });
  const delivered = responded(deliverPath);
  await reply("REMOTE_ACTIONS_OK");
  await (await delivered).finished();
  await page.unroute(`**${deliverPath}`);
  await page.evaluate(() => new Promise((done) => setTimeout(done)));
  const downloadLink = page
    .locator("#messages a[download]")
    .filter({ hasText: "remote-note.txt" });
  expect(await downloadLink.count()).toBe(1);
  const view = await remoteApi.get(`api/conversations/${writable.id}/view`);
  const input = view.blocks.find(
    (block: any) =>
      block.role === "user" && block.text.includes("REMOTE_ACTIONS_OK"),
  );
  expect(input.origin).toBe("operator");
  expect(input.text).toContain("remote-note.txt");
  const downloadEvent = page.waitForEvent("download");
  await downloadLink.click();
  const download = await downloadEvent;
  expect(download.suggestedFilename()).toBe("remote-note.txt");
  expect(await Bun.file((await download.path())!).text()).toBe(
    "Remote attachment arrived",
  );
}

export async function remoteRenameAndTakeOver(world: RemoteWorld) {
  const { page, remoteApi, writable, agentRow } = world;
  await page.locator(`.agent[data-id="Laptop/${writable.id}"]`).click();
  await page.locator("#input").fill("/rename Composer remote");
  await page.locator("#input").press("Enter");
  await browserExpect(agentRow(writable.id).locator(".title")).toHaveText(
    "Composer remote",
  );
  await browserExpect
    .poll(async () => {
      const rows = await remoteApi.get("api/tree");
      return rows.find((node: { id: string }) => node.id === writable.id)
        ?.title;
    })
    .toBe("Composer remote");
  expect(await page.locator(".msg.user", { hasText: "/rename" }).count()).toBe(
    0,
  );
  await page.keyboard.press("Escape");
  await page.keyboard.press("r");
  await page.locator(".rename-input").fill("Renamed remote");
  await page.locator(".rename-input").press("Enter");
  await browserExpect(agentRow(writable.id).locator(".title")).toHaveText(
    "Renamed remote",
  );
  for (const pressed of ["true", "false"]) {
    await page.locator("#takeover-btn.on").click();
    await browserExpect(page.locator("#takeover-btn")).toHaveAttribute(
      "aria-pressed",
      pressed,
    );
    await browserExpect
      .poll(
        async () =>
          (await remoteApi.get(`api/conversations/${writable.id}`)).taken_over,
      )
      .toBe(pressed === "true");
  }
}

export async function remoteClearAndDelete(world: RemoteWorld) {
  const { remote, remoteContext, page, responded, disposable, agentRow } =
    world;
  await agentRow(disposable.id).click();
  await browserExpect(page.locator("#input")).toBeEnabled();
  await page.locator("#input").fill("/clear");
  const cleared = responded(`/conversations/${disposable.id}/clear`);
  await page
    .locator("#skill-menu .skill-option.action", { hasText: "/clear" })
    .click();
  await answerDialog(page, "Clear");
  expect((await cleared).ok()).toBe(true);
  const deleted = responded(`/conversations/${disposable.id}`, "DELETE");
  await page.locator("#trash-btn").click();
  await page.locator("#trash-btn").click();
  expect((await deleted).ok()).toBe(true);
  await browserExpect(agentRow(disposable.id)).toHaveCount(0);
  await browserExpect
    .poll(async () =>
      (
        await remoteContext.request.get(
          `${remote.base}api/conversations/${disposable.id}`,
        )
      ).status(),
    )
    .toBe(404);
}

export async function remoteKeyboardStop(world: RemoteWorld) {
  const { base, page, remoteApi, stopped } = world;
  await page.goto(`${base}#agent=Laptop/${stopped.agent}`);
  const runningTree = page.waitForResponse(async (response) => {
    if (!response.url().endsWith("/api/backends/Laptop/tree") || !response.ok())
      return false;
    const nodes = (await response.json()) as {
      id: string;
      status: string;
    }[];
    return nodes.some(
      (node) => node.id === stopped.agent && node.status === "running",
    );
  });
  await page.locator("#input").fill("Run until stopped");
  await page.locator("#send").click();
  await page.locator(".working.status-bar").waitFor();
  await page.locator("#conv-status.running").waitFor();
  await runningTree;
  await browserExpect
    .poll(() => sectionOf(page, `Laptop/${stopped.agent}`))
    .toBe("Active");
  const stopResponse = page.waitForResponse(
    (response) =>
      response.url().includes(`/conversations/${stopped.agent}/deliver`) &&
      !!response.request().postDataJSON()?.stop_id,
  );
  await page.keyboard.press("Escape");
  await page.keyboard.press("q");
  await page.keyboard.press("q");
  expect((await stopResponse).ok()).toBe(true);
  await browserExpect
    .poll(
      async () =>
        (await remoteApi.get(`api/conversations/${stopped.agent}`)).status,
    )
    .not.toBe("running");
}
