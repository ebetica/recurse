import { expect } from "bun:test";
import { expect as browserExpect } from "playwright/test";
import { tests as artifactHistory } from "./test_artifact_history";
import {
  postFixture,
  rootAgentId,
  runBrowserTests,
  screenshot,
  captureErrors,
  type BrowserTest,
} from "./harness";
import { gotoRoot, waitForLayout } from "./app_page";
import { expectHitCorners } from "./page_checks";

export const tests: BrowserTest[] = [
  ...artifactHistory,
  // Regression: #3397 Artifact section links must scroll the document without changing the route.
  async function test_artifact_section_links(browser, base) {
    const paragraphs = Array.from(
      { length: 35 },
      (_, i) => `Paragraph ${i}.\n\n`,
    ).join("");
    const { agent, id, version } = await postFixture(
      base,
      "seed-artifact-sections",
      {
        markdown:
          "# Section links\n\nFind the browser control examples below.\n\n" +
          "[First](#browser-control-first) · [Second](#browser-control-first-1) · [Named](#named-anchor) · [Explicit](#explicit-anchor)\n\n" +
          paragraphs +
          "## Browser Control: First!\n\n[Top](#section-links) · [Open second](#artifact=$ARTIFACT&section=browser-control-first-1)\n\n" +
          paragraphs +
          "## Browser Control: First!\n\n[Top](#section-links) · [Unknown](#artifact=$ARTIFACT&section=unknown) · [Empty](#artifact=$ARTIFACT&section=)\n\n" +
          '<a name="named-anchor"></a>\n\n### Named destination\n\n<p id="explicit-anchor">Explicit destination</p>\n\n' +
          paragraphs,
      },
    );
    for (const width of [1280, 390]) {
      const phone = width === 390;
      const options = {
        viewport: { width, height: 844 },
        isMobile: phone,
        hasTouch: phone,
      };
      const missing = await browser.newPage(options);
      await missing.goto(`${base}#agent=${agent}&artifact=unknown-artifact`);
      await browserExpect(
        missing.locator(".artifact-notice", {
          hasText: "Artifact not found. Check the link or ask for a new one.",
        }),
      ).toBeVisible();
      await missing.close();

      const context = await browser.newContext(options);
      await context.grantPermissions(["clipboard-read", "clipboard-write"]);
      const page = await context.newPage();
      const errors = captureErrors(page);
      await page.goto(`${base}#agent=${agent}`);
      const originalUrl = page.url();
      const sectionLink = page
        .locator(`a[href="#artifact=${id}&section=browser-control-first-1"]`)
        .first();
      await sectionLink.click();
      const doc = page.locator('.pane-body[data-pane="report"] .report-doc');
      const second = doc
        .getByRole("heading", { name: "Browser Control: First!", exact: true })
        .nth(1);
      const inScroller = async (target: typeof second) => {
        await browserExpect
          .poll(() =>
            target.evaluate((element) => {
              let scroller = element.parentElement!;
              while (
                scroller.parentElement &&
                scroller.scrollHeight <= scroller.clientHeight
              )
                scroller = scroller.parentElement;
              const bounds = scroller.getBoundingClientRect();
              const rect = element.getBoundingClientRect();
              return (
                rect.top >= Math.max(0, bounds.top) &&
                rect.bottom <=
                  Math.min((globalThis as any).innerHeight, bounds.bottom)
              );
            }),
          )
          .toBe(true);
      };
      await second.waitFor();
      await inScroller(second);
      expect(page.url()).toBe(originalUrl);
      const copy = page.getByRole("button", { name: "Copy link", exact: true });
      await copy.waitFor();
      await browserExpect(copy).toHaveAttribute("title", "Copy link");
      if (phone) {
        await doc.getByRole("link", { name: "Top", exact: true }).last().tap();
        await browserExpect(page.locator("body")).not.toHaveClass(
          /\bpane-chrome-hidden\b/,
        );
        await expectHitCorners(copy);
      }
      if (process.env.ARTIFACT_LINK_SHOTS)
        await page.screenshot({
          path: `${process.env.ARTIFACT_LINK_SHOTS}/artifact-toolbar-${width}.png`,
        });
      await page.evaluate(
        (value) => navigator.clipboard.writeText(value),
        `Clipboard before copying at ${width}px`,
      );
      if (phone) await copy.tap();
      else await copy.press("Enter");
      await browserExpect(
        page.locator(".artifact-copy-status", {
          hasText: "Share link copied (view only, 7 days)",
        }),
      ).toBeInViewport();
      const copied = await page.evaluate(() => navigator.clipboard.readText());
      expect(copied).toMatch(
        new RegExp(`^${base}shared/[^/?#]+\\?artifact=${id}#[^#]+$`),
      );
      const landing = `${base}#agent=${agent}&artifact=${id}&view=artifact`;
      const recipient = await browser.newContext(options);
      const linked = await recipient.newPage();
      const listGate = Promise.withResolvers<void>();
      await linked.route(/\/api\/artifacts\?/, async (route) => {
        await listGate.promise;
        await route.continue();
      });
      try {
        await linked.goto(copied);
        await linked.waitForURL(`${landing}&version=${version}`);
        await linked
          .locator(`.agent.selected[data-id="${agent}"]`)
          .waitFor({ state: "attached" });
        await linked
          .locator(
            `#messages a[href="#artifact=${id}&section=browser-control-first-1"]`,
          )
          .waitFor({ state: "attached" });
      } finally {
        listGate.resolve();
      }
      const picker = linked.locator("#artifact-picker");
      await browserExpect(picker).toBeVisible();
      await browserExpect(picker.locator("option:checked")).toHaveText(
        "Section links",
      );
      await linked
        .locator(".report-doc")
        .getByText("Find the browser control examples below.", { exact: true })
        .waitFor();
      const section = await recipient.newPage();
      await section.goto(`${landing}&section=browser-control-first-1`);
      await inScroller(
        section
          .locator(".report-doc")
          .getByRole("heading", {
            name: "Browser Control: First!",
            exact: true,
          })
          .nth(1),
      );
      await recipient.close();
      await page.bringToFront();
      if (process.env.RECURSE_BROWSER_SCREENSHOT_DIR)
        await page.screenshot({
          path: `${process.env.RECURSE_BROWSER_SCREENSHOT_DIR}/artifact-section-${width}.png`,
        });
      await doc.getByRole("link", { name: "Open second", exact: true }).click();
      await inScroller(second);
      const chatTop = await page
        .locator("#scroll")
        .evaluate((element) => element.scrollTop);
      for (const [link, selector] of [
        ["First", "h2 >> nth=0"],
        ["Second", "h2 >> nth=1"],
        ["Named", "h3"],
        ["Explicit", "#explicit-anchor"],
      ]) {
        await doc
          .getByRole("link", { name: "Top", exact: true })
          .last()
          .click();
        await inScroller(doc.locator("h1"));
        await doc.getByRole("link", { name: link, exact: true }).click();
        await inScroller(doc.locator(selector!));
        expect(page.url()).toBe(originalUrl);
        expect(
          await page
            .locator("#scroll")
            .evaluate((element) => element.scrollTop),
        ).toBe(chatTop);
      }
      await doc.getByRole("link", { name: "Top", exact: true }).last().click();
      for (const name of ["Unknown", "Empty"]) {
        await doc.getByRole("link", { name, exact: true }).click();
        await inScroller(doc.locator("h1"));
      }
      expect(context.pages().length).toBe(1);
      expect(errors).toEqual([]);
      await context.close();
    }
  },
  // Regression: #4242 Leaving the standalone reader for the same Doc hid Edit until reload.
  async function test_doc_reader_to_workspace(browser, base) {
    const { agent, id } = await postFixture(base, "seed-artifact-sections", {
      markdown: "# Survey\n\nField notes",
    });
    const url = `${base}#agent=${agent}&artifact=${id}`;
    for (const width of [1280, 412]) {
      const phone = width === 412;
      const page = await browser.newPage({
        viewport: { width, height: 844 },
        isMobile: phone,
        hasTouch: phone,
      });
      const errors = captureErrors(page);
      const edit = page.getByRole("button", { name: "Edit", exact: true });
      await page.goto(`${url}&view=artifact`);
      await browserExpect(page.locator(".report-doc h1")).toHaveText("Survey");
      await browserExpect(edit).toBeHidden();
      expect(await page.goto(url)).toBeNull();
      await browserExpect(edit).toBeVisible();
      await expectHitCorners(edit, { scroll: false });
      await screenshot(page, `doc-workspace-${width}`);
      const editor = /\/static\/doc-editor-[^/]+\.js$/;
      const release = Promise.withResolvers<void>();
      await page.route(editor, async (route) => {
        await release.promise;
        await route.continue();
      });
      try {
        const loading = page.waitForRequest(editor);
        if (phone) await edit.tap();
        else await edit.click();
        await loading;
        expect(await page.goto(`${url}&section=survey`)).toBeNull();
      } finally {
        release.resolve();
      }
      await browserExpect(
        page.getByRole("textbox", { name: "Doc text" }),
      ).toContainText("Field notes");
      expect(errors).toEqual([]);
      await page.close();
    }
  },
  async function test_artifact_only_link(browser, base) {
    const { agent, id } = await postFixture(base, "seed-artifact-sections", {
      markdown:
        "# Only view\n\n[Open second](#artifact=$ARTIFACT&section=second)\n\n" +
        "Line.\n\n".repeat(40) +
        "## Second\n\nEnd.\n",
    });
    for (const width of [1280, 412]) {
      const phone = width === 412;
      const context = await browser.newContext({
        viewport: { width, height: 844 },
        isMobile: phone,
        hasTouch: phone,
      });
      const page = await context.newPage();
      const errors = captureErrors(page);
      await page.goto(`${base}#agent=${agent}&artifact=${id}&view=artifact`);
      const doc = page.locator('.pane-body[data-pane="report"] .report-doc');
      await browserExpect(doc.locator("h1")).toHaveText("Only view");
      for (const hidden of ["#sidebar", "#composer", "#messages"])
        await browserExpect(page.locator(hidden)).toBeHidden();
      await browserExpect(
        page.getByRole("button", { name: "All artifacts" }),
      ).toBeHidden();
      expect(
        await page
          .locator('.pane-col[data-pane="report"] .pane-powerbar')
          .evaluate((bar) => bar.getBoundingClientRect().top),
      ).toBe(0);
      await doc.getByRole("link", { name: "Open second", exact: true }).click();
      await browserExpect(doc.locator("h2")).toBeInViewport();
      expect(page.url()).toContain("view=artifact");
      await browserExpect(page.locator("#sidebar")).toBeHidden();
      const openApp = page.getByRole("button", {
        name: "Show conversation",
        exact: true,
      });
      if (phone) {
        await doc.locator("h1").scrollIntoViewIfNeeded();
        await browserExpect(page.locator("body")).not.toHaveClass(
          /\bpane-chrome-hidden\b/,
        );
      }
      if (process.env.ARTIFACT_LINK_SHOTS)
        await page.screenshot({
          path: `${process.env.ARTIFACT_LINK_SHOTS}/artifact-only-${width}.png`,
        });
      await expectHitCorners(openApp, {
        scroll: false,
        horizontalInset: 12,
        verticalInset: 4,
      });
      await openApp.click();
      await browserExpect(openApp).toHaveCount(0);
      expect(page.url()).not.toContain("view=artifact");
      await browserExpect(doc.locator("h1")).toHaveText("Only view");
      await browserExpect(
        page.getByRole("button", { name: "Close Artifacts" }),
      ).toBeVisible();
      if (!phone) await browserExpect(page.locator("#composer")).toBeVisible();
      const full = await context.newPage();
      await full.goto(`${base}#agent=${agent}&artifact=${id}`);
      await browserExpect(
        full.locator(".report-doc h1", { hasText: "Only view" }),
      ).toBeVisible();
      await browserExpect(full.locator("body")).not.toHaveClass(
        /\bartifact-only\b/,
      );
      await browserExpect(
        full.getByRole("button", { name: "Show conversation" }),
      ).toHaveCount(0);
      expect(errors).toEqual([]);
      await context.close();
    }
  },
  // Regression: #3319 visiting a conversation must not open its app Artifact.
  async function test_artifact_visit_requires_explicit_open(browser, base) {
    const { agent, id } = await postFixture(
      base,
      "seed-native-artifact-settings",
    );
    for (const width of [1280, 390]) {
      const page = await browser.newPage({ viewport: { width, height: 844 } });
      try {
        await page.goto(`${base}#agent=${agent}`);
        await browserExpect(
          page.locator(".activity-group-summary .turn-summary"),
        ).toHaveText("Used Artifacts, used Recurse settings");
        expect(
          await page.locator('.pane-col[data-pane="report"]').count(),
        ).toBe(0);
        await page.locator(".activity-group-toggle").click();
        await page.locator(".turn-series-toggle").click();
        await browserExpect(page.locator(".turn-tool-name")).toHaveText([
          "Artifact",
          "Recurse settings",
        ]);
        const tools = page.locator(".turn-tool");
        await tools.nth(0).locator(".turn-tool-head").click();
        await browserExpect(
          tools.nth(0).getByRole("region", { name: "Output", exact: true }),
        ).toContainText(id);
        await tools.nth(1).locator(".turn-tool-head").click();
        await browserExpect(
          tools
            .nth(1)
            .getByRole("region", { name: "Full arguments", exact: true }),
        ).toContainText('"themes"');
        await page.locator(`a[href="#artifact=${id}"]`).click();
        await browserExpect(page.locator(".report-doc h1")).toHaveText(
          "Native report",
        );
      } finally {
        await page.close();
      }
    }
    const app = await postFixture(base, "seed-artifact-app");
    for (const width of [1280, 390]) {
      const context = await browser.newContext({
        viewport: { width, height: 844 },
      });
      const page = await context.newPage();
      await page.addInitScript((owner) => {
        const browser = globalThis as any;
        const json = browser.Response.prototype.json;
        browser.Response.prototype.json = async function () {
          const value = await json.call(this);
          const url = new URL(this.url);
          if (
            url.pathname === "/api/artifacts" &&
            url.searchParams.get("agent") === owner
          )
            browser.requestAnimationFrame(() => {
              browser.__artifactDiscoveryApplied = true;
            });
          return value;
        };
      }, rootAgentId());
      const discovery = page.waitForResponse((response) => {
        const url = new URL(response.url());
        return (
          url.pathname === "/api/artifacts" &&
          url.searchParams.get("agent") === rootAgentId()
        );
      });
      await gotoRoot(page, base);
      const link = page.locator(`a[href="#artifact=${app.id}"]`);
      await link.waitFor();
      const response = await discovery;
      expect(response.ok()).toBeTrue();
      const { artifacts: listing } = await response.json();
      expect(
        listing.some((item: { id: string }) => item.id === app.id),
      ).toBeTrue();
      await page.waitForFunction(
        () => (globalThis as any).__artifactDiscoveryApplied === true,
      );
      await waitForLayout(page);
      const pane = page.locator('.pane-col[data-pane="report"]');
      expect(await pane.count()).toBe(0);
      await link.click();
      const ready = () =>
        page
          .frameLocator("iframe.artifact-embed-page")
          .locator("body[data-ready]")
          .waitFor();
      await ready();
      expect(await pane.isVisible()).toBeTrue();
      await page.reload();
      await ready();
      expect(await pane.isVisible()).toBeTrue();
      await context.close();
    }
  },
];

if (import.meta.main) await runBrowserTests([["artifact-visit", tests]]);
