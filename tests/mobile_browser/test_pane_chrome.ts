import { expect } from "bun:test";
import { expect as browserExpect } from "playwright/test";
import {
  openPhonePane,
  waitForPaneScroll,
  waitForPaneTransition,
} from "./pane_layout";
import { mkdir } from "node:fs/promises";
import { tipsForDevice } from "../../web/tips/list";
import {
  postFixture,
  runBrowserTests,
  type BrowserTest,
  openPage,
} from "./harness";
import { gotoRoot, waitForLayout } from "./app_page";
import { checkedHitPoint, themeColors } from "./page_checks";
import { type Fixture } from "./files_support";
import { tests as dockZoom } from "./test_dock_zoom";
import { ARTIFACT_APP_PAGE_CSP } from "../../src/extensions/plugins/artifacts";
import { ARTIFACT_APP_SANDBOX } from "recurse/artifacts";

export const tests: BrowserTest[] = [
  ...dockZoom,
  // Regression: #3207 Artifact wheel input waits for a sized, scrollable preview
  async function test_pane_chrome(browser, base) {
    const app = await postFixture(base, "seed-artifact-app", {
      reader: "long",
    });
    const observations: Array<{
      width: number;
      pane: string;
      hidden: boolean;
      controlsHidden: boolean;
      revealed: boolean;
      worktreeControlsClear: boolean;
      stable: boolean;
      scroll: number;
      frameWidth?: number;
      paneWidth?: number;
    }> = [];
    for (const width of [412, 1280]) {
      for (const pane of ["diff", "report"]) {
        const context = await browser.newContext({
          viewport: { width, height: 915 },
        });
        const page = await context.newPage();
        const lines = Array.from(
          { length: 100 },
          (_, i) => `Review line ${i + 1}`,
        );
        await page.route("**/api/conversations/**/diff**", (route) =>
          route.fulfill({
            json: route.request().url().includes("/files")
              ? {
                  available: true,
                  path: "review.txt",
                  patch: `diff --git a/review.txt b/review.txt\n--- a/review.txt\n+++ b/review.txt\n@@ -1,100 +1,100 @@\n${lines.map((line) => `-Old ${line}`).join("\n")}\n${lines.map((line) => `+${line}`).join("\n")}\n`,
                  truncated: false,
                  oldContent:
                    lines.map((line) => `Old ${line}`).join("\n") + "\n",
                  newContent: lines.join("\n") + "\n",
                  contentsTruncated: false,
                  contentsBinary: false,
                }
              : {
                  available: true,
                  base: "origin/main",
                  cwd: app.cwd,
                  version: "chrome-review",
                  files: [
                    {
                      path: "review.txt",
                      additions: 100,
                      deletions: 100,
                      status: "modified",
                    },
                  ],
                  untracked: [],
                },
          }),
        );
        await gotoRoot(page, base);
        if (pane === "report") {
          await page.locator(`a[href="#artifact=${app.id}"]`).click();
          await page
            .frameLocator("iframe.artifact-embed-page")
            .locator("body[data-ready]")
            .waitFor();
        } else {
          if (width === 412) {
            await openPhonePane(page, "Changes");
          } else await page.locator('.rail-btn[data-pane="diff"]').click();
          await page
            .locator(
              '.diff-file-body[aria-busy="false"] .diff-row.add[data-line="1"] .diff-add-comment',
            )
            .click({ force: true });
          await page
            .locator(".diff-line-input")
            .fill("Keep this comment bar visible");
          await page.locator(".diff-sendbar.on").waitFor();
        }
        const body = page.locator(`.pane-col[data-pane="${pane}"] .pane-body`);
        const scrollerSelector =
          width === 412
            ? `.pane-col[data-pane="${pane}"]`
            : pane === "diff"
              ? ".diff-list"
              : `.pane-col[data-pane="${pane}"] .pane-body`;
        const scroller =
          width === 412
            ? page.locator(`.pane-col[data-pane="${pane}"]`)
            : pane === "diff"
              ? page.locator(".diff-list")
              : body;
        if (pane === "report") {
          await page.waitForFunction((selector) => {
            const document = (globalThis as any).document;
            const frame = document.querySelector("iframe.artifact-embed-page");
            const scroller = document.querySelector(selector);
            return (
              !!frame?.style.height &&
              scroller?.scrollHeight > scroller?.clientHeight
            );
          }, scrollerSelector);
        }
        await waitForPaneTransition(page, `.pane-col[data-pane="${pane}"]`);
        await scroller.evaluate((node) => {
          node.scrollTop = 0;
        });
        await waitForPaneScroll(
          page,
          scrollerSelector,
          `.pane-col[data-pane="${pane}"]`,
        );
        const screenshot = async (stage: string) => {
          const dir = process.env.RECURSE_SCREENSHOT_DIR;
          if (!dir) return;
          await mkdir(dir, { recursive: true });
          await page.screenshot({
            path: `${dir}/${pane}-${width}-${stage}.png`,
          });
        };
        expect(
          await page
            .locator("#topbar")
            .evaluate((node) => node.getBoundingClientRect().y >= 0),
        ).toBe(true);
        await screenshot("top");
        const beforeHeight = await scroller.evaluate(
          (node) => node.clientHeight,
        );
        const frame = page.locator("iframe.artifact-embed-page");
        const wheelTarget = pane === "report" ? frame : scroller;
        const point = (await wheelTarget.boundingBox())!;
        await wheelTarget.hover({
          position: {
            x: point.width / 2,
            y: Math.min(700, point.y + 200) - point.y,
          },
        });
        expect(await scroller.evaluate((node) => node.scrollTop)).toBe(0);
        console.log(JSON.stringify({ width, pane, step: "wheel-ready" }));
        await page.mouse.wheel(0, 600);
        await page.waitForFunction(
          ({ selector, mobile, pane }) => {
            const document = (globalThis as any).document;
            const scroller = document.querySelector(selector);
            const topbar = document.querySelector("#topbar");
            const controls = document.querySelector(
              `.pane-col[data-pane="${pane}"] .pane-powerbar`,
            );
            return (
              scroller?.scrollTop > 0 &&
              (mobile
                ? topbar.getBoundingClientRect().bottom <= 1 &&
                  controls.getBoundingClientRect().bottom <= 1
                : true)
            );
          },
          {
            selector: scrollerSelector,
            mobile: width === 412,
            pane,
          },
        );
        await waitForPaneScroll(
          page,
          scrollerSelector,
          `.pane-col[data-pane="${pane}"]`,
        );
        await screenshot("down");
        const hidden = await page
          .locator("#topbar")
          .evaluate((node) => node.getBoundingClientRect().bottom <= 1);
        const controlsHidden = await page
          .locator(`.pane-col[data-pane="${pane}"] .pane-powerbar`)
          .evaluate((node) => node.getBoundingClientRect().bottom <= 1);
        const scroll = await scroller.evaluate((node) => node.scrollTop);
        const stable =
          beforeHeight ===
          (await scroller.evaluate((node) => node.clientHeight));
        if (pane === "diff") {
          const bar = (await page.locator(".diff-sendbar.on").boundingBox())!;
          const bodyBox = (await (
            width === 412 ? scroller : body
          ).boundingBox())!;
          expect(
            Math.abs(bodyBox.y + bodyBox.height - bar.y - bar.height),
          ).toBeLessThanOrEqual(2);
        }
        await page.mouse.wheel(0, -40);
        await page.waitForFunction(() => {
          const document = (globalThis as any).document;
          const node = document.querySelector("#topbar");
          const rect = node.getBoundingClientRect();
          return (
            rect.y >= 0 &&
            node.contains(
              document.elementFromPoint(
                rect.x + rect.width / 2,
                rect.y + rect.height / 2,
              ),
            )
          );
        });
        await waitForPaneScroll(
          page,
          scrollerSelector,
          `.pane-col[data-pane="${pane}"]`,
        );
        await screenshot("up");
        const revealed = await page.locator("#topbar").evaluate((node) => {
          const rect = node.getBoundingClientRect();
          return (
            rect.y >= 0 &&
            node.contains(
              node.ownerDocument.elementFromPoint(
                rect.x + rect.width / 2,
                rect.y + rect.height / 2,
              ),
            )
          );
        });
        await scroller.evaluate((node) => {
          node.scrollTop = 0;
        });
        await waitForPaneScroll(
          page,
          scrollerSelector,
          `.pane-col[data-pane="${pane}"]`,
        );
        let worktreeControlsClear = true;
        if (pane === "diff" && width === 412) {
          const header = (await page
            .locator('.pane-col[data-pane="diff"] .pane-head')
            .boundingBox())!;
          const path = page.locator(".diff-cwd");
          expect(await path.getAttribute("title")).toBe(app.cwd);
          const baseBox = (await page.locator(".diff-base-btn").boundingBox())!;
          worktreeControlsClear =
            baseBox.y >= header.y &&
            baseBox.y + baseBox.height <= header.y + header.height;
          await page.getByLabel("Changes options", { exact: true }).click();
          expect(await path.isVisible()).toBe(true);
          await page.keyboard.press("Escape");
        }
        observations.push({
          width,
          pane,
          hidden,
          controlsHidden,
          revealed,
          worktreeControlsClear,
          stable,
          scroll,
          ...(pane === "report"
            ? {
                frameWidth: (await frame.boundingBox())!.width,
                paneWidth: (await body.boundingBox())!.width,
              }
            : {}),
        });
        await context.close();
      }
    }
    for (const row of observations) {
      console.log(JSON.stringify(row));
      expect(row.hidden).toBe(row.width === 412);
      if (row.width === 412) expect(row.controlsHidden).toBe(true);
      expect(row.revealed).toBe(true);
      expect(row.worktreeControlsClear).toBe(true);
      expect(row.stable).toBe(true);
      expect(row.scroll).toBeGreaterThan(0);
      if (row.frameWidth !== undefined)
        expect(Math.abs(row.frameWidth - row.paneWidth!)).toBeLessThanOrEqual(
          1,
        );
    }
  },
  async function test_viewport_artifact_size_is_bounded(browser, base) {
    const app = await postFixture(base, "seed-artifact-app", {
      reader: "viewport",
    });
    const context = await browser.newContext({
      viewport: { width: 412, height: 915 },
    });
    const page = await context.newPage();
    await gotoRoot(page, base);
    await page.locator(`a[href="#artifact=${app.id}"]`).click();
    const frame = page.locator("iframe.artifact-embed-page");
    await page
      .frameLocator("iframe.artifact-embed-page")
      .locator("body[data-ready]")
      .waitFor();
    await page.waitForFunction(
      "document.querySelector('iframe.artifact-embed-page')?.style.height !== ''",
    );
    const previewFrame = await (await frame.elementHandle())!.contentFrame();
    await previewFrame!.waitForFunction(() => {
      const browser = globalThis as any;
      return (
        browser.getComputedStyle(browser.document.documentElement).overflowY !==
        "hidden"
      );
    });
    await waitForPaneScroll(
      page,
      '.pane-col[data-pane="report"]',
      '.pane-col[data-pane="report"]',
    );
    const height = (await frame.boundingBox())!.height;
    expect(height).toBeLessThanOrEqual(915);
    await page.evaluate(() => {
      (globalThis as any).__sizeMessagesComplete = false;
      (globalThis as any).addEventListener("message", (event: any) => {
        if (event.data?.sizeMessagesComplete)
          (globalThis as any).__sizeMessagesComplete = true;
      });
    });
    await page
      .frameLocator("iframe.artifact-embed-page")
      .locator("body")
      .evaluate(() => {
        const browser = globalThis as any;
        for (const value of ["900", null, -1, Infinity, 100000000])
          browser.parent.postMessage({ recurseArtifactHeight: value }, "*");
        browser.parent.postMessage({ sizeMessagesComplete: true }, "*");
      });
    await page.evaluate(() =>
      (globalThis as any).window.postMessage(
        { recurseArtifactHeight: 999 },
        "*",
      ),
    );
    await page.waitForFunction("window.__sizeMessagesComplete");
    await waitForLayout(page);
    expect((await frame.boundingBox())!.height).toBe(height);
    expect(await frame.getAttribute("sandbox")).toBe(ARTIFACT_APP_SANDBOX);
    const query = `agent=${app.owner_agent_id}&path=index.html`;
    const original = await fetch(
      `${base}api/artifacts/${app.id}/file?${query}`,
    );
    const preview = await fetch(
      `${base}api/artifacts/${app.id}/page?agent=${app.owner_agent_id}`,
    );
    expect(preview.headers.get("content-security-policy")).toBe(
      ARTIFACT_APP_PAGE_CSP,
    );
    expect(await original.text()).not.toContain('id="recurse-preview-size"');
    await context.close();
  },
  // Feature: #3844 an app with the fill-pane meta tag fits the visible pane at every width and when expanded.
  async function test_app_fills_visible_pane(browser, base) {
    const app = await postFixture(base, "seed-artifact-app", {
      reader: "fill",
    });
    const shots = `${process.env.RECURSE_AGENT_TMPDIR ?? "/tmp"}/shots`;
    await mkdir(shots, { recursive: true });
    const fits = async (page: import("playwright").Page, name: string) => {
      const frame = page.locator(
        "iframe.artifact-embed-page.artifact-embed-fill",
      );
      await frame.waitFor();
      await waitForLayout(page);
      const outer = await frame.evaluate((element) => {
        const body = element.closest<HTMLElement>(".pane-body")!;
        return {
          frameBottom: element.getBoundingClientRect().bottom,
          frameHeight: element.getBoundingClientRect().height,
          paneBottom: body.getBoundingClientRect().bottom,
          overflow: body.scrollHeight - body.clientHeight,
        };
      });
      const inner = await frame
        .contentFrame()
        .locator("#slide")
        .evaluate((slide) => {
          const box = slide.getBoundingClientRect();
          return {
            innerHeight,
            fitsWidth: box.right <= innerWidth + 1,
            fitsHeight: box.bottom <= innerHeight + 1,
          };
        });
      expect(
        Math.abs(outer.frameBottom - outer.paneBottom),
      ).toBeLessThanOrEqual(1);
      expect(outer.overflow).toBeLessThanOrEqual(1);
      expect(
        Math.abs(inner.innerHeight - outer.frameHeight),
      ).toBeLessThanOrEqual(1);
      expect(inner).toMatchObject({ fitsWidth: true, fitsHeight: true });
      await page.screenshot({ path: `${shots}/app-fill-${name}.png` });
    };
    for (const width of [1280, 390]) {
      const context = await browser.newContext({
        viewport: { width, height: 844 },
      });
      const page = await context.newPage();
      await gotoRoot(page, base);
      await page.locator(`a[href="#artifact=${app.id}"]`).click();
      await fits(page, String(width));
      if (width === 1280) {
        await page
          .locator("iframe.artifact-embed-page")
          .contentFrame()
          .locator("#slide")
          .click();
        await page.keyboard.press("z");
        await page
          .locator('.pane-col[data-pane="report"].fullscreen')
          .waitFor();
        await fits(page, "expanded");
      }
      await context.close();
    }
  },
  // Feature: #4284 Warm Tips after the conversation renders, before the first click.
  async function test_tips_first_open(browser, base) {
    const app = await postFixture(base, "seed-artifact-app", {});
    for (const width of [1280, 412]) {
      const phone = width === 412;
      const { context, page } = await openPage(browser, {
        viewport: { width, height: 900 },
        touch: phone,
      });
      try {
        await page.addInitScript((selector) => {
          const observer = new MutationObserver(() => {
            if (!document.querySelector(selector)?.checkVisibility()) return;
            performance.mark("reply-rendered");
            observer.disconnect();
          });
          observer.observe(document, { childList: true, subtree: true });
        }, `a[href="#artifact=${app.id}"]`);
        await gotoRoot(page, base);
        const order = await page.waitForFunction(() => {
          const list = performance
            .getEntriesByType("resource")
            .find((entry) => /\/static\/list-[^/]+\.js$/.test(entry.name));
          if (!list) return;
          const [reply] = performance.getEntriesByName("reply-rendered");
          return reply && reply.startTime < list.startTime
            ? "reply first"
            : "list first";
        });
        expect(await order.jsonValue()).toBe("reply first");
        if (phone) await page.locator("#pane-fab").tap();
        const button = page.locator(
          `${phone ? ".pane-menu-item" : ".rail-btn"}[data-pane="tips"]`,
        );
        const firstFrame = page.evaluate(
          () =>
            new Promise((resolve) => {
              window.addEventListener(
                "click",
                () =>
                  requestAnimationFrame(() => {
                    const title = document.querySelector(
                      '.pane-col[data-pane="tips"] .tip-title',
                    );
                    if (
                      !title?.checkVisibility({
                        checkOpacity: true,
                        checkVisibilityCSS: true,
                      })
                    )
                      return resolve(null);
                    const { x, y, width, height } =
                      title.getBoundingClientRect();
                    const hit = document.elementFromPoint(
                      x + width / 2,
                      y + height / 2,
                    );
                    resolve(title.contains(hit) ? title.textContent : null);
                  }),
                { once: true },
              );
            }),
        );
        if (phone) await button.tap();
        else await button.click();
        expect(await firstFrame).toBe(
          tipsForDevice(phone ? "phone" : "desktop")[0].title,
        );
      } finally {
        await context.close();
      }
    }
  },
  // Regression: #3156 one phone tap keeps the Tips draft and its prompt after pane history closes.
  async function test_tips_pane_hourly_dot(browser, base) {
    const shots = process.env.RECURSE_BROWSER_SCREENSHOT_DIR;
    const hour = 3_600_000;
    const desktop = await browser.newContext({
      viewport: { width: 1280, height: 900 },
    });
    await desktop.clock.install();
    const page = await desktop.newPage();
    const other = await desktop.newPage();
    await gotoRoot(page, base);
    await gotoRoot(other, base);
    const rail = page.locator('#pane-rail-panels .rail-btn[data-pane="tips"]');
    await rail.waitFor();
    await other.locator('.rail-btn[data-pane="tips"]').waitFor();
    expect(
      await other.evaluate(() => (globalThis as any).document.visibilityState),
    ).toBe("visible");
    expect(
      await page
        .locator("#pane-rail-panels .rail-btn")
        .last()
        .getAttribute("data-pane"),
    ).toBe("tips");
    expect(await rail.getAttribute("class")).not.toContain("attention");
    await desktop.clock.fastForward(hour / 2);
    expect(await rail.getAttribute("class")).not.toContain("attention");
    await desktop.clock.fastForward(hour / 2);
    await page
      .locator(
        '.rail-btn.attention[data-pane="tips"][aria-label="Tips available"]',
      )
      .waitFor();
    await rail.click();
    const pane = page.locator('.pane-col[data-pane="tips"]');
    const count = pane.locator(".tips-count");
    const desktopTips = tipsForDevice("desktop");
    const total = desktopTips.length;
    await browserExpect(count).toHaveText(`1 of ${total}`);
    expect(await pane.locator(".tip-title").textContent()).toBe(
      desktopTips[0].title,
    );
    expect(await rail.getAttribute("class")).not.toContain("attention");
    await pane.getByRole("button", { name: "Ask a new agent" }).click();
    await page.waitForFunction(
      () =>
        (globalThis as any).document.querySelector("#input").value ===
        "Change my sidebar script to group agents by project, with a Needs you section at the top.",
    );
    await gotoRoot(page, base);
    await pane
      .locator(".tip-title", { hasText: desktopTips[0].title })
      .waitFor();
    await pane.getByRole("button", { name: "Next tip" }).click();
    await browserExpect(count).toHaveText(`2 of ${total}`);
    expect(await pane.locator(".tip-title").textContent()).toBe(
      desktopTips[1].title,
    );
    const hourly = pane.getByRole("switch", { name: "Show a tip every hour" });
    await hourly.uncheck();
    const closeTips = page.locator(
      '#dock .dv-tab[data-dock-panel="tips"] button',
    );
    await closeTips.click();
    await pane.waitFor({ state: "detached" });
    await desktop.clock.fastForward(hour);
    expect(await rail.getAttribute("class")).not.toContain("attention");
    await rail.click();
    await hourly.check();
    await closeTips.click();
    await pane.waitFor({ state: "detached" });
    await desktop.clock.fastForward(hour);
    await page.locator('.rail-btn.attention[data-pane="tips"]').waitFor();
    await rail.click();
    await browserExpect(count).toHaveText(`3 of ${total}`);
    expect(await pane.locator(".tip-title").textContent()).toBe(
      desktopTips[2].title,
    );
    await page.bringToFront();
    await pane.locator(".pane-body").focus();
    for (const key of ["j", "k", "d", "u"]) await page.keyboard.press(key);
    expect(await pane.locator(".tip-title").textContent()).toBe(
      desktopTips[2].title,
    );
    await page.keyboard.press("]");
    await pane
      .locator(".tip-title", { hasText: desktopTips[3].title })
      .waitFor();
    await page.keyboard.press("[");
    await pane
      .locator(".tip-title", { hasText: desktopTips[2].title })
      .waitFor();
    const seen = await page.evaluate(
      () =>
        JSON.parse((globalThis as any).localStorage.getItem("recurse.tips"))
          .seen,
    );
    await desktop.grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.keyboard.press("y");
    await pane.getByText("Tip copied.", { exact: true }).waitFor();
    expect(
      await page.evaluate(() =>
        (globalThis as any).navigator.clipboard.readText(),
      ),
    ).toBe(
      `${await pane.locator(".tip-title").textContent()}\n\n${await pane.locator(".tip-text").textContent()}`,
    );
    await page.keyboard.press("h");
    expect(await pane.locator(".tip-card").isVisible()).toBeFalse();
    const rows = pane.locator(".tips-all-item");
    const ids = await rows.evaluateAll((nodes) =>
      nodes.map((node) => node.getAttribute("data-tip")),
    );
    expect(ids).toHaveLength(total);
    const cursor = pane.locator(".pane-item-cursor");
    await page.keyboard.press("Shift+G");
    expect(await cursor.getAttribute("data-tip")).toBe(ids.at(-1)!);
    await page.keyboard.press("g");
    await page.keyboard.press("g");
    expect(await cursor.getAttribute("data-tip")).toBe(ids[0]);
    await page.keyboard.press("j");
    expect(await cursor.getAttribute("data-tip")).toBe(ids[1]);
    await page.keyboard.press("k");
    expect(await cursor.getAttribute("data-tip")).toBe(ids[0]);
    await page.keyboard.press("d");
    const scrollTop = () =>
      pane.locator(".pane-body").evaluate((node) => node.scrollTop);
    await browserExpect.poll(scrollTop).toBeGreaterThan(0);
    const down = await scrollTop();
    await page.keyboard.press("u");
    await browserExpect.poll(scrollTop).toBeLessThan(down);
    expect(
      await page.evaluate(
        () =>
          JSON.parse((globalThis as any).localStorage.getItem("recurse.tips"))
            .seen,
      ),
    ).toEqual(seen);
    await page.keyboard.press("h");
    const shownTip = await page.evaluate(
      () =>
        JSON.parse((globalThis as any).localStorage.getItem("recurse.tips"))
          .current,
    );
    expect(
      await pane.locator('.tips-all-item[tabindex="-1"]').count(),
    ).toBeGreaterThan(1);
    for (const width of [412, 1280]) {
      await page.evaluate(() => {
        const browser = globalThis as any;
        browser.__tipsMediaChanged = false;
        browser.matchMedia("(max-width: 700px)").addEventListener(
          "change",
          () =>
            browser.requestAnimationFrame(() => {
              browser.__tipsMediaChanged = true;
            }),
          { once: true },
        );
      });
      await page.setViewportSize({ width, height: 900 });
      await page.waitForFunction(() => (globalThis as any).__tipsMediaChanged);
      if (width === 412) {
        expect(await pane.locator(".tips-filter").count()).toBe(0);
        expect(
          await pane.locator('.tips-all-item[tabindex="-1"]').count(),
        ).toBe(0);
        const current = pane.locator('.tips-all-item[aria-current="true"]');
        expect(await current.count()).toBe(1);
        expect(await current.getAttribute("data-tip")).toBe(shownTip);
        await rows.nth(0).focus();
        await page.keyboard.press("Tab");
        expect(
          await rows
            .nth(1)
            .evaluate((node) => node === node.ownerDocument.activeElement),
        ).toBeTrue();
      }
    }
    await pane.locator(".pane-body").focus();
    await page.keyboard.press("/");
    const filter = pane.getByRole("searchbox", { name: "Filter tips" });
    await filter.fill("workflows");
    expect(await rows.count()).toBe(1);
    await filter.press("j");
    await pane.getByText("No tips match.", { exact: true }).waitFor();
    await filter.fill("workflows");
    await rows.focus();
    await page.keyboard.press("j");
    await page.keyboard.press("y");
    await pane.getByText("Tip copied.", { exact: true }).waitFor();
    const copied = await page.evaluate(() =>
      (globalThis as any).navigator.clipboard.readText(),
    );
    if (shots) {
      await mkdir(shots, { recursive: true });
      await page.screenshot({ path: `${shots}/tips-keys-1280.png` });
    }
    await desktop.clearPermissions();
    await desktop.grantPermissions([]);
    await page.evaluate(() => {
      const browser = globalThis as any;
      browser.__tipsCopied = false;
      browser.document.addEventListener(
        "copy",
        () =>
          browser.requestAnimationFrame(() => {
            browser.__tipsCopied = true;
          }),
        { once: true },
      );
    });
    await page.keyboard.press("y");
    await page.waitForFunction(() => (globalThis as any).__tipsCopied);
    expect(
      await cursor.evaluate(
        (node) => node === node.ownerDocument.activeElement,
      ),
    ).toBeTrue();
    await page.keyboard.press("Enter");
    await pane
      .locator(".tip-title", { hasText: "Teach agents your workflows" })
      .waitFor();
    expect(await pane.locator(".tip-card").isVisible()).toBeTrue();
    expect(copied).toBe(
      `${await pane.locator(".tip-title").textContent()}\n\n${await pane.locator(".tip-text").textContent()}`,
    );
    await page.locator("#input").fill("Please look into this");
    await pane.locator(".tips-all > summary").click();
    await pane
      .getByRole("button", { name: "Teach agents your workflows" })
      .click();
    await pane.getByRole("button", { name: "Show skills" }).click();
    await page.locator("#skill-menu.on").waitFor();
    expect(await page.locator("#input").inputValue()).toBe(
      "Please look into this /",
    );
    await desktop.close();

    const phone = await browser.newContext({
      viewport: { width: 412, height: 915 },
      hasTouch: true,
      isMobile: true,
    });
    const mobile = await phone.newPage();
    await mobile.clock.install();
    await gotoRoot(mobile, base);
    const fab = mobile.locator("#pane-fab");
    await fab.waitFor();
    await mobile.clock.fastForward(hour);
    await mobile
      .locator(
        '#pane-fab.attention[aria-label="More actions — Tips available"]',
      )
      .waitFor();
    await fab.tap();
    const item = mobile.locator("#pane-menu-panels .pane-menu-item").last();
    expect(await item.getAttribute("data-pane")).toBe("tips");
    expect(await item.getAttribute("class")).toContain("attention");
    await item.tap();
    const sheet = mobile.locator('.pane-col[data-pane="tips"]');
    const phoneCount = sheet.locator(".tips-count");
    const phoneTotal = tipsForDevice("phone").length;
    await browserExpect(phoneCount).toHaveText(`1 of ${phoneTotal}`);
    expect(await sheet.locator(".tips-filter").count()).toBe(0);
    if (shots)
      await mobile.screenshot({ path: `${shots}/tips-native-412.png` });
    expect(await fab.getAttribute("class")).not.toContain("attention");
    await sheet.getByRole("button", { name: "Ask a new agent" }).tap();
    await mobile.waitForFunction(() => {
      const browser = globalThis as any;
      return (
        browser.history.state?.recurseView?.draft &&
        !browser.history.state?.phonePane
      );
    });
    await mobile.locator(".draft-hello").waitFor();
    expect(await mobile.locator("#input").inputValue()).toBe(
      "Change my sidebar script to group agents by project, with a Needs you section at the top.",
    );
    await mobile.goBack();
    await mobile.locator("html.phone-list").waitFor();
    await gotoRoot(mobile, base);
    await fab.tap();
    await item.tap();
    await sheet.getByRole("button", { name: "Next tip" }).tap();
    await browserExpect(phoneCount).toHaveText(`2 of ${phoneTotal}`);
    await sheet.getByRole("button", { name: "Previous" }).tap();
    await browserExpect(phoneCount).toHaveText(`1 of ${phoneTotal}`);
    await sheet.getByRole("button", { name: "Open Settings" }).tap();
    await mobile.locator("#settings-overlay.on").waitFor();
    await mobile.locator("#settings-close").tap();
    await mobile.locator("#settings-overlay.on").waitFor({ state: "hidden" });
    await sheet.locator(".tips-all > summary").tap();
    await browserExpect(sheet.locator(".tips-all-item")).toHaveCount(
      phoneTotal,
    );
    await sheet
      .getByRole("button", { name: "Teach agents your workflows" })
      .tap();
    await sheet.getByRole("button", { name: "Show skills" }).tap();
    await sheet.waitFor({ state: "detached" });
    await mobile.locator("#skill-menu.on").waitFor();
    expect(await mobile.locator("#input").inputValue()).toBe("/");
    await mobile.locator("#input").fill("");
    await fab.tap();
    await item.tap();
    await sheet.locator(".tips-all > summary").tap();
    await sheet.getByRole("button", { name: "Let agents flag you" }).tap();
    await sheet.getByRole("button", { name: "Ask this agent" }).tap();
    await sheet.waitFor({ state: "detached" });
    expect(await mobile.locator("#input").inputValue()).toBe(
      "Whenever you're blocked waiting on me, tag yourself needs-you, and remove the tag once I've answered.",
    );
    await phone.close();
  },

  async function test_files_rail_order_and_badge(browser, base) {
    const { context, page, errors } = await openPage(browser, {
      viewport: { width: 1280, height: 800 },
    });
    const fixture = (await postFixture(base, "seed-files-pane")) as Fixture;
    await postFixture(base, "publish-review-artifact", {
      agent: fixture.demo,
      markdown: "# Plan",
    });
    await page.request.post(`${base}api/conversations/${fixture.demo}/side`, {
      data: {},
    });
    await page.route(`**/api/conversations/${fixture.demo}/diff*`, (route) =>
      route.fulfill({
        json: {
          available: true,
          base: "origin/main",
          version: "files-fixture",
          diff: "diff --git a/fixture.txt b/fixture.txt\nindex 111..222 100644\n--- a/fixture.txt\n+++ b/fixture.txt\n@@ -1 +1 @@\n-old\n+new\n",
          truncated: false,
          untracked: [],
          currentPr: null,
        },
      }),
    );
    await page.goto(`${base}#agent=${fixture.demo}`, {
      waitUntil: "domcontentloaded",
    });
    const filesButton = page.locator('.rail-btn[data-pane="files"]');
    await filesButton.waitFor();
    await page.locator('.rail-btn[data-pane="side"]').waitFor();
    await page.locator('.rail-btn[data-pane="report"]').waitFor();
    await page.locator('.rail-btn[data-pane="diff"]').waitFor();
    const railIds = await page
      .locator("#pane-rail .rail-btn")
      .evaluateAll((buttons) =>
        buttons.map(
          (button) => (button as { dataset?: { pane?: string } }).dataset?.pane,
        ),
      );
    expect(railIds.slice(0, 5)).toEqual([
      "chat",
      "report",
      "files",
      "side",
      "diff",
    ]);
    await filesButton.click();
    const badgeStyle = (await page
      .waitForFunction(
        `(() => {
        const button = document.querySelector(
          '.rail-btn[data-pane="files"].active',
        );
        const badge = button?.querySelector('.rail-count');
        if (!button?.isConnected || !badge?.isConnected) return null;
        const s = getComputedStyle(badge);
        const badgeBox = badge.getBoundingClientRect();
        const buttonBox = button.getBoundingClientRect();
        if (!s.backgroundColor || !s.color) return null;
        return {
          bg: s.backgroundColor,
          color: s.color,
          shadow: s.boxShadow,
          font: s.fontSize,
          badgeWidth: badgeBox.width,
          badgeHeight: badgeBox.height,
          badgeRight: badgeBox.x + badgeBox.width,
          buttonRight: buttonBox.x + buttonBox.width,
        };
      })()`,
      )
      .then((handle) => handle.jsonValue())) as {
      bg: string;
      color: string;
      shadow: string;
      font: string;
      badgeWidth: number;
      badgeHeight: number;
      badgeRight: number;
      buttonRight: number;
    };
    const [bg, activeBg, text, activeText, accent] = await themeColors(
      page,
      "var(--count-bg)",
      "var(--count-bg-active)",
      "var(--count-text)",
      "var(--count-text-active)",
      "var(--accent)",
    );
    expect([bg, activeBg]).toContain(badgeStyle.bg);
    expect([text, activeText]).toContain(badgeStyle.color);
    expect(badgeStyle.bg + badgeStyle.color + badgeStyle.shadow).not.toContain(
      accent.slice(4, -1),
    );
    expect(badgeStyle.badgeWidth >= 15).toBeTrue();
    expect(badgeStyle.badgeHeight >= 14).toBeTrue();
    expect(badgeStyle.badgeRight <= badgeStyle.buttonRight + 6).toBeTrue();
    expect(errors).toEqual([]);
    await context.close();
  },
  // Regression: #4300 #4131 late panes were missing from More or displaced the reader’s target.
  async function test_phone_menu_item_survives_pane_discovery(browser, base) {
    const { context, page, errors } = await openPage(browser, {
      viewport: { width: 412, height: 844 },
      touch: true,
    });
    const fixture = (await postFixture(base, "seed-files-pane")) as Fixture;
    let discover!: () => void;
    const discovered = new Promise<void>((resolve) => (discover = resolve));
    await page.route(
      `**/api/conversations/${fixture.demo}/diff*`,
      async (route) => {
        await discovered;
        await route.fulfill({
          json: {
            available: true,
            base: "origin/main",
            version: "menu-discovery",
            diff: "diff --git a/fixture.txt b/fixture.txt\nindex 111..222 100644\n--- a/fixture.txt\n+++ b/fixture.txt\n@@ -1 +1 @@\n-old\n+new\n",
            truncated: false,
            untracked: [],
            currentPr: null,
          },
        });
      },
    );
    try {
      await page.goto(`${base}#agent=${fixture.demo}`);
      await page.locator("#pane-fab").tap();
      const explorer = await page
        .getByRole("menuitem", { name: "Explorer" })
        .elementHandle();
      const diff = page.getByRole("menuitem", { name: /^Changes\b/ });
      const trash = page.getByRole("menuitem", { name: "Delete agent" });
      const before = await checkedHitPoint(trash);
      discover();
      await browserExpect(diff).toBeVisible();
      expect(await checkedHitPoint(trash)).toEqual(before);
      expect(await explorer!.evaluate((item) => item.isConnected)).toBe(true);
      await explorer!.tap();
      await page.locator('.pane-col[data-pane="explorer"]').waitFor();
      await page.locator("#pane-fab").tap();
      await browserExpect(diff).toBeVisible();
      expect(errors).toEqual([]);
    } finally {
      discover();
      await context.close();
    }
  },
];
if (import.meta.main) await runBrowserTests([["pane-chrome", tests]]);
