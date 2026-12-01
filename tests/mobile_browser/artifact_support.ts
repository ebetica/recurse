import { expect } from "bun:test";
import type { Page } from "playwright";
import { rootAgentId } from "./harness";

export const ARTIFACT_VERSION = "a".repeat(40);
export const OLDER_ARTIFACT_VERSION = "b".repeat(40);
const SVG_IMAGE = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10" viewBox="0 0 10 10"><rect width="10" height="10" fill="red"/></svg>',
);
export const ARTIFACT: any = {
  schema: 1,
  id: "browser-artifact",
  title: "Browser artifact",
  kind: "report",
  format: "markdown",
  status: "ready",
  entry: "browser.md",
  filename: "browser.md",
  get owner_agent_id() {
    return rootAgentId();
  },
  created_at: "2026-07-24T00:00:00Z",
  updated_at: "2026-07-24T00:00:00Z",
  version: ARTIFACT_VERSION,
  size_bytes: 24,
  asset_count: 0,
  changed: false,
};

export async function routeArtifacts(
  page: Page,
  base: string,
  content = "# Browser artifact\nVisible body.\n\n![SVG chart](chart.svg)\n",
): Promise<void> {
  await page.route(`${base}api/artifacts**`, (route) => {
    const url = route.request().url();
    if (url.includes("/file"))
      return route.fulfill({
        body: url.includes("chart.svg") ? SVG_IMAGE : content,
        contentType: url.includes("chart.svg")
          ? "image/svg+xml"
          : "text/markdown; charset=utf-8",
      });
    if (url.includes("/versions"))
      return route.fulfill({
        json: [
          {
            version: ARTIFACT_VERSION,
            created_at: ARTIFACT.created_at,
            status: "ready",
          },
          {
            version: OLDER_ARTIFACT_VERSION,
            created_at: "2026-07-23T00:00:00Z",
            status: "ready",
          },
        ],
      });
    return route.fulfill({ json: [ARTIFACT] });
  });
}

export async function dispatchArtifactSelection(
  page: Page,
  pointerType = "mouse",
  needle = "Visible body",
  root = page.locator(".report-doc").first(),
): Promise<void> {
  await root.evaluate(
    (root, { pointerType, needle }) => {
      const browser = globalThis as any;
      const walker = browser.document.createTreeWalker(
        root,
        browser.NodeFilter.SHOW_TEXT,
      );
      const nodes = [];
      let text = "";
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const start = text.length;
        text += node.textContent ?? "";
        nodes.push({ node, start, end: text.length });
      }
      const start = text.indexOf(needle);
      const end = start + needle.length;
      const first = nodes.find(
        (node) => node.start <= start && start < node.end,
      );
      const last = nodes.find((node) => node.start < end && end <= node.end);
      if (start < 0 || !needle || !first || !last)
        throw new Error(`artifact text is not rendered: ${needle}`);
      const range = browser.document.createRange();
      range.setStart(first.node, start - first.start);
      range.setEnd(last.node, end - last.start);
      const selection = browser.window.getSelection();
      selection.removeAllRanges();
      root.dispatchEvent(
        new browser.PointerEvent("pointerdown", {
          bubbles: true,
          pointerId: 17,
          pointerType,
        }),
      );
      selection.addRange(range);
      browser.document.dispatchEvent(new browser.Event("selectionchange"));
      root.dispatchEvent(
        new browser.PointerEvent("pointerup", {
          bubbles: true,
          pointerId: 17,
          pointerType,
        }),
      );
    },
    { pointerType, needle },
  );
}

export async function stageArtifactComment(
  page: Page,
  pointerType: "mouse" | "touch",
  needle: string,
  note: string,
): Promise<void> {
  await dispatchArtifactSelection(page, pointerType, needle);
  const popover = page.locator(".report-comment-popover:not([hidden])");
  await popover.locator("textarea").fill(note);
  await popover.locator(".report-comment-popover-submit").click();
}

export async function dispatchArtifactTap(
  page: Page,
  pointerType = "mouse",
): Promise<void> {
  await page.evaluate((pointerType) => {
    const browser = globalThis as any;
    const target = browser.document.querySelector(".artifact-markdown p");
    if (!target) throw new Error("artifact paragraph is not rendered");
    target.dispatchEvent(
      new browser.PointerEvent("pointerdown", {
        bubbles: true,
        pointerId: 23,
        pointerType,
      }),
    );
    browser.window.getSelection()?.removeAllRanges();
    browser.document.dispatchEvent(new browser.Event("selectionchange"));
    target.dispatchEvent(
      new browser.PointerEvent("pointerup", {
        bubbles: true,
        pointerId: 23,
        pointerType,
      }),
    );
    target.dispatchEvent(new browser.MouseEvent("click", { bubbles: true }));
  }, pointerType);
}

export async function assertArtifactVersionMenuEscape(
  page: Page,
): Promise<void> {
  const pane = page.locator('.pane-col[data-pane="report"]');
  const button = page.locator(".artifact-version-btn");
  await button.click();
  await page.locator('.artifact-version-menu[role="menu"]').waitFor();
  await page.waitForFunction(
    "document.activeElement?.closest('.artifact-version-menu') !== null",
  );
  expect(await button.getAttribute("aria-expanded")).toBe("true");
  await page.waitForFunction(
    "document.querySelectorAll('.artifact-version-menu [role^=\\\"menuitem\\\"]').length >= 2",
  );
  const items = page.locator('.artifact-version-menu [role^="menuitem"]');
  const first = items.first();
  const last = items.last();
  await first.focus();
  expect(
    await first.evaluate((element) => {
      const browser = globalThis as any;
      return browser.document.activeElement === element;
    }),
  ).toBeTrue();
  await page.keyboard.press("ArrowUp");
  expect(
    await last.evaluate((element) => {
      const browser = globalThis as any;
      return browser.document.activeElement === element;
    }),
  ).toBeTrue();
  await page.keyboard.press("ArrowDown");
  expect(
    await first.evaluate((element) => {
      const browser = globalThis as any;
      return browser.document.activeElement === element;
    }),
  ).toBeTrue();
  await page.keyboard.press("Escape");
  await page.waitForFunction(
    "!document.querySelector('.artifact-version-menu')",
  );
  expect(await button.getAttribute("aria-expanded")).toBe("false");
  expect(
    await button.evaluate((element) => {
      const browser = globalThis as any;
      return browser.document.activeElement === element;
    }),
  ).toBeTrue();
  await pane.waitFor();
}
