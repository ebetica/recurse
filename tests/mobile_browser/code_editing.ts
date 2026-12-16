import { expect } from "bun:test";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect as browserExpect } from "playwright/test";
import { openExplorer } from "./explorer_support";
import { postFixture, screenshot, type BrowserTest } from "./harness";
import { expectHitCorners } from "./page_checks";

// Feature: #4154 Verify Explorer saves edits made with desktop shortcuts and phone controls.
const test_code_editing: BrowserTest = async (browser, base, data) => {
  const root = await mkdtemp(join(data, "data", "editor-"));
  const workdir = join(root, "client");
  await mkdir(join(workdir, "src", "components"), { recursive: true });
  const path = join(workdir, "src", "components", "Schedule.tsx");
  const source = `import { useState } from "react";

const heading = "This week";
const limit = 5;

interface Event {
  title: string;
  time: string;
  venue: string;
}

export function Schedule({ events }: { events: Event[] }) {
  const [expanded, setExpanded] = useState(false);
  const visible = expanded ? events : events.slice(0, limit);

  return (
    <section aria-label={heading}>
      <h2>{heading}</h2>
      <ol>
        {visible.map(({ title, time, venue }) => (
          <li key={title}>
            <time>{time}</time>
            <strong>{title}</strong>
            <span>{venue}</span>
          </li>
        ))}
      </ol>
      <button onClick={() => setExpanded(!expanded)}>
        {expanded ? "Show less" : "Show all events"}
      </button>
    </section>
  );
}

export const events = [
${Array.from({ length: 35 }, (_, i) => `  { title: "Session ${i + 1}", time: "10:00", venue: "Main hall" },`).join("\n")}
];
`;
  for (const width of [1280, 1920, 412]) {
    const mobile = width === 412;
    await writeFile(path, source);
    const { agent } = await postFixture(base, "seed-file-edit", {
      agent: `code-edit-${width}`,
      workdir,
    });
    const page = await browser.newPage({
      viewport: { width, height: mobile ? 915 : 980 },
      isMobile: mobile,
      hasTouch: mobile,
    });
    try {
      await page.request.post(`${base}api/settings/theme`, {
        data: { theme: "Tokyo Night", appearance: "system" },
      });
      await page.goto(`${base}#agent=${agent}`);
      await openExplorer(page, width);
      if (mobile) {
        await page.locator("#explorer-search").fill("Schedule.tsx");
        await page
          .locator('.explorer-result[data-path="src/components/Schedule.tsx"]')
          .tap();
      } else
        for (const path of [
          "src",
          "src/components",
          "src/components/Schedule.tsx",
        ])
          await page.locator(`.explorer-row[data-path="${path}"]`).click();
      const editor = page.getByRole("textbox", { name: "File text" });
      await editor.locator(".hljs-keyword").first().waitFor();
      const status = page.locator(".code-status");
      const bar = page.locator(".explorer-filebar");
      const find = bar.getByRole("button", { name: "Find", exact: true });
      const save = bar.getByRole("button", { name: "Save", exact: true });
      for (const colorScheme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme });
        await screenshot(page, `code/${width}-${colorScheme}`);
      }
      if (mobile) {
        await browserExpect(status).toContainText("TypeScript React");
        await browserExpect(status).toContainText("Spaces: 2");
        const folders = page.getByRole("navigation", {
          name: "Containing folders",
        });
        for (const control of await folders.getByRole("button").all())
          await expectHitCorners(control);
        const position = status.getByRole("button", { name: "Ln 1, Col 1" });
        await expectHitCorners(status.getByRole("button", { name: "Diff" }));
        await expectHitCorners(position);
        await browserExpect(
          editor.locator(".cm-indent-markers").first(),
        ).toBeVisible();
        const wrapped = editor
          .locator(".cm-line")
          .filter({ hasText: "const visible =" });
        expect(
          await wrapped.evaluate((line) => {
            const range = document.createRange();
            range.selectNodeContents(line);
            const rects = [...range.getClientRects()];
            const next = rects.find((r) => r.top > rects[0]!.bottom);
            const keyword = line.querySelector(".hljs-keyword")!;
            return (
              next &&
              Math.abs(next.left - keyword.getBoundingClientRect().left) < 1
            );
          }),
        ).toBe(true);
        const fold = page.locator('.cm-foldGutter [title="Fold line"]').first();
        await expectHitCorners(fold);
        await fold.tap();
        const unfold = page
          .locator('.cm-foldGutter [title="Unfold line"]:visible')
          .first();
        await expectHitCorners(unfold);
        await unfold.tap();
        await position.tap();
        const go = page.locator(".cm-goto-line");
        for (const control of await go.locator("button, input").all())
          await expectHitCorners(control);
        await go.locator("input").fill("4");
        await go.getByRole("button", { name: "go", exact: true }).tap();
        await browserExpect(status).toContainText("Ln 4, Col 1");
        await expectHitCorners(find);
        await find.tap();
        const panel = page.locator(".code-search");
        await browserExpect(panel.getByLabel("Replace")).toBeHidden();
        for (const target of await panel
          .locator("input:visible,button:visible")
          .all())
          await expectHitCorners(target);
        await panel.getByLabel("Find").fill("Main hall");
        await panel.getByRole("button", { name: "Next" }).tap();
        await browserExpect
          .poll(() =>
            page.locator(".cm-scroller").evaluate((el) => el.scrollTop),
          )
          .toBeGreaterThan(0);
        await panel.getByRole("button", { name: "Close" }).tap();
        await editor
          .locator(".cm-line")
          .filter({ hasText: 'Session 1"' })
          .tap();
        await browserExpect(editor).toBeFocused();
        await page.keyboard.press("Control+End");
        await page.keyboard.type(" ");
        await browserExpect(save).toBeEnabled();
        await expectHitCorners(save);
        await expectHitCorners(bar.getByRole("button", { name: "Cancel" }));
        await save.tap();
        await page.getByText("Saved.", { exact: true }).waitFor();
        expect(await readFile(path, "utf8")).toBe(source + " ");
        await folders.getByRole("button", { name: "components" }).tap();
        await browserExpect(
          page.locator('.explorer-row[data-path="src/components"]'),
        ).toBeVisible();
        continue;
      }
      await browserExpect(status).toContainText("TypeScript React");
      await browserExpect(status).toContainText("Spaces: 2");
      await editor.press("Control+g");
      const line = page.locator(".cm-goto-line input");
      await line.fill("4");
      await line.press("Enter");
      await browserExpect(status).toContainText("Ln 4, Col 1");
      await page.keyboard.press("Alt+ArrowUp");
      await page.keyboard.press("Shift+Alt+ArrowDown");
      await page.keyboard.press("Control+/");
      await page.keyboard.press("Home");
      await page.keyboard.press("Control+g");
      await line.fill("3:7");
      await line.press("Enter");
      await browserExpect(status).toContainText("Ln 3, Col 8");
      await page.keyboard.press("Control+d");
      await page.keyboard.press("Control+d");
      await page.keyboard.type("count");
      await page.keyboard.press("Control+f");
      const panel = page.locator(".code-search");
      await panel.getByLabel("Find").fill("This week");
      await panel.getByLabel("Replace").fill("Today");
      await panel.getByRole("button", { name: "Replace all" }).click();
      await panel.getByRole("button", { name: "Close" }).click();
      await editor.press("Control+s");
      await page.getByText("Saved.", { exact: true }).waitFor();
      expect(await readFile(path, "utf8")).toBe(
        source.replace(
          'const heading = "This week";\nconst limit = 5;',
          'const count = 5;\n// const count = 5;\nconst heading = "Today";',
        ),
      );
      if (width === 1280) {
        const extra = "// additional entry\n".repeat(900);
        const saved = await readFile(path, "utf8");
        const ready = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const route = (url: URL) => url.pathname.endsWith("/tree/file");
        await page.route(
          route,
          async (request) => {
            const response = await request.fetch();
            ready.resolve();
            await release.promise;
            await request.fulfill({ response });
          },
          { times: 1 },
        );
        try {
          await editor.press("Control+End");
          await page
            .context()
            .grantPermissions(["clipboard-write", "clipboard-read"]);
          await page.evaluate(
            (text) => navigator.clipboard.writeText(text),
            extra,
          );
          await editor.press("Control+v");
          await save.click();
          await ready.promise;
          await bar.getByRole("button", { name: "Cancel" }).click();
          await page
            .getByRole("button", { name: "Discard", exact: true })
            .click();
          await browserExpect(editor).toBeEditable();
          expect(await readFile(path, "utf8")).toBe(saved + extra);
        } finally {
          release.resolve();
        }
        await browserExpect(
          bar.getByRole("button", { name: "Saving…" }),
        ).toHaveCount(0);
        await editor.press("Control+End");
        await page.keyboard.type("done");
        await save.click();
        await page.getByText("Saved.", { exact: true }).waitFor();
        expect(await readFile(path, "utf8")).toBe(saved + extra + "done");
      }
      await page
        .locator(".code-path")
        .getByRole("button", { name: "components" })
        .click();
      await browserExpect(
        page.locator('.explorer-row[data-path="src/components"]'),
      ).toBeFocused();
    } finally {
      await page.close();
    }
  }
};

export { test_code_editing as codeEditing };
