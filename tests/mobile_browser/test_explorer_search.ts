import { expect } from "bun:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserContext, Route } from "playwright";
import { expect as browserExpect } from "playwright/test";
import { retire } from "../../src/utils/trash";
import { openExplorer } from "./explorer_support";
import {
  openPage,
  postFixture,
  runBrowserTests,
  type BrowserTest,
} from "./harness";

export const tests: BrowserTest[] = [
  // Feature: #3251 opening Explorer focuses search, whose results update lazily.
  async function test_explorer_search_is_focused_and_lazy(browser, base) {
    const root = await mkdtemp(join(tmpdir(), "browser-explorer-lazy-"));
    let context: BrowserContext | undefined;
    let testFailed = false;
    try {
      for (const name of [
        "alpha-one.ts",
        "alpha-two.ts",
        "beta.ts",
        "gamma.ts",
      ])
        await writeFile(join(root, name), `${name}\n`);
      const { agent } = await postFixture(base, "seed-model-selection-error", {
        agent: "explorer-lazy",
        model: "fauxordinary/faux-1",
        workdir: root,
      });
      const opened = await openPage(browser, {
        viewport: { width: 1280, height: 800 },
      });
      context = opened.context;
      const { page, errors } = opened;
      await page.goto(`${base}#agent=${agent}`, {
        waitUntil: "domcontentloaded",
      });
      await page
        .locator("#conv-title", { hasText: "Choose a model" })
        .waitFor();
      await openExplorer(page, 1280);
      const pane = page.locator('.pane-col[data-pane="explorer"]');
      const search = pane.getByRole("combobox", { name: "Search files" });
      await pane.locator('.explorer-row[data-path="beta.ts"]').waitFor();
      expect(
        await search.evaluate(
          (node) => node === node.ownerDocument.activeElement,
        ),
      ).toBeTrue();
      const shown = () =>
        pane
          .locator(".explorer-result")
          .evaluateAll((nodes) =>
            nodes.map((node) => node.getAttribute("data-path")),
          );
      await page.keyboard.type("a");
      await pane.locator('.explorer-result[data-path="beta.ts"]').waitFor();
      await page.keyboard.type("lpha");
      await browserExpect(
        pane.locator('.explorer-result[data-path="alpha-two.ts"] mark'),
      ).toHaveText([..."alpha"]);
      expect((await shown()).sort()).toEqual(["alpha-one.ts", "alpha-two.ts"]);
      const held = {
        gamma: Promise.withResolvers<Route>(),
        beta: Promise.withResolvers<Route>(),
      };
      const searchPath = `**/api/conversations/${agent}/tree/search?*`;
      await page.route(searchPath, (route) => {
        const query = new URL(route.request().url()).searchParams.get("q");
        if (query === "gamma" || query === "beta") held[query].resolve(route);
        else void route.continue();
      });
      await search.fill("gamma");
      const gamma = await held.gamma.promise;
      expect((await shown()).sort()).toEqual(["alpha-one.ts", "alpha-two.ts"]);
      expect(await pane.getByText(/Searching/).count()).toBe(0);
      expect(await pane.locator(".explorer-row").count()).toBe(0);
      const gammaDropped = page.waitForEvent("requestfailed", {
        predicate: (request) => request === gamma.request(),
      });
      await search.fill("beta");
      const beta = await held.beta.promise;
      expect((await shown()).sort()).toEqual(["alpha-one.ts", "alpha-two.ts"]);
      await pane.locator('.explorer-result[data-path="alpha-two.ts"]').focus();
      await beta.continue();
      await pane.locator('.explorer-result[data-path="beta.ts"]').waitFor();
      const betaSet = await shown();
      expect(betaSet[0]).toBe("beta.ts");
      expect(betaSet).not.toContain("alpha-two.ts");
      expect(
        await pane
          .locator(".explorer-result.pane-item-cursor")
          .evaluate((node) => [
            node === node.ownerDocument.activeElement,
            node.getAttribute("data-path"),
          ]),
      ).toEqual([true, "beta.ts"]);
      await gamma.continue().catch(() => {});
      expect((await gammaDropped).failure()?.errorText).toContain(
        "ERR_ABORTED",
      );
      expect(await shown()).toEqual(betaSet);
      await page.unroute(searchPath);
      await search.press("Enter");
      await page
        .locator(".pane-col.file-tab .explorer-source", {
          hasText: "beta.ts",
        })
        .waitFor();
      await search.press("Escape");
      expect(await search.inputValue()).toBe("");
      await pane.locator('.explorer-row[data-path="beta.ts"]').waitFor();
      await search.press("Escape");
      expect(
        await pane
          .locator(".explorer-row.pane-item-cursor")
          .evaluate((node) => node === node.ownerDocument.activeElement),
      ).toBeTrue();
      expect(errors).toEqual([]);
    } catch (error) {
      testFailed = true;
      throw error;
    } finally {
      const cleanupErrors: unknown[] = [];
      try {
        await context?.close();
      } catch (error) {
        cleanupErrors.push(error);
      }
      try {
        retire(root, join(tmpdir(), ".trash"));
      } catch (error) {
        cleanupErrors.push(error);
      }
      if (cleanupErrors.length) {
        const message = "Explorer lazy search cleanup failed";
        if (testFailed) console.error(message, ...cleanupErrors);
        else if (cleanupErrors.length === 1) throw cleanupErrors[0];
        else throw new AggregateError(cleanupErrors, message);
      }
    }
  },
];

if (import.meta.main) await runBrowserTests([["explorer-search", tests]]);
