import { expect } from "bun:test";
import { openPhonePane } from "./pane_layout";
import { expect as browserExpect } from "playwright/test";
import {
  postFixture,
  rootAgentId,
  runBrowserTests,
  startServer,
  stopServer,
  type BrowserTest,
  openPage,
  screenshot,
} from "./harness";
import { filesSurface, openListedFile, showFilesList } from "./files_support";
import { checkedHitPoint } from "./page_checks";

interface ImageNavigationFixture {
  demo: string;
  image_ids: string[];
}

export const tests: BrowserTest[] = [
  // Regression: #4132 #4138 steps duplicated open tabs and counted backwards from the first file.
  async function test_step_to_open_file(browser, base) {
    const { demo } = await postFixture(base, "seed-files-newest-first");
    const { page, context } = await openPage(browser, {
      viewport: { width: 1280, height: 800 },
    });
    await page.goto(`${base}#agent=${demo}`);
    await showFilesList(page);
    const first = page.locator(".files-card").first();
    await browserExpect(first).toHaveAttribute("aria-label", "report.md");
    const start = await checkedHitPoint(
      first.getByRole("button", { name: "Open report.md" }),
    );
    await page.mouse.click(start.x, start.y);
    const report = page.locator(
      '.file-tab:visible .files-detail[aria-label="report.md"]',
    );
    await report.locator("h1").waitFor();
    const position = page.locator(".file-tab:visible .files-position");
    expect(await position.textContent()).toBe("1 of 3");
    await page.keyboard.press("Shift+G");
    const body = page.locator(".file-tab:visible .pane-body");
    await page.waitForFunction(
      (el) => el && el.scrollTop > 0,
      await body.elementHandle(),
    );
    await openListedFile(page, "summary.md");
    const { x, y } = await checkedHitPoint(
      page.getByRole("button", { name: "Previous file" }),
    );
    await page.mouse.click(x, y);
    await report.waitFor();
    const tabs = page.locator('.dv-tab[data-dock-panel^="file:"]');
    expect(await tabs.allTextContents()).toEqual(["report.md", "summary.md"]);
    expect(await body.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
    await screenshot(page, "step-to-open-file");
    await page.getByRole("button", { name: "Next file" }).click();
    await browserExpect(position).toHaveText("2 of 3");
    await browserExpect(tabs.and(page.locator(".dv-active-tab"))).toHaveText(
      "summary.md",
    );
    await context.close();
  },
  // Regression: #4190 on a phone, Back from a file opened in Files skipped the file list.
  async function test_phone_back_returns_to_file_list(browser, base) {
    const { demo } = await postFixture(base, "seed-files-newest-first");
    const { page, context, errors } = await openPage(browser, {
      viewport: { width: 412, height: 844 },
    });
    await page.goto(`${base}#agent=${demo}`);
    await openPhonePane(page, "Files");
    const pane = page.locator('.pane-col[data-pane="files"]');
    const list = pane.locator(".files-card").first();
    const detail = pane.locator(".files-detail");
    const position = pane.locator(".files-position");
    await list.waitFor();
    await openListedFile(page, "report.md");
    await browserExpect(position).toHaveText("1 of 3");
    await page.getByRole("button", { name: "Next file" }).click();
    await browserExpect(position).toHaveText("2 of 3");
    await page.goBack();
    await list.waitFor();
    await browserExpect(detail).toHaveCount(0);
    await page.goForward();
    await browserExpect(position).toHaveText("2 of 3");
    await page.getByRole("button", { name: "All files", exact: true }).click();
    await list.waitFor();
    await page.goBack();
    await pane.waitFor({ state: "hidden" });
    await browserExpect(page.locator("#messages")).toBeVisible();
    expect(errors).toEqual([]);
    await context.close();
  },
  // Regression: #2736 #3552 images step toward newer images in the same tab.
  async function test_files_image_navigation(browser, base) {
    const fixture = (await postFixture(
      base,
      "seed-image-navigation",
    )) as ImageNavigationFixture;
    const { context, page, errors } = await openPage(browser, {
      viewport: { width: 1280, height: 800 },
    });
    await page.goto(`${base}#agent=${fixture.demo}`, {
      waitUntil: "domcontentloaded",
    });
    await page
      .locator("#conv-title", { hasText: "Files image navigation" })
      .waitFor();
    await page.locator('#messages img[alt="nav-2.png"]').click();
    const pane = page.locator(".image-view");
    const detail = pane.locator(".files-detail");
    await pane.locator('.files-detail[aria-label="nav-2.png"]').waitFor();
    const position = pane.locator(".files-position");
    expect(await position.textContent()).toBe("2 of 3");
    const tabs = page.locator('.dv-tab[data-dock-panel^="file:"]');
    const activeTitle = tabs
      .and(page.locator(".dv-active-tab"))
      .locator(".dv-default-tab-content");
    await browserExpect(tabs).toHaveCount(1);
    await browserExpect(activeTitle).toHaveText("nav-2.png");
    const originalId = await tabs.getAttribute("data-dock-panel");
    const previous = pane.getByRole("button", { name: "Previous image" });
    await previous.click();
    await browserExpect(position).toHaveText("1 of 3");
    await browserExpect(tabs).toHaveCount(1);
    await browserExpect(tabs).toHaveAttribute("data-dock-panel", originalId!);
    await browserExpect(tabs).toHaveAttribute("aria-label", "nav-1.png");
    await browserExpect(activeTitle).toHaveText("nav-1.png");
    const image = detail.getByRole("img", { name: "nav-1.png" });
    await browserExpect(image).toHaveAttribute(
      "src",
      new RegExp(`/attachments/${fixture.image_ids[0]}(?:/|$)`),
    );
    await image.evaluate((img: HTMLImageElement) => img.decode());
    await browserExpect(previous).toHaveAttribute("aria-disabled", "true");
    const next = pane.getByRole("button", { name: "Next image" });
    await next.focus();
    await page.keyboard.press("Enter");
    await browserExpect(position).toHaveText("2 of 3");
    await browserExpect(next).toBeFocused();
    await page.keyboard.press("Enter");
    await browserExpect(position).toHaveText("3 of 3");
    expect(await detail.getAttribute("aria-label")).toBe("nav-3.png");
    await browserExpect(next).toHaveAttribute("aria-disabled", "true");
    await page.keyboard.press("ArrowLeft");
    await pane.locator('.files-detail[aria-label="nav-2.png"]').waitFor();
    await page.keyboard.press("ArrowRight");
    await pane.locator('.files-detail[aria-label="nav-3.png"]').waitFor();
    await browserExpect(tabs).toHaveCount(1);
    await browserExpect(activeTitle).toHaveText("nav-3.png");
    await showFilesList(page);
    const list = page.locator('.pane-col[data-pane="files"]');
    await list.locator(".files-card").nth(2).waitFor();
    expect(
      await list.locator(".files-card").first().getAttribute("aria-label"),
    ).toBe("nav-3.png");
    await list
      .getByRole("button", { name: "Open nav-2.png", exact: true })
      .click();
    await browserExpect(position).toHaveText("2 of 3");
    await page.waitForFunction(
      "document.querySelector('.image-view .files-detail img')?.naturalWidth > 0",
    );
    await screenshot(page, `files-viewer-desktop`);
    await browserExpect(tabs).toHaveCount(1);
    await browserExpect(activeTitle).toHaveText("nav-2.png");
    await next.click();
    await browserExpect(activeTitle).toHaveText("nav-3.png");
    await page.reload({ waitUntil: "domcontentloaded" });
    await browserExpect(tabs).toHaveCount(1);
    await browserExpect(tabs).toHaveText(["nav-3.png"]);
    await position.waitFor();
    expect(errors).toEqual([]);
    await context.close();

    const phone = await openPage(browser, {
      viewport: { width: 412, height: 844 },
      touch: true,
    });
    await phone.page.goto(`${base}#agent=${fixture.demo}`, {
      waitUntil: "domcontentloaded",
    });
    await phone.page.locator('#messages img[alt="nav-2.png"]').tap();
    const phoneViewer = phone.page.locator(".image-view");
    await phoneViewer.getByRole("button", { name: "Previous image" }).tap();
    await browserExpect(phoneViewer.locator(".files-detail")).toHaveAttribute(
      "aria-label",
      "nav-1.png",
    );
    await phoneViewer.getByRole("button", { name: "Next image" }).tap();
    await browserExpect(phoneViewer.locator(".files-detail")).toHaveAttribute(
      "aria-label",
      "nav-2.png",
    );
    expect(phone.errors).toEqual([]);
    await phone.context.close();
  },
  // Regression: #3599 deleting an image's conversation keeps the replacement pane and Back order.
  async function test_files_image_history_after_delete(browser) {
    const server = await startServer();
    const { base } = server;
    try {
      const root = rootAgentId();
      const { demo, image_ids } = (await postFixture(
        base,
        "seed-image-navigation",
      )) as ImageNavigationFixture;
      const source = await fetch(
        `${base}api/conversations/${demo}/attachments/${image_ids[0]}`,
      );
      expect(source.ok).toBeTrue();
      const image = Buffer.from(await source.arrayBuffer());
      await postFixture(base, "publish-source-previews", {
        agent: root,
        text: "const saved = 1;",
      });
      const rootUrl = `${base}#agent=${encodeURIComponent(root)}`;
      const { page: phone, context } = await openPage(browser, {
        viewport: { width: 1280, height: 800 },
      });
      await phone.goto(rootUrl);
      await showFilesList(phone);
      const saved = phone.locator('.files-card[aria-label="configuration.ts"]');
      await saved.waitFor();
      await phone.locator(`.agent[data-id="${demo}"]`).click();
      await phone.locator('#messages img[alt="nav-2.png"]').waitFor();
      await phone.setViewportSize({ width: 412, height: 844 });
      await phone.waitForFunction(
        "history.state?.phoneScreen === 'conversation'",
      );
      await openPhonePane(phone, "Files");
      await filesSurface(phone).locator(".files-thumb").first().click();
      const phoneViewer = phone.locator(".image-view");
      await phoneViewer.waitFor();
      await phone.waitForFunction("history.state?.phonePane");
      expect(
        (await fetch(`${base}api/conversations/${demo}`, { method: "DELETE" }))
          .ok,
      ).toBeTrue();
      await phoneViewer.waitFor({ state: "detached" });
      await saved.waitFor();
      await phone.waitForFunction(
        (url) => location.href === url && history.state?.phonePane,
        rootUrl,
      );
      await phone.goBack();
      await saved.waitFor({ state: "hidden" });
      await browserExpect(phone).toHaveURL(rootUrl);
      await phone.goBack();
      await phone.locator("html.phone-list").waitFor({ state: "attached" });
      await context.close();

      const { page: desktop } = await openPage(browser, {
        viewport: { width: 1280, height: 800 },
      });
      await desktop.goto(rootUrl);
      await browserExpect(desktop.locator("#attach")).toBeEnabled();
      await desktop.locator("#file-input").setInputFiles({
        name: "fallback.png",
        mimeType: "image/png",
        buffer: image,
      });
      await desktop.getByRole("button", { name: "Open fallback.png" }).click();
      const desktopViewer = desktop.locator(".image-view");
      await desktopViewer.waitFor();
      expect(
        (await fetch(`${base}api/conversations/${root}`, { method: "DELETE" }))
          .ok,
      ).toBeTrue();
      await desktop
        .locator("#conv-title", { hasText: /^No agents$/ })
        .waitFor();
      await desktopViewer.waitFor({ state: "detached" });
      await desktop.waitForFunction((url) => location.href === url, base);
    } finally {
      await stopServer(server);
    }
  },
];
if (import.meta.main) await runBrowserTests([["files", tests]]);
