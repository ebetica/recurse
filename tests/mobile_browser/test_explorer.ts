import { expect } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readFile,
  rename,
  truncate,
  writeFile,
} from "node:fs/promises";
import { retire } from "../../src/utils/trash";
import type { BrowserContext, Locator, Route } from "playwright";
import { expect as browserExpect } from "playwright/test";
import {
  editExplorerHtml,
  explorerRow,
  openExplorer,
  seedExplorerWorkspace,
} from "./explorer_support";
import {
  expectHtmlSourceFallback,
  expectInlineSeries,
  expectPhoneTapArea,
  htmlModes,
  watchExplorerPreview,
  watchResourceHints,
} from "./fixtures/html_preview";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import {
  openPage,
  postFixture,
  runBrowserTests,
  screenshot,
  type BrowserTest,
} from "./harness";
import { expectHitCorners } from "./page_checks";
import { dispatchArtifactSelection } from "./artifact_support";

async function expectCompactHeader(pane: Locator, content: string) {
  const layout = await pane.evaluate((element, content) => {
    const box = (selector: string) =>
      element.querySelector(selector)!.getBoundingClientRect();
    const bar = element.querySelector(".explorer-filebar")!;
    const back = box(".explorer-back");
    return {
      oneRow: [...bar.children].every(
        (child) => child.getBoundingClientRect().top < back.bottom,
      ),
      barGap: box(".explorer-filebar").top - box(".pane-head").bottom,
      contentGap: box(content).top - back.bottom,
      control: back.height,
    };
  }, content);
  expect(layout.oneRow).toBe(true);
  expect(layout.barGap).toBeLessThan(layout.control);
  expect(layout.contentGap).toBeLessThan(layout.control);
}

