import { expect } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Locator, Page } from "playwright";
import { expect as browserExpect } from "playwright/test";
import { waitForPaneTransition } from "./pane_layout";
import { complexHtml } from "./fixtures/html_preview";
import { checkedTap, expectHitCorners } from "./page_checks";
import { dispatchArtifactSelection } from "./artifact_support";
import { screenshot } from "./harness";

export async function checkMarkdownComments(
  guide: Locator,
  image: Locator,
  viewer: Locator,
  phone: boolean,
  agent: string,
  path: string,
  version: string,
) {
  const page = guide.page();
  const source = guide.getByRole("button", { name: "Source", exact: true });
  const preview = guide.getByRole("button", { name: "Formatted", exact: true });
  const header = guide.locator(".explorer-filename");
  await browserExpect(header).toHaveAccessibleName(path);
  await browserExpect(header.locator(".explorer-folder")).toBeHidden();
  await browserExpect(header.locator(".explorer-name")).toHaveText("guide.md");
  await header.press("Enter");
  await browserExpect(header.locator(".explorer-folder")).toBeVisible();
  await header.press("Enter");
  const activate = (button: Locator) => (phone ? button.tap() : button.click());
  const root = guide.locator(".report-doc:visible");
  const card = guide.locator(".report-comment-input");
  const stage = async (quote: string, note: string) => {
    await browserExpect(root).toBeVisible();
    if (phone) await dispatchArtifactSelection(page, "touch", quote, root);
    else {
      const block = root.locator("td, h1, p").filter({ hasText: quote });
      await block.scrollIntoViewIfNeeded();
      const [start, end] = await block.evaluate((element, quote) => {
        const range = document.createRange();
        const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
        let left = quote.length;
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          if (left === quote.length) range.setStart(node, 0);
          if (left <= node.textContent!.length) {
            range.setEnd(node, left);
            break;
          }
          left -= node.textContent!.length;
        }
        const rects = [...range.getClientRects()];
        const first = rects[0]!;
        const last = rects.at(-1)!;
        return [
          { x: first.left + 1, y: first.top + first.height / 2 },
          { x: last.right - 1, y: last.top + last.height / 2 },
        ] as const;
      }, quote);
      await page.mouse.move(start.x, start.y);
      await page.mouse.down();
      await page.mouse.move(end.x, end.y, { steps: 10 });
      await page.mouse.up();
    }
    const draft = page.locator(".report-comment-popover:not([hidden])");
    await draft.locator("textarea").fill(note);
    await activate(draft.getByRole("button", { name: "Comment", exact: true }));
    await browserExpect(card).toHaveValue(note);
  };
  const headingNote = "Explain the sample run";
  const previewNote = "Review these results. Reply only Preview received";
  const edit = guide.getByRole("button", { name: "Edit", exact: true });
  const done = guide.getByRole("button", { name: "Done", exact: true });
  await activate(preview);
  await activate(done);
  await stage("Shoreline", "Check this count");
  await browserExpect(root.locator("td mark.report-cmark")).toHaveText(
    "Shoreline",
  );
  await activate(guide.locator(".report-comment-del"));
  await stage("Workspace guide", headingNote);
  await browserExpect(root.locator("mark.report-cmark")).toHaveText(
    "Workspace guide",
  );
  await activate(edit);
  await browserExpect(card).toHaveValue(headingNote);
  await activate(guide.locator(".report-comment-del"));
  await activate(done);
  await stage("Results from the sample run.", previewNote);
  const body = await guide.locator(".pane-body").elementHandle();
  await header.press("Escape");
  await guide.waitFor({ state: "detached" });
  await openExplorer(page, phone ? 412 : 1280);
  if (!phone)
    await page.locator('.explorer-row[data-path="docs/guide.md"]').click();
  await browserExpect(card).toHaveValue(previewNote);
  expect(
    await guide
      .locator(".pane-body")
      .evaluate((node, saved) => node === saved, body),
  ).toBeTrue();
  await activate(edit);
  await activate(source);
  await browserExpect(
    guide.locator(".explorer-source mark.report-cmark, .report-comment"),
  ).toHaveCount(0);
  const code = guide.locator(".cm-content");
  await activate(code);
  await page.keyboard.press("Control+Home");
  await page.keyboard.press("Shift+End");
  expect(await page.evaluate(() => window.getSelection()?.toString())).toBe(
    "# Workspace guide",
  );
  await browserExpect(page.locator("#report-selection-comment")).toBeHidden();
  await activate(preview);
  await browserExpect(card).toHaveValue(previewNote);
  await browserExpect(root.locator("strong mark")).toHaveText("Results");
  await browserExpect(root.locator("p > mark")).toHaveText(
    "from the sample run.",
  );
  if (!phone) {
    await image.focus();
    await browserExpect(image).toBeFocused();
    await page.keyboard.press("Control+Enter");
    expect(await viewer.count()).toBe(0);
    await browserExpect(card).toHaveValue(previewNote);
    await page.keyboard.press("Enter");
    const fullscreen = page.locator(".pane-col.fullscreen .image-view");
    await browserExpect(fullscreen).toBeVisible();
    await page.keyboard.press("Escape");
    await browserExpect(fullscreen).toHaveCount(0);
    await browserExpect(viewer).toBeVisible();
    await page.keyboard.press("Escape");
    await viewer.waitFor({ state: "detached" });
    await browserExpect(image).toBeFocused();
    await browserExpect(image).toBeInViewport();
  }
  await screenshot(page, `explorer/${phone ? 412 : 1280}-markdown-comments`);
  const delivered = page.waitForRequest((request) =>
    request.url().endsWith(`/api/conversations/${agent}/deliver`),
  );
  const send = guide.getByRole("button", {
    name: "Submit comments",
    exact: true,
  });
  if (phone) await expectHitCorners(send);
  await activate(send);
  expect((await delivered).postDataJSON().content).toBe(
    `Comments on file "guide.md" (path: ${path}, version: ${version}, Markdown preview):\n\n> Results from the sample run.\n${previewNote}`,
  );
  await guide.waitFor({ state: "detached" });
  await openExplorer(page, phone ? 412 : 1280);
  if (phone) await page.locator('.explorer-row[data-path="docs"]').tap();
  await activate(page.locator('.explorer-row[data-path="docs/guide.md"]'));
  await activate(edit);
  await activate(source);
}

