import { expect } from "bun:test";
import type { Page } from "playwright";
import { waitForLayout } from "./app_page";

export async function seedRevealThread(page: any, base: string): Promise<void> {
  const response = await page.request.post(
    `${base}__browser-test/seed-reveal-backfill`,
  );
  const seeded = await response.json();
  let seededTree = false;
  for (let attempt = 0; attempt < 30 && !seededTree; attempt++) {
    const tree = await page.request.get(`${base}api/tree`);
    if (tree.ok())
      seededTree = (await tree.json()).some(
        (node: { id?: string }) => node.id === seeded.agent,
      );
    // test-check-allow: T6 Bounded native tree poll before navigation.
    if (!seededTree) await page.waitForTimeout(100);
  }
  expect(seededTree).toBe(true);
  await page.goto(`${base}#agent=${seeded.agent}`, {
    waitUntil: "domcontentloaded",
  });
  await page
    .locator("#messages")
    .filter({ hasText: "pads the running tail" })
    .waitFor();
  await waitForLayout(page);
}

export async function shellSurfaceBounds(page: Page): Promise<any> {
  const bounds = await page
    .waitForFunction(() => {
      const { document } = globalThis as any;
      const box = (selector: string) =>
        document.querySelector(selector)?.getBoundingClientRect().toJSON();
      const sb = box(".shell-surface"),
        tb = box("#topbar"),
        cb = box("#composer-wrap");
      return sb &&
        tb &&
        cb &&
        sb.y >= tb.y + tb.height &&
        sb.y + sb.height <= cb.y + 1
        ? { sb, tb, cb }
        : null;
    })
    .catch(async (error) => {
      const geometry = await page.evaluate(() => {
        const { document } = globalThis as any;
        const panel = document.querySelector(".shell-surface");
        const snapshot = () => ({
          rects: Object.fromEntries(
            [
              "#topbar",
              "#composer-wrap",
              "#scroll",
              ".shell-surface",
              ".status-bar-box",
              ".shell-chip",
            ].map((selector) => [
              selector,
              document.querySelector(selector)?.getBoundingClientRect() ?? null,
            ]),
          ),
          placement: panel?.dataset.placement ?? null,
          style: panel ? [panel.style.top, panel.style.maxHeight] : null,
          scrolled: [...document.querySelectorAll("*")]
            .filter((el: any) => el.scrollTop)
            .map(
              (el: any) =>
                `${el.tagName}#${el.id}.${el.className}=${el.scrollTop}`,
            ),
        });
        const before = snapshot();
        (globalThis as any).dispatchEvent(new Event("resize"));
        return JSON.stringify({ before, afterResize: snapshot() });
      });
      throw new Error(`${error}\nshell surface geometry: ${geometry}`);
    });
  return bounds.jsonValue();
}

export async function recordJumpHighlight(
  page: Page,
): Promise<() => Promise<string>> {
  await page.evaluate(() => {
    const browser = globalThis as any;
    const { document } = browser;
    browser.jumpHighlight = undefined;
    const frame = () => {
      const target = document.querySelector(
        ".file-jump-target:not(.compacted-activity)",
      );
      const box = target?.getBoundingClientRect();
      if (
        box?.width &&
        box.height &&
        browser.getComputedStyle(target).visibility === "visible"
      )
        browser.jumpHighlight = target.dataset.rowId;
      else browser.requestAnimationFrame(frame);
    };
    browser.requestAnimationFrame(frame);
  });
  return async () => {
    await page.waitForFunction(() => (globalThis as any).jumpHighlight);
    return page.evaluate(() => (globalThis as any).jumpHighlight);
  };
}