export const tests: BrowserTest[] = [
  async function explorer_pages_previews_and_fuzzy_search(browser, base, data) {
    await using hints = await watchResourceHints();
    const temporary = await mkdtemp(join(data, "data", "browser-explorer-"));
    try {
      const probe = `${base}explorer-html-probe/`;
      const {
        root,
        otherRoot,
        source,
        htmlPath,
        htmlSource: originalHtml,
        complexPath,
        complex,
      } = await seedExplorerWorkspace(temporary, probe, hints.origin);
      let htmlSource = originalHtml;
      const other = await postFixture(base, "seed-model-selection-error", {
        agent: "explorer-other",
        model: "fauxordinary/faux-1",
        workdir: otherRoot,
      });
      for (const width of [1280, 412]) {
        const fixture = await postFixture(base, "seed-model-selection-error", {
          agent: `explorer-demo-${width}`,
          model: "fauxordinary/faux-1",
          workdir: root,
        });
        const { context, page } = await openPage(browser, {
          viewport: { width, height: 915 },
          touch: width === 412,
          ...(width === 1280
            ? { permissions: ["clipboard-read", "clipboard-write"] }
            : {}),
        });
        try {
          hints.watch(page);
          const boundary = await watchExplorerPreview(page, probe);
          const requests: string[] = [];
          page.on("request", (request) => {
            if (request.url().includes(`/conversations/${fixture.agent}/tree`))
              requests.push(request.url());
          });
          await page.goto(`${base}#agent=${fixture.agent}`, {
            waitUntil: "domcontentloaded",
          });
          await page
            .locator("#conv-title", { hasText: "Choose a model" })
            .waitFor();
          expect(requests).toHaveLength(0);
          await openExplorer(page, width);
          let pane = page.locator('.pane-col[data-pane="explorer"]');
          const tree = pane;
          const fileFor = (path: string) =>
            width === 1280
              ? page.locator(".pane-col.file-tab").filter({
                  has: page.locator(".explorer-filename", { hasText: path }),
                })
              : tree;
          let nextFile = "";
          await pane
            .getByRole("button", { name: "Show more", exact: true })
            .waitFor();
          expect(requests).toHaveLength(1);
          expect(
            await page.evaluate(
              () =>
                (globalThis as any).document.activeElement?.id ===
                "explorer-search",
            ),
          ).toBe(width === 1280);
          expect(await pane.locator(".explorer-row").count()).toBe(48);
          await pane
            .getByRole("button", { name: "Show more", exact: true })
            .click();
          await page.waitForFunction(
            "document.querySelectorAll('.explorer-row').length > 48",
          );
          expect(requests).toHaveLength(2);
          if (width === 1280) {
            const rows = pane.locator(".explorer-row:not(:disabled)");
            const paths = await rows.evaluateAll((nodes) =>
              nodes.map((node) => node.getAttribute("data-path")),
            );
            const cursor = pane.locator(".pane-item-cursor");
            const before = requests.length;
            await pane
              .getByRole("combobox", { name: "Search files" })
              .press("Escape");
            expect(await cursor.getAttribute("data-path")).toBe(paths[0]);
            await page.keyboard.press("j");
            expect(await cursor.getAttribute("data-path")).toBe(paths[1]);
            await page.keyboard.press("k");
            expect(await cursor.getAttribute("data-path")).toBe(paths[0]);
            await page.keyboard.press("Shift+G");
            expect(await cursor.getAttribute("data-path")).toBe(paths.at(-1)!);
            await page.keyboard.press("g");
            await page.keyboard.press("g");
            expect(await cursor.getAttribute("data-path")).toBe(paths[0]);
            await page.keyboard.press("Control+i");
            expect(await cursor.getAttribute("data-path")).toBe(paths[0]);
            expect(
              await cursor.evaluate(
                (node) => node === node.ownerDocument.activeElement,
              ),
            ).toBeTrue();
            await page.keyboard.press("y");
            await pane.getByText("Path copied.", { exact: true }).waitFor();
            expect(
              await page.evaluate(() =>
                (globalThis as any).navigator.clipboard.readText(),
              ),
            ).toBe(`${root}/${paths[0]}`);
            expect(requests).toHaveLength(before);
            expect(await pane.locator(".explorer-source").count()).toBe(0);
            for (const viewport of [412, 1280]) {
              await page.evaluate(() => {
                const browser = globalThis as any;
                browser.__explorerResized = false;
                browser.matchMedia("(max-width: 700px)").addEventListener(
                  "change",
                  () =>
                    browser.requestAnimationFrame(() => {
                      browser.__explorerResized = true;
                    }),
                  { once: true },
                );
              });
              await page.setViewportSize({ width: viewport, height: 915 });
              await page.waitForFunction(
                () => (globalThis as any).__explorerResized,
              );
              if (viewport === 412) {
                expect(
                  await pane
                    .locator(".pane-item-cursor, .explorer-row[tabindex='-1']")
                    .count(),
                ).toBe(0);
                await rows.nth(0).focus();
                await page.keyboard.press("Tab");
                expect(
                  await rows
                    .nth(1)
                    .evaluate(
                      (node) => node === node.ownerDocument.activeElement,
                    ),
                ).toBeTrue();
              }
            }
            await rows.nth(0).focus();
            await page.keyboard.press("/");
            const search = pane.getByRole("combobox", { name: "Search files" });
            expect(
              await search.evaluate(
                (node) => node === node.ownerDocument.activeElement,
              ),
            ).toBeTrue();
            await search.press("j");
            expect(await search.inputValue()).toBe("j");
            await search.fill("");
          }
          const env = pane.locator('.explorer-row[data-path=".env"]');
          await browserExpect(env).toBeEnabled();
          await env.click();
          const envFile = fileFor(".env");
          await browserExpect(envFile.locator(".explorer-source")).toHaveText(
            "fixture only\n",
          );
          if (width === 1280)
            await page
              .locator(".dv-tab", { hasText: ".env" })
              .getByRole("button", { name: "Close .env", exact: true })
              .click();
          else
            await envFile
              .getByRole("button", { name: "Back to files", exact: true })
              .click();
          const src = pane.locator(".explorer-row", { hasText: "src" });
          if (width === 1280) {
            await src.focus();
            await page.keyboard.press("l");
          } else await src.click();
          await pane
            .locator(".explorer-row", { hasText: "application.ts" })
            .waitFor();
          expect(
            requests.filter(
              (url) => new URL(url).searchParams.get("path") === "src",
            ),
          ).toHaveLength(1);
          if (width === 1280) {
            await pane
              .locator(".explorer-row", { hasText: "application.ts" })
              .focus();
            await page.keyboard.press("h");
            expect(await src.getAttribute("aria-expanded")).toBe("false");
            expect(
              await pane
                .locator(".explorer-row", { hasText: "application.ts" })
                .count(),
            ).toBe(0);
            await page.keyboard.press("l");
            const application = pane.locator(".explorer-row", {
              hasText: "application.ts",
            });
            await application.waitFor();
            const files = await pane
              .locator(".explorer-row[data-file]:not(:disabled)")
              .evaluateAll((nodes) =>
                nodes.map((node) => node.getAttribute("data-path")!),
              );
            nextFile = files[files.indexOf("src/application.ts") + 1]!;
            await application.focus();
            await page.keyboard.press("]");
            expect(
              await pane.locator(".pane-item-cursor").getAttribute("data-path"),
            ).toBe(nextFile);
            await page.keyboard.press("[");
            expect(
              await pane.locator(".pane-item-cursor").getAttribute("data-path"),
            ).toBe("src/application.ts");
          }
          await screenshot(page, `explorer/${width}-tree`);
          if (width === 1280) await page.keyboard.press("l");
          else
            await pane
              .locator(".explorer-row", { hasText: "application.ts" })
              .click();
          pane = fileFor("src/application.ts");
          await pane
            .locator(".explorer-source", { hasText: "Read-only file preview" })
            .waitFor();
          expect(
            await pane.locator(".explorer-source").textContent(),
          ).toHaveLength(16 * 1024);
          if (width === 1280) {
            const tab = page.locator(".dv-tab", { hasText: "application.ts" });
            expect(await tab.count()).toBe(1);
            expect(
              await tab.evaluate((node) =>
                [
                  ...node.closest(".dv-groupview")!.querySelectorAll(".dv-tab"),
                ].map((item) => item.getAttribute("data-dock-panel")),
              ),
            ).toContain("chat");
            expect(
              await tree
                .locator('.explorer-row[data-path="src/application.ts"]')
                .count(),
            ).toBe(1);
            const original = await pane.locator(".pane-body").elementHandle();
            const reselected = page.waitForResponse(
              (response) =>
                response.url().includes("/tree/file?") &&
                new URL(response.url()).searchParams.get("path") ===
                  "src/application.ts",
            );
            await tree
              .locator('.explorer-row[data-path="src/application.ts"]')
              .click();
            expect((await reselected).ok()).toBeTrue();
            await tree
              .getByText("Loading file…", { exact: true })
              .waitFor({ state: "hidden" });
            expect(await tab.count()).toBe(1);
            expect(
              await pane
                .locator(".pane-body")
                .evaluate((node, saved) => node === saved, original),
            ).toBeTrue();
          }
          await screenshot(page, `explorer/${width}-preview`);
          if (width === 1280) {
            const body = pane.locator(".pane-body");
            const before = requests.length;
            await body.focus();
            await page.keyboard.press("j");
            await page.keyboard.press("k");
            await page.keyboard.press("d");
            const down = await body.evaluate((node) => node.scrollTop);
            expect(down).toBeGreaterThan(0);
            await page.keyboard.press("u");
            expect(await body.evaluate((node) => node.scrollTop)).toBeLessThan(
              down,
            );
            await page.keyboard.press("Shift+G");
            expect(
              await body.evaluate((node) => node.scrollTop),
            ).toBeGreaterThan(down);
            await page.keyboard.press("g");
            await page.keyboard.press("g");
            expect(await body.evaluate((node) => node.scrollTop)).toBe(0);
            await browserExpect(pane.locator(".explorer-filename")).toHaveText(
              join(root, "src/application.ts"),
            );
            expect(requests).toHaveLength(before);
            await context.clearPermissions();
            await context.grantPermissions([]);
            await page.evaluate(() => {
              const browser = globalThis as any;
              browser.__explorerCopied = false;
              browser.document.addEventListener(
                "copy",
                () =>
                  browser.requestAnimationFrame(() => {
                    browser.__explorerCopied = true;
                  }),
                { once: true },
              );
            });
            await page.keyboard.press("y");
            await page.waitForFunction(
              () => (globalThis as any).__explorerCopied,
            );
            expect(
              await body.evaluate(
                (node) => node === node.ownerDocument.activeElement,
              ),
            ).toBeTrue();
            await context.grantPermissions([
              "clipboard-read",
              "clipboard-write",
            ]);
            expect(
              await page.evaluate(() =>
                (globalThis as any).navigator.clipboard.readText(),
              ),
            ).toBe(`${root}/src/application.ts`);
            const htmlTail = (url: Pick<URL, "pathname" | "searchParams">) =>
              url.pathname.endsWith("/tree/file") &&
              url.searchParams.get("path")?.endsWith("/page.html") === true &&
              url.searchParams.has("offset");
            const release = Promise.withResolvers<void>();
            await page.route(htmlTail, async (route) => {
              await release.promise;
              await route.continue();
            });
            const conflict = page.waitForResponse((response) =>
              htmlTail(new URL(response.url())),
            );
            const next = fileFor(nextFile);
            try {
              await Promise.all([
                page.waitForRequest((request) =>
                  htmlTail(new URL(request.url())),
                ),
                page.keyboard.press("]"),
              ]);
              await browserExpect(
                next.getByText("Loading preview…", { exact: true }),
              ).toBeVisible();
              await browserExpect(
                next.getByRole("button", { name: "Source", exact: true }),
              ).toHaveCount(0);
              await browserExpect(next.locator(".explorer-source")).toHaveCount(
                0,
              );
              await browserExpect(next.locator(".report-bar")).toHaveCount(0);
              await browserExpect(next.locator("iframe")).toHaveCount(0);
              htmlSource = editExplorerHtml(htmlSource);
              await writeFile(htmlPath, htmlSource);
            } finally {
              release.resolve();
            }
            expect((await conflict).status()).toBe(409);
            await browserExpect(next.getByRole("alert")).toContainText(
              "the file changed; reopen it",
            );
            await browserExpect(next.locator("iframe")).toHaveCount(0);
            await page.unroute(htmlTail);
            await next
              .getByRole("button", { name: "Retry", exact: true })
              .click();
            const nextRendered = next.frameLocator(
              ".explorer-html-preview iframe",
            );
            await nextRendered
              .getByRole("heading", { name: "Explorer HTML preview" })
              .waitFor();
            await nextRendered
              .getByText("Changed between reads", { exact: true })
              .waitFor();
            await next
              .getByRole("button", { name: "Source", exact: true })
              .press("Enter");
            const nextSource = next.locator(".explorer-source code");
            await nextSource.waitFor();
            expect(await nextSource.textContent()).toBe(htmlSource);
            await next
              .getByRole("button", { name: "Preview", exact: true })
              .press("Enter");
            await nextRendered
              .getByText("End of file", { exact: true })
              .waitFor();
            await browserExpect(next.locator(".explorer-filename")).toHaveText(
              join(root, nextFile),
            );
            expect(
              await page
                .locator(".dv-tab", { hasText: "application.ts" })
                .count(),
            ).toBe(1);
            await page.keyboard.press("[");
            await pane
              .locator(".explorer-source", {
                hasText: "Read-only file preview",
              })
              .waitFor();
          }
          if (width === 1280) {
            const switchTo = async (agent: string) => {
              await page.locator(`.agent[data-id="${agent}"]`).click();
              await page.waitForURL(`${base}#agent=${agent}`);
              await page
                .locator("#conv-freshness:not(.on)")
                .waitFor({ state: "attached" });
            };
            const returned = async () => {
              await switchTo(fixture.agent);
              await pane
                .locator(".explorer-source", {
                  hasText: "Read-only file preview",
                })
                .waitFor();
            };
            const neighbour = page.locator(".dv-tab", {
              hasText: nextFile.split("/").at(-1)!,
            });
            const neighbourId = await neighbour.getAttribute("data-dock-panel");
            const missing = page
              .locator(`.pane-col[data-pane="${neighbourId}"]`)
              .getByText("File unavailable.", { exact: true });
            await page.reload();
            await pane
              .locator(".explorer-source", {
                hasText: "Read-only file preview",
              })
              .waitFor();
            expect(await neighbour.count()).toBe(1);
            await switchTo(other.agent);
            expect(
              await page
                .locator(".dv-tab", { hasText: "application.ts" })
                .count(),
            ).toBe(0);
            await returned();
            expect(await neighbour.count()).toBe(1);
            await rename(
              join(root, nextFile),
              join(root, nextFile + ".missing"),
            );
            await switchTo(other.agent);
            await returned();
            await missing.waitFor({ state: "attached" });
            expect(await neighbour.count()).toBe(1);
            expect(
              await page.locator(".dv-tab", { hasText: "Explorer" }).count(),
            ).toBe(1);
            await page.reload();
            await pane
              .locator(".explorer-source", {
                hasText: "Read-only file preview",
              })
              .waitFor();
            await missing.waitFor({ state: "attached" });
            expect(await neighbour.count()).toBe(1);
            await page.waitForFunction(
              ({ owner, key }) => {
                const storage = (globalThis as any).localStorage;
                return Object.keys(storage).some((slot) => {
                  if (
                    !slot.startsWith(
                      "recurse.conversationUiState.local.v1.slot.",
                    )
                  )
                    return false;
                  const record = JSON.parse(storage.getItem(slot));
                  if (record.owner !== owner) return false;
                  const panels =
                    record.panes?.["window-layout"]?.value?.panels || {};
                  return Object.values(panels).some(
                    (panel: any) =>
                      panel.params?.file?.source === "explorer" &&
                      panel.params.file.key === key,
                  );
                });
              },
              { owner: fixture.agent, key: JSON.stringify([root, nextFile]) },
            );
            await rename(
              join(root, nextFile + ".missing"),
              join(root, nextFile),
            );
            await switchTo(other.agent);
            await returned();
            expect(await neighbour.count()).toBe(1);
            const src = await explorerRow(tree, "src");
            expect(await src.getAttribute("aria-expanded")).toBe("false");
            await src.click();
            await tree
              .locator('.explorer-row[data-path="src/application.ts"]')
              .waitFor();
            const savedId = await pane.getAttribute("data-pane");
            const alias = await postFixture(
              base,
              "seed-model-selection-error",
              {
                agent: "explorer-alias",
                model: "fauxordinary/faux-1",
                workdir: root,
              },
            );
            await switchTo(alias.agent);
            await page.reload();
            await page
              .locator(`.agent.selected[data-id="${alias.agent}"]`)
              .waitFor();
            const selectApplication = async () => {
              await openExplorer(page, width);
              const folder = await explorerRow(tree, "src");
              if ((await folder.getAttribute("aria-expanded")) === "false")
                await folder.click();
              await tree
                .locator('.explorer-row[data-path="src/application.ts"]')
                .click();
              await tree
                .getByText("Loading file…", { exact: true })
                .waitFor({ state: "hidden" });
            };
            await selectApplication();
            await pane
              .locator(".explorer-source", {
                hasText: "Read-only file preview",
              })
              .waitFor();
            expect(await pane.getAttribute("data-pane")).not.toBe(savedId);
            await returned();
            const restoredBody = await pane
              .locator(".pane-body")
              .elementHandle();
            await selectApplication();
            expect(await fileFor("src/application.ts").count()).toBe(1);
            expect(await pane.getAttribute("data-pane")).toBe(savedId);
            expect(
              await pane
                .locator(".pane-body")
                .evaluate((node, saved) => node === saved, restoredBody),
            ).toBeTrue();
            expect(
              await pane
                .locator(".explorer-filebar")
                .getByRole("button", { name: "Back to files", exact: true })
                .count(),
            ).toBe(0);
          }
          await dispatchArtifactSelection(
            page,
            width === 412 ? "touch" : "mouse",
            "return",
            pane.locator(".report-doc"),
          );
          const popover = page.locator(".report-comment-popover");
          const reply = `Explorer comment ${width} received`;
          const note = `Explain this return.\nReply only ${reply}`;
          await popover.locator("textarea").fill(note);
          await popover
            .getByRole("button", { name: "Comment", exact: true })
            .click();
          await pane.locator(".report-comment").waitFor();
          expect(await pane.locator("mark.report-cmark").textContent()).toBe(
            "return",
          );
          if (width === 1280) {
            await pane.locator(".pane-body").focus();
            await page.keyboard.press("h");
            expect(
              await tree
                .locator('.explorer-row[data-path="src/application.ts"]')
                .count(),
            ).toBe(1);
            await page
              .locator(".dv-tab", { hasText: "application.ts" })
              .getByRole("button", {
                name: "Close application.ts",
                exact: true,
              })
              .click();
            await pane.waitFor({ state: "detached" });
          } else {
            await pane
              .locator(".explorer-filebar")
              .getByRole("button", { name: "Back to files", exact: true })
              .click();
          }
          await tree
            .locator('.explorer-row[data-path="src/application.ts"]')
            .click();
          await pane.locator(".report-comment").waitFor();
          const cachedBody = await pane.locator(".pane-body").elementHandle();
          const beforeClose = requests.length;
          await pane.locator(".explorer-source").focus();
          await page.keyboard.press("Escape");
          await pane.waitFor({ state: "detached" });
          let beforeReopen = beforeClose;
          if (width === 1280) {
            const paths = await tree
              .locator('.explorer-row[data-path^="notes-"]')
              .evaluateAll((nodes) =>
                nodes
                  .map((node) => node.getAttribute("data-path")!)
                  .slice(0, 33),
              );
            expect(paths).toHaveLength(33);
            for (const path of paths) {
              await tree.locator(`.explorer-row[data-path="${path}"]`).click();
              const preview = fileFor(path).locator(".explorer-source");
              await preview.waitFor();
              expect(await preview.textContent()).toBe(
                await readFile(join(root, path), "utf8"),
              );
              await page
                .locator(".dv-tab", { hasText: path })
                .getByRole("button", { name: `Close ${path}`, exact: true })
                .click();
              await fileFor(path).waitFor({ state: "detached" });
            }
            expect(requests).toHaveLength(beforeClose + paths.length);
            beforeReopen = requests.length;
          }
          await openExplorer(page, width);
          if (width === 1280)
            await tree
              .locator('.explorer-row[data-path="src/application.ts"]')
              .click();
          await pane.locator(".report-comment").waitFor();
          expect(requests).toHaveLength(
            beforeReopen + (width === 1280 ? 1 : 0),
          );
          expect(
            await pane
              .locator(".pane-body")
              .evaluate((node, saved) => node === saved, cachedBody),
          ).toBeTrue();
          expect(await pane.locator("mark.report-cmark").textContent()).toBe(
            "return",
          );
          await pane
            .getByRole("button", { name: "Load more", exact: true })
            .click();
          await page.waitForFunction(
            (node) => (node?.textContent?.length || 0) > 16384,
            await pane.locator(".explorer-source").elementHandle(),
          );
          expect(await pane.locator(".explorer-source").textContent()).toBe(
            source.slice(0, 32 * 1024),
          );
          expect(await pane.locator("mark.report-cmark").textContent()).toBe(
            "return",
          );
          const bodyWidth = await pane
            .locator(".pane-body")
            .evaluate((body) => ({
              scroll: body.scrollWidth,
              client: body.clientWidth,
            }));
          expect(bodyWidth.scroll).toBeLessThanOrEqual(bodyWidth.client);
          await screenshot(page, `explorer/${width}-comments`);
          const downloading = page.waitForEvent("download");
          await pane.getByRole("link", { name: "Download file" }).click();
          const download = await downloading;
          expect(download.suggestedFilename()).toBe("application.ts");
          const downloaded = await download.path();
          expect(downloaded).not.toBeNull();
          expect(await readFile(downloaded!, "utf8")).toBe(source);
          const delivered = page.waitForRequest((request) =>
            request
              .url()
              .endsWith(`/api/conversations/${fixture.agent}/deliver`),
          );
          await pane
            .getByRole("button", { name: "Submit comments", exact: true })
            .click();
          const start = source.indexOf("return");
          expect((await delivered).postDataJSON().content).toBe(
            `Comments on file "application.ts" (path: ${root}/src/application.ts):\n\n- line 2, chars ${start}-${start + "return".length}:\n> return\n${note}`,
          );
          await page
            .locator("#messages .msg.assistant")
            .filter({ hasText: reply })
            .waitFor();
          await openExplorer(page, width);
          pane = tree;
          if (width === 412) await (await explorerRow(pane, "src")).click();
          await pane
            .locator(".explorer-row", { hasText: "application.ts" })
            .waitFor();
          expect(await pane.locator(".report-comment").count()).toBe(0);
          const input = pane.getByRole("combobox", { name: "Search files" });
          await input.fill("appts");
          await pane
            .locator(".explorer-result", { hasText: "src/application.ts" })
            .waitFor();
          expect(
            await pane.locator(".explorer-result mark").count(),
          ).toBeGreaterThan(0);
          const unicode = pane.locator(".explorer-result", {
            hasText: "😀app-types.ts",
          });
          await unicode.waitFor();
          expect(
            (await unicode.locator("mark").allTextContents())
              .join("")
              .toLowerCase(),
          ).toBe("appts");
          expect(
            await pane
              .locator(".explorer-result", { hasText: "node_modules" })
              .count(),
          ).toBe(0);
          for (const composition of [{ isComposing: true }, { keyCode: 229 }]) {
            await input.dispatchEvent("keydown", {
              key: "Escape",
              bubbles: true,
              ...composition,
            });
            expect(await pane.isVisible()).toBe(true);
            expect(await input.inputValue()).toBe("appts");
          }
          await input.press("ArrowDown");
          expect(
            await pane
              .locator('.explorer-result[aria-selected="true"]')
              .count(),
          ).toBe(1);
          await input.press("ArrowUp");
          if (width === 1280) {
            const paths = await pane
              .locator(".explorer-result")
              .evaluateAll((nodes) =>
                nodes.map((node) => node.getAttribute("data-path")),
              );
            const before = requests.length;
            await pane.locator(".explorer-result").first().focus();
            await page.keyboard.press("j");
            expect(
              await pane.locator(".pane-item-cursor").getAttribute("data-path"),
            ).toBe(paths[1]);
            expect(
              await pane
                .locator('.explorer-result[aria-selected="true"]')
                .getAttribute("data-path"),
            ).toBe(paths[1]);
            await page.keyboard.press("k");
            expect(
              await pane.locator(".pane-item-cursor").getAttribute("data-path"),
            ).toBe(paths[0]);
            await page.keyboard.press("y");
            await pane.getByText("Path copied.", { exact: true }).waitFor();
            expect(
              await page.evaluate(() =>
                (globalThis as any).navigator.clipboard.readText(),
              ),
            ).toBe(paths[0]);
            expect(requests).toHaveLength(before);
            expect(await pane.locator(".explorer-source").count()).toBe(0);
            await page.keyboard.press("h");
            expect(await input.inputValue()).toBe("");
            await page.keyboard.press("/");
            await input.fill("appts");
            await pane
              .locator(".explorer-result", { hasText: "src/application.ts" })
              .waitFor();
          }
          await screenshot(page, `explorer/${width}-search`);
          const selected = await input.getAttribute("aria-activedescendant");
          const selectedPath = selected
            ? await tree.locator(`#${selected}`).getAttribute("data-path")
            : "src/application.ts";
          await input.press("Enter");
          pane = fileFor(selectedPath!);
          await pane.locator(".explorer-source").waitFor();
          if (width === 1280)
            await page.locator(".dv-tab", { hasText: "Explorer" }).click();
          else
            await pane
              .locator(".explorer-filebar")
              .getByRole("button", { name: "Back to files", exact: true })
              .click();
          pane = tree;
          await pane
            .getByRole("combobox", { name: "Search files" })
            .press("Escape");
          expect(
            await pane
              .getByRole("combobox", { name: "Search files" })
              .inputValue(),
          ).toBe("");
          await pane
            .locator(".explorer-row", { hasText: "application.ts" })
            .waitFor();
          const complexPane = fileFor(complexPath);
          await expectHtmlSourceFallback(
            complexPane,
            complexPane.locator(".explorer-source"),
            complex,
            () =>
              tree.locator(`.explorer-row[data-path="${complexPath}"]`).click(),
          );
          if (width === 1280)
            await page
              .getByRole("button", {
                name: "Close z-complex.html",
                exact: true,
              })
              .click();
          else
            await complexPane
              .locator(".explorer-filebar")
              .getByRole("button", { name: "Back to files", exact: true })
              .click();
          hints.expectQuiet();
          await tree
            .locator('.explorer-row[data-path="src/page.html"]')
            .click();
          pane = fileFor("src/page.html");
          const htmlCode = pane.locator(".explorer-source");
          const rendered = pane.frameLocator(".explorer-html-preview iframe");
          await rendered.getByText("End of file", { exact: true }).waitFor();
          const { source: sourceMode, preview: previewMode } = htmlModes(pane);
          await browserExpect(previewMode).toHaveAttribute(
            "aria-pressed",
            "true",
          );
          if (width === 412) {
            await expectPhoneTapArea(sourceMode);
            await expectPhoneTapArea(previewMode);
          }
          await sourceMode.click();
          await htmlCode.waitFor();
          expect(await htmlCode.textContent()).toBe(htmlSource);
          await browserExpect(sourceMode).toHaveAttribute(
            "aria-pressed",
            "true",
          );
          expect(
            await pane.locator(".explorer-html-preview iframe").count(),
          ).toBe(0);
          await dispatchArtifactSelection(
            page,
            width === 412 ? "touch" : "mouse",
            "Explorer HTML preview",
            pane.locator(".report-doc"),
          );
          const htmlNote = "Keep this heading.";
          await popover.locator("textarea").fill(htmlNote);
          await popover
            .getByRole("button", { name: "Comment", exact: true })
            .click();
          await pane.locator(".report-comment").waitFor();
          expect(
            await pane.locator(".report-comment textarea").inputValue(),
          ).toBe(htmlNote);
          const sourceNode = await htmlCode.elementHandle();
          const beforeToggle = requests.length;
          await previewMode.click();
          const frame = pane.locator(".explorer-html-preview iframe");
          await rendered
            .getByRole("heading", {
              name: "Explorer HTML preview",
              exact: true,
            })
            .waitFor();
          await expectInlineSeries(rendered);
          const summary = rendered.getByText("Chart data prepared");
          await browserExpect(summary).toHaveAttribute(
            "data-parent",
            "blocked",
          );
          await browserExpect(
            rendered.locator("link[rel=preconnect]"),
          ).toHaveCount(0);
          await browserExpect(
            rendered.getByTitle("Nested preview"),
          ).toHaveAttribute("src", `${probe}frame.html`);
          await boundary.submitForm(rendered);
          expect(await frame.getAttribute("sandbox")).toBe("allow-scripts");
          expect(await frame.getAttribute("referrerpolicy")).toBe(
            "no-referrer",
          );
          expect(
            await frame.evaluate(
              (element) =>
                "contentDocument" in element &&
                element.contentDocument === null,
            ),
          ).toBe(true);
          boundary.expectNoRequests();
          expect(await htmlCode.isVisible()).toBe(false);
          expect(await pane.locator(".report-comment").isVisible()).toBe(false);
          expect(requests).toHaveLength(beforeToggle);
          const beforeHtmlReopen = requests.length;
          await previewMode.focus();
          await page.keyboard.press("Escape");
          await pane.waitFor({ state: "detached" });
          await openExplorer(page, width);
          if (width === 1280)
            await tree
              .locator('.explorer-row[data-path="src/page.html"]')
              .click();
          await rendered
            .getByRole("heading", {
              name: "Explorer HTML preview",
              exact: true,
            })
            .scrollIntoViewIfNeeded();
          await screenshot(page, `explorer/${width}-html-preview`);
          const afterReopen = requests.length;
          expect(requests.slice(beforeHtmlReopen, afterReopen)).toEqual(
            width === 1280
              ? [
                  `${base}api/conversations/${fixture.agent}/tree/file?path=${encodeURIComponent("src/page.html")}`,
                ]
              : [],
          );
          await sourceMode.click();
          await pane.locator(".report-comment").waitFor();
          expect(await sourceNode!.evaluate((node) => node.isConnected)).toBe(
            true,
          );
          expect(await htmlCode.textContent()).toBe(htmlSource);
          expect(await pane.locator("mark.report-cmark").textContent()).toBe(
            "Explorer HTML preview",
          );
          expect(
            await pane.locator(".report-comment textarea").inputValue(),
          ).toBe(htmlNote);
          expect(requests).toHaveLength(afterReopen);
          await pane.locator(".report-comment").scrollIntoViewIfNeeded();
          await screenshot(page, `explorer/${width}-html-source-comments`);
          if (width === 1280) {
            await page
              .locator(".dv-tab", { hasText: "page.html" })
              .getByRole("button", { name: "Close page.html", exact: true })
              .click();
            await pane.waitFor({ state: "detached" });
            const notes = await tree
              .locator('.explorer-row[data-path^="notes-"]')
              .evaluateAll((nodes) =>
                nodes.map((node) => node.getAttribute("data-path")!),
              );
            const slots = 8 - (await page.locator(".file-tab").count());
            expect(slots).toBeGreaterThan(0);
            expect(notes.length).toBeGreaterThan(slots);
            for (const path of notes.slice(0, slots)) {
              await tree.locator(`.explorer-row[data-path="${path}"]`).click();
              const preview = fileFor(path).locator(".explorer-source");
              await preview.waitFor();
              expect(await preview.textContent()).toBe(
                await readFile(join(root, path), "utf8"),
              );
            }
            expect(await page.locator(".file-tab").count()).toBe(8);
            await tree
              .locator(`.explorer-row[data-path="${notes[slots]}"]`)
              .click();
            await tree
              .getByText("Close a file tab before opening another.", {
                exact: true,
              })
              .waitFor();
            expect(await page.locator(".file-tab").count()).toBe(8);
            for (const path of notes.slice(0, slots)) {
              const tab = page.locator(".dv-tab", { hasText: path });
              await tab.hover();
              await tab
                .getByRole("button", { name: `Close ${path}`, exact: true })
                .click();
              await tab.waitFor({ state: "detached" });
            }
            await page.locator('.dv-tab[data-dock-panel="chat"]').click();
          } else {
            await pane
              .locator(".explorer-filebar")
              .getByRole("button", { name: "Back to files", exact: true })
              .click();
          }
          pane = tree;
          if (width === 412) {
            await pane
              .getByRole("button", { name: "Close Explorer", exact: true })
              .click();
            await pane.waitFor({ state: "hidden" });
          }
          boundary.expectNoRequests();
          boundary.expectDenials();
          hints.expectQuiet();
        } finally {
          await context.close();
        }
      }
    } finally {
      retire(temporary, join(tmpdir(), ".trash"));
    }
  },
  // Regression: #3713 use focusable figures and stable touch targets; #3705 preview and edit Markdown.
  async function test_explorer_markdown_previews_and_edits(browser, base) {
    const root = await mkdtemp(join(tmpdir(), "browser-explorer-markdown-"));
    try {
      const path = "docs/guide.md";
      const title = "Workspace guide";
      const text = `# ${title}\n\n**Results** from the sample run. [Run notes](summary.md)\n\n<!--\n${"Sample run notes.\n".repeat(950)}-->\n\n![Sample chart](chart.svg)\n`;
      await mkdir(join(root, "docs"));
      await writeFile(join(root, "docs/summary.md"), "# Run summary\n");
      const svg = (fill: string) =>
        `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect width="40" height="40" fill="${fill}"/></svg>`;
      await writeFile(join(root, "docs/zeta.svg"), svg("#77c9b6"));
      await writeFile(join(root, "top.svg"), svg("#1b435a"));
      await writeFile(join(root, "docs/huge.png"), "");
      await truncate(join(root, "docs/huge.png"), 30 * 1024 * 1024);
      await writeFile(
        join(root, "docs/chart.svg"),
        `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="120" viewBox="0 0 320 120"><rect width="320" height="120" rx="8" fill="#1b435a"/><path d="M20 94h280" stroke="#b5d5e7"/><path d="M36 94V72h44v22m24 0V58h44v36m24 0V45h44v49m24 0V26h44v68" fill="#77c9b6"/></svg>`,
      );
      for (const width of [1280, 390]) {
        const phone = width === 390;
        await writeFile(join(root, path), text);
        const { agent } = await postFixture(base, "seed-file-edit", {
          agent: `explorer-markdown-${width}`,
          workdir: root,
        });
        const { context, page } = await openPage(browser, {
          viewport: { width, height: 915 },
          touch: phone,
        });
        try {
          await page.goto(`${base}#agent=${agent}`);
          await openExplorer(page, width);
          const activate = (control: ReturnType<typeof page.locator>) =>
            phone ? control.tap() : control.click();
          const tree = page.locator('.pane-col[data-pane="explorer"]');
          const row = (name: string) =>
            tree.locator(`.explorer-row[data-path="${name}"]`);
          const file = (name: string) =>
            phone
              ? tree
              : page.locator(".pane-col.file-tab", {
                  has: page.locator(".explorer-filename", { hasText: name }),
                });
          await activate(row("docs"));
          const viewer = page.locator(".image-view");
          const shown = viewer.locator("img.files-image");
          await activate(row("docs/chart.svg"));
          await browserExpect(shown).toHaveAttribute("alt", "chart.svg");
          await browserExpect(viewer.locator(".files-position")).toHaveText(
            "1 of 3",
          );
          await screenshot(page, `explorer/${width}-folder-image`);
          await activate(viewer.getByRole("button", { name: "Next image" }));
          await browserExpect(viewer).toContainText(
            "Too large to preview (30 MB; the limit is 25 MB)",
          );
          await browserExpect(viewer).not.toContainText("/api/");
          await browserExpect(
            viewer
              .getByRole("link", { name: /Download/ })
              .or(viewer.getByRole("button", { name: /Download/ })),
          ).toBeEnabled();
          await activate(viewer.getByRole("button", { name: "Next image" }));
          await browserExpect(shown).toHaveAttribute("alt", "zeta.svg");
          await page.keyboard.press("Escape");
          await viewer.waitFor({ state: "detached" });
          await browserExpect(row("docs/zeta.svg")).toBeFocused();
          expect(await page.locator(".pane-col.file-tab").count()).toBe(0);
          await activate(row(path));
          const guide = file(path);
          const heading = guide.getByRole("heading", {
            name: title,
            exact: true,
          });
          await browserExpect(heading).toBeVisible();
          const image = guide.getByRole("button", {
            name: "Open image: Sample chart",
            exact: true,
          });
          await browserExpect(image).toBeVisible();
          await browserExpect(image).toHaveAttribute("src", /\/path-image\?/);
          if (phone) await image.tap();
          else {
            await image.click();
            expect(await viewer.count()).toBe(0);
            await image.dblclick();
          }
          const original = viewer.locator("img.files-image");
          await browserExpect(original).toHaveAttribute("alt", "chart.svg");
          await original.evaluate((node) =>
            (node as HTMLImageElement).decode(),
          );
          await screenshot(page, `explorer/${width}-markdown-figure`);
          await page.keyboard.press("Escape");
          await viewer.waitFor({ state: "detached" });
          await browserExpect(
            guide.getByText("Run notes", { exact: true }),
          ).toBeVisible();
          await browserExpect(
            guide.getByRole("link", { name: "Run notes" }),
          ).toHaveCount(0);
          const modes = guide.getByRole("group", { name: "Markdown view" });
          const source = modes.getByRole("button", { name: "Source" });
          const preview = modes.getByRole("button", { name: "Preview" });
          await browserExpect(preview).toHaveAttribute("aria-pressed", "true");
          if (phone) {
            await expectHitCorners(source);
            await expectHitCorners(preview);
            await expectHitCorners(
              guide.getByRole("button", { name: "Back to files" }),
            );
            await expectHitCorners(
              guide.getByRole("link", { name: "Download file" }),
            );
            await expectCompactHeader(guide, ".explorer-markdown h1");
          }
          await screenshot(page, `${width}-markdown-preview`);
          const code = guide.locator(".explorer-source code");
          await activate(source);
          await browserExpect(source).toHaveAttribute("aria-pressed", "true");
          await browserExpect(heading).toBeHidden();
          expect(await code.textContent()).toBe(text);
          if (!phone) {
            const comment = "Explain the sample run";
            await dispatchArtifactSelection(
              page,
              "mouse",
              title,
              guide.locator(".explorer-source"),
            );
            const draft = page.locator(".report-comment-popover:not([hidden])");
            await draft.locator("textarea").fill(comment);
            await draft
              .getByRole("button", { name: "Comment", exact: true })
              .click();
            await guide.locator(".report-comment").waitFor();
            await activate(preview);
            await image.focus();
            await browserExpect(image).toBeFocused();
            await page.keyboard.press("Control+Enter");
            expect(await viewer.count()).toBe(0);
            await page.keyboard.press("Enter");
            await viewer.waitFor();
            await page.keyboard.press("Escape");
            await viewer.waitFor({ state: "detached" });
            await browserExpect(image).toBeFocused();
            await activate(source);
            await browserExpect(
              guide.locator(".report-comment-input"),
            ).toHaveValue(comment);
            await guide.locator(".report-comment-del").click();
          }

          const files = tree.getByRole("button", {
            name: "Back to files",
            exact: true,
          });
          if (phone) await activate(files);
          else await openExplorer(page, width);
          await activate(row("docs/summary.md"));
          await browserExpect(
            file("docs/summary.md").getByRole("heading", {
              name: "Run summary",
            }),
          ).toBeVisible();
          if (phone) {
            await activate(files);
            await activate(row(path));
            await browserExpect(heading).toBeVisible();
            await browserExpect(preview).toHaveAttribute(
              "aria-pressed",
              "true",
            );
          } else {
            await page
              .getByRole("tab", { name: "guide.md", exact: true })
              .click();
            await browserExpect(source).toHaveAttribute("aria-pressed", "true");
            await activate(preview);
            await browserExpect(heading).toBeVisible();
          }
          await activate(
            guide.getByRole("button", { name: "Edit", exact: true }),
          );
          const editor = guide.getByRole("textbox", { name: "File text" });
          await browserExpect(editor).toHaveValue(text);
          if (phone) await expectCompactHeader(guide, ".explorer-editor");
          await screenshot(page, `${width}-markdown-edit`);
          const edited = text.replace(title, "Updated workspace guide");
          await editor.fill(edited);
          await activate(
            guide.getByRole("button", { name: "Save", exact: true }),
          );
          await browserExpect(
            guide.getByText("Saved.", { exact: true }),
          ).toBeVisible();
          expect(await readFile(join(root, path), "utf8")).toBe(edited);
          if (phone) await activate(preview);
          else await preview.press("Enter");
          await browserExpect(
            guide.getByRole("heading", { name: "Updated workspace guide" }),
          ).toBeVisible();
          if (!phone) await browserExpect(preview).toBeFocused();
          if (phone)
            await activate(
              tree.getByRole("button", { name: "Close Explorer", exact: true }),
            );
          else
            await page.getByRole("tab", { name: "Chat", exact: true }).click();
          await browserExpect(
            page
              .locator("#messages .msg.assistant")
              .filter({ hasText: "Acknowledged." }),
          ).toBeVisible();
        } finally {
          await context.close();
        }
      }
    } finally {
      retire(root, join(tmpdir(), ".trash"));
    }
  },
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
      await page.keyboard.type("alpha");
      await pane
        .locator('.explorer-result[data-path="alpha-two.ts"]')
        .waitFor();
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
  // Regression: #3195 copy the opened file's folder, not an older tree root.
  async function test_explorer_copy_uses_opened_working_folder(browser, base) {
    const { context, page } = await openPage(browser, {
      viewport: { width: 1280, height: 915 },
      permissions: ["clipboard-read", "clipboard-write"],
    });
    const roots = new Set<string>();
    try {
      const first = await postFixture(base, "seed-changes-base");
      await page.goto(`${base}#agent=${first.cid}`, {
        waitUntil: "domcontentloaded",
      });
      await openExplorer(page, 1280);
      const pane = page.locator('.pane-col[data-pane="explorer"]');
      await page.waitForFunction(() =>
        (globalThis as any).document
          .querySelector(".explorer-root")
          ?.getAttribute("title"),
      );
      const firstRoot = (await pane
        .locator(".explorer-root")
        .getAttribute("title"))!;
      expect(firstRoot).toMatch(/\/(?:changes-base|pi-seed-cwd)-[^/]+$/);
      roots.add(firstRoot);
      await writeFile(join(firstRoot, "a.txt"), "First working folder\n");
      await pane
        .getByRole("button", { name: "Refresh working folder" })
        .click();
      const row = pane.locator('.explorer-row[data-path="a.txt"]');
      await row.waitFor();
      await postFixture(base, "seed-changes-base");
      const listing = await page.request.get(
        `${base}api/conversations/${first.cid}/tree`,
      );
      expect(listing.ok()).toBeTrue();
      const secondRoot: string = (await listing.json()).root;
      expect(secondRoot).toMatch(/\/(?:changes-base|pi-seed-cwd)-[^/]+$/);
      expect(secondRoot).not.toBe(firstRoot);
      roots.add(secondRoot);
      await writeFile(join(secondRoot, "a.txt"), "Second working folder\n");
      expect(await pane.locator(".explorer-root").getAttribute("title")).toBe(
        firstRoot,
      );
      await row.focus();
      await page.keyboard.press("l");
      const file = page.locator(".pane-col.file-tab");
      await file
        .locator(".explorer-source", { hasText: "Second working folder" })
        .waitFor();
      await page.keyboard.press("y");
      await file.getByText("Path copied.", { exact: true }).waitFor();
      expect(
        await page.evaluate(() =>
          (globalThis as any).navigator.clipboard.readText(),
        ),
      ).toBe(`${secondRoot}/a.txt`);
    } finally {
      await context.close();
      for (const root of roots) retire(root, join(dirname(root), ".trash"));
    }
  },
];
if (import.meta.main) await runBrowserTests([["explorer", tests]]);