export async function openExplorer(page: Page, width: number): Promise<void> {
  const selector = '.pane-col[data-pane="explorer"]';
  if (!(await page.locator(selector).isVisible())) {
    if (width <= 700) {
      await checkedTap(page.locator("#pane-fab"));
      await page.locator('#pane-menu [data-pane="explorer"]').tap();
    } else await page.locator('.rail-btn[data-pane="explorer"]').click();
  }
  await waitForPaneTransition(page, selector);
}

export async function explorerRow(
  pane: Locator,
  path: string,
): Promise<Locator> {
  const row = pane.locator(`.explorer-row[data-path="${path}"]`);
  const rows = pane.locator(".explorer-row");
  await rows.first().waitFor();
  while (!(await row.count())) {
    const shown = await rows.count();
    await pane
      .getByRole("button", { name: "Show more", exact: true })
      .first()
      .click();
    await browserExpect(rows).not.toHaveCount(shown);
  }
  return row;
}

export async function seedExplorerWorkspace(
  temporary: string,
  probe: string,
  hintOrigin: string,
) {
  const root = join(temporary, "workspace".repeat(15), "workspace".repeat(15));
  await mkdir(join(root, "src"), { recursive: true });
  expect(root.length).toBeGreaterThan(256);
  await writeFile(join(root, ".gitignore"), "node_modules/\n");
  const source =
    "export function application() {\n  return 'Read-only file preview';\n}\n".repeat(
      4300,
    );
  await writeFile(join(root, "src", "application.ts"), source);
  const htmlSource = `<!doctype html><html><head>
<link rel="preconnect" href="${hintOrigin}">
<style>h1 { color: #156fa1; } #series { display: flex; gap: 1em; }</style></head><body>
<h1>Explorer HTML preview</h1>
<div id="series"><div>Revenue</div><div>Costs</div></div>
<p id="summary">Offline file content</p>
<img src="${probe}image.png">
<iframe title="Nested preview" src="${probe}frame.html"></iframe>
<form action="${probe}form"><button type="submit">Submit fixture</button></form>
<script>
const summary = document.getElementById('summary');
summary.textContent = 'Chart data prepared';
try { summary.dataset.parent = parent.document.title; }
catch { summary.dataset.parent = 'blocked'; }
document.forms[0].querySelector('button').onclick = () => { summary.dataset.formAttempt = 'done'; };
</script>
${`<!-- ${"Complete file, not only its first chunk. ".repeat(430)} -->`}
<p>End of file</p></body></html>`;
  const htmlPath = join(root, "src", "page.html");
  await writeFile(htmlPath, htmlSource);
  const complexPath = "src/z-complex.html";
  const complex = complexHtml(hintOrigin);
  await writeFile(join(root, complexPath), complex);
  const pickedPath = "src/pick `quoted`.ts";
  await writeFile(join(root, pickedPath), "export const picked = true;\n");
  await writeFile(
    join(root, "src", "😀app-types.ts"),
    "export type Application = { name: string };\n",
  );
  await writeFile(join(root, ".env"), "fixture only\n");
  await mkdir(join(root, "node_modules"));
  await writeFile(
    join(root, "node_modules", "application-ignored.ts"),
    "ignored\n",
  );
  await Promise.all(
    Array.from({ length: 70 }, (_, i) =>
      writeFile(join(root, `notes-${i}.txt`), `Note ${i}\n`),
    ),
  );
  const otherRoot = join(root, "other");
  await mkdir(otherRoot);
  await writeFile(join(otherRoot, "only-here.txt"), "Other conversation\n");
  expect(
    await Bun.spawn(["git", "init", "-q", root], {
      stdout: "ignore",
      stderr: "ignore",
    }).exited,
  ).toBe(0);
  return {
    root,
    otherRoot,
    pickedPath,
    source,
    htmlPath,
    htmlSource,
    complexPath,
    complex,
  };
}

export async function expectEditorBytes(editor: Locator, text: string) {
  const page = editor.page();
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await editor.press("Control+a");
  await editor.press("Control+c");
  await browserExpect
    .poll(() => page.evaluate("navigator.clipboard.readText()"))
    .toBe(text);
  await editor.press("Control+Home");
  await browserExpect(page.locator(".report-comment-popover")).toBeHidden();
}

export function editExplorerHtml(htmlSource: string): string {
  return htmlSource.replace(
    "<p>End of file",
    "<p>Changed between reads</p><p>End of file",
  );
}
