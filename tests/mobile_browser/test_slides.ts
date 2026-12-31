import { expect } from "playwright/test";
import { join } from "node:path";
import { create } from "../../src/extensions/plugins/artifacts";
import {
  commit,
  context,
  publishRef,
} from "../../src/extensions/plugins/artifacts/artifacts/store";
import {
  openPage,
  postFixture,
  rootAgentId,
  screenshot,
  type BrowserTest,
} from "./harness";
import { expectHitCorners } from "./page_checks";
import { surveyNotes, surveyNote } from "./document_links";

export const tests: BrowserTest[] = [
  // Feature: #4281 Keep plain Markdown markup identical to the Doc serializer.
  async function test_static_markup(browser) {
    const bundle = await Bun.build({
      entrypoints: [join(import.meta.dir, "markdown_render_entry.ts")],
      target: "browser",
    });
    if (!bundle.success) throw Error(bundle.logs.map(String).join("\n"));
    const page = await browser.newPage();
    try {
      const { chat, shared, plain, editor, images, literal, formatted } =
        await page.evaluate(
          async (source) => {
            const url = URL.createObjectURL(
              new Blob([source], { type: "text/javascript" }),
            );
            const { compare } = (await import(
              url
            )) as typeof import("./markdown_render_entry.js");
            return compare();
          },
          await bundle.outputs[0]!.text(),
        );
      expect(plain).toEqual(editor);
      expect(chat).toEqual([shared, shared, editor[2]]);
      await page.setContent(plain[3]!);
      expect(await page.locator("blockquote").innerText()).toBe(
        "Coast marsh & mud",
      );
      expect(shared).toContain(
        'title="A &amp; B" href="/files/report?a=1&amp;b=2"',
      );
      expect(shared).toContain('href="tel:+15551234567"');
      expect(shared).toContain(
        '<td align="left">Cove</td><td align="right"></td>',
      );
      expect(shared).not.toContain("excess");
      expect(images).toEqual([images[0], images[0], images[0]]);
      expect(images[0]).toContain(
        '<img src="coast.png" alt="Salt &amp; sand" title="North"> <img alt="A"> <img alt="B">',
      );
      expect(literal).toContain("&lt;div&gt;Raw &amp; untrusted&lt;/div&gt;");
      expect(literal).toContain("Inline &lt;u&gt;literal&lt;/u&gt;");
      expect(formatted).toContain("line<br>H<sub>2</sub>O <kbd>Tab</kbd>");
      expect(plain[0]).toContain("artifact-blocked-link");
      expect(plain[0]).toContain("data-math-placeholder");
      expect(plain[0]).toContain("doc-task");
      expect(plain[0]).toContain('id="fn-1"');
      expect(plain[1]).toContain("doc-toggle-summary");
      expect(plain[1]).toContain("<pre>&lt;div&gt;");
      expect(plain[1]).toContain("<div><hr></div>");
      expect(plain[1]).toContain("<u>x</u>");
      expect(plain[2]).toContain("Too complex to format");
    } finally {
      await page.close();
    }
  },
  // Regression: #4129 Older decks with wide, sparse tables expanded into unbounded cells before sanitization.
  async function test_legacy_slide_table(browser, base, data) {
    const ctx = context({
      artifactsDir: join(data, "data", "artifact_repos"),
      trashDir: join(data, "data", "trash"),
    });
    const owner = rootAgentId();
    const { id, repo_path: repo } = await create(ctx, {
      owner,
      title: "Older survey",
    });
    const text = `Site${"|Count".repeat(39)}\n---${"|---".repeat(39)}${"\nMarsh".repeat(30)}`;
    await Bun.write(
      join(repo, "slides.json"),
      JSON.stringify({
        format: "recurse-slides/1",
        theme: "paper",
        slides: [
          {
            id: "intro",
            layout: "title-body",
            elements: [
              { id: "title", type: "text", text: "# Survey" },
              { id: "table", type: "text", text },
            ],
          },
          {
            id: "copy",
            layout: "title-body",
            elements: [
              { id: "title", type: "text", text: "# Second survey" },
              {
                id: "summary",
                type: "text",
                text:
                  surveyNotes +
                  surveyNote +
                  "\nSite | Count\n--- | ---\nLake | 7",
                style: { size: 24 },
              },
            ],
          },
        ],
      }),
    );
    const sha = await commit(ctx, repo, "Historical survey");
    await publishRef(ctx, repo, sha!);
    const page = await browser.newPage();
    try {
      await page.goto(`${base}#agent=${owner}&artifact=${id}&view=artifact`);
      const stage = page.locator(".slide-stage");
      await expect(stage.locator("h1")).toHaveText("Survey");
      await expect(stage.locator("table")).toHaveCount(0);
      await expect(stage).toContainText(text);
      await page.getByRole("button", { name: "Next", exact: true }).click();
      await expect(stage.locator("h1")).toHaveText("Second survey");
      for (const width of [1280, 412]) {
        await page.setViewportSize({ width, height: 844 });
        await expect(stage).toContainText(
          "https://example.org/field and Survey log.",
        );
        await expect(stage).not.toContainText("[log]");
        await expect(stage).not.toContainText("https://example.org/log");
        await expect(stage.locator("sup")).toHaveText(["1", "1"]);
        await expect(stage).toContainText("1 Counts from the morning survey.");
        await expect(stage.locator("del")).toHaveText("Draft");
        await expect(stage.locator(".katex")).toHaveCount(2);
        await expect(stage.locator(".katex-display .katex")).toBeVisible();
        await expect(stage.locator("li")).toHaveText("Count nests");
        await expect(stage.locator("td").first()).toHaveText("Lake");
        await expect(stage).toContainText("Old log (link blocked)");
        await expect(stage.locator("a,input")).toHaveCount(0);
        await screenshot(page, `slide-parity-${width}`);
      }
    } finally {
      await page.close();
    }
  },
  // Regression: #4185 Slide actions covered a thumbnail’s lower-right tap target during pane navigation (#4129).
  async function test_slide_deck(browser, base) {
    const { agent, id, version } = await postFixture(base, "seed-slide-deck");
    expect(version).toBeTruthy();
    for (const width of [1280, 412]) {
      const touch = width === 412;
      const { page, context, errors } = await openPage(browser, {
        touch,
        viewport: { width, height: 840 },
        colorScheme: "light",
      });
      try {
        await page.request.post(`${base}api/settings/theme`, {
          data: {
            theme: "system",
            dark: "Tokyo Night",
            light: "Tokyo Night Day",
          },
        });
        await page.goto(`${base}#agent=${agent}`);
        await page
          .getByRole("link", { name: "Field notes", exact: true })
          .click();
        const stage = page.locator(".slide-stage");
        const button = (name: string) =>
          page.getByRole("button", { name, exact: true });
        const elements = stage.locator(".slide-element");
        async function pinch(inward = false) {
          const session = await context.newCDPSession(page);
          const box = (await (
            inward ? stage : elements.first()
          ).boundingBox())!;
          const radii = inward
            ? [150, 110, 70, 30]
            : [35, 55, 75, 95, 115, 135];
          for (const radius of radii)
            await session.send("Input.dispatchTouchEvent", {
              type: radius === radii[0] ? "touchStart" : "touchMove",
              touchPoints: [-radius, radius].map((dx) => ({
                x: box.x + box.width / 2 + dx,
                y: box.y + box.height / 2,
              })),
            });
          await session.send("Input.dispatchTouchEvent", {
            type: "touchEnd",
            touchPoints: [],
          });
          await session.detach();
        }
        await expect(stage.locator("h1")).toHaveText("Spring fieldwork");
        await expect(stage.locator("img")).toHaveJSProperty("complete", true);
        await expect(stage.locator("img")).toHaveAttribute(
          "src",
          new RegExp(`version=${version}`),
        );
        await expect(stage.locator("img")).toHaveJSProperty(
          "naturalWidth",
          650,
        );
        await expect(stage.locator("ellipse")).toBeVisible();
        await expect(stage).not.toContainText("Not on stage");
        await screenshot(page, `slides-${width}-light`);
        const background = await button("Present").evaluate(
          (el) => getComputedStyle(el).color,
        );
        await page.emulateMedia({ colorScheme: "dark" });
        await expect(button("Present")).not.toHaveCSS("color", background);
        await screenshot(page, `slides-${width}-dark`);
        await button("Slide 2").click();
        await expect(stage.locator("h1")).toHaveText("Stream survey");
        if (touch)
          for (const name of ["Slide 1", "Slide 2", "Present"])
            await expectHitCorners(button(name));
        await button("Slide 1").click();
        await stage.focus();
        await page.keyboard.press("ArrowRight");
        await expect(page.locator(".slide-nav")).toContainText("Slide 2 of 3");
        await page.keyboard.press("ArrowLeft");
        await button("Present").click();
        await expect(stage).toBeFocused();
        await expect(stage.locator("h1")).toHaveText("Spring fieldwork");
        await expect(stage.locator("img")).toHaveJSProperty("complete", true);
        await screenshot(page, `present-${width}`);
        if (touch) {
          await expectHitCorners(button("Exit"));
          const slide = () =>
            stage
              .locator(".slide-canvas")
              .evaluate((el) => el.getBoundingClientRect());
          const fit = await slide();
          await pinch();
          await screenshot(page, "present-pinch-412");
          const zoomed = await slide();
          expect(zoomed.width).toBeGreaterThan(fit.width);
          await expect(stage.locator("h1")).toHaveText("Spring fieldwork");
          const session = await context.newCDPSession(page);
          const swipe = (dx: number) =>
            session.send("Input.synthesizeScrollGesture", {
              x: 200,
              y: 400,
              xDistance: dx,
              yDistance: 0,
              gestureSourceType: "touch",
              preventFling: true,
            });
          await swipe(-100);
          expect((await slide()).x).toBeLessThan(zoomed.x);
          await stage.tap();
          await expect(stage.locator("h1")).toHaveText("Spring fieldwork");
          await pinch(true);
          expect((await slide()).width).toBeCloseTo(fit.width);
          for (const dx of [-100, 100]) {
            await swipe(dx);
            await expect(stage.locator("h1")).toHaveText(
              dx < 0 ? "Stream survey" : "Spring fieldwork",
            );
          }
          await stage.tap();
        } else {
          await page.keyboard.press("End");
          await expect(stage.locator("h1")).toHaveText("Forest survey");
          await page.keyboard.press("Home");
          await page.keyboard.press("Space");
          await page.keyboard.press("PageDown");
          await page.keyboard.press("PageUp");
        }
        await expect(stage.locator("h1")).toHaveText("Stream survey");
        await page.keyboard.press("Escape");
        await expect(button("Present")).toBeFocused();
        await expect(page.locator(".slide-nav")).toContainText("Slide 2 of 3");
        await page.goto(`${base}#agent=${agent}&artifact=${id}&view=artifact`);
        await expect(
          page.locator("body.artifact-only .slide-stage"),
        ).toBeVisible();
        await expect(page.locator(".slide-editor")).toHaveCount(0);
        await page
          .getByRole("button", { name: "Show conversation", exact: true })
          .click();
        await expect(page.locator(".slide-editor")).toBeVisible();
        if (touch) {
          await button("Slide 1").tap();
          await expect(stage.locator("h1")).toHaveText("Spring fieldwork");
          const positions = () =>
            elements.evaluateAll((items) =>
              items.map((item) => item.getAttribute("style")),
            );
          const before = await positions();
          await pinch();
          await expect
            .poll(() => page.evaluate(() => window.visualViewport!.scale))
            .toBeGreaterThan(1);
          await expect(stage.locator("h1")).toHaveText("Spring fieldwork");
          await expect(stage.locator(".selected")).toHaveCount(0);
          expect(await positions()).toEqual(before);
        }
        expect(errors).toEqual([]);
      } finally {
        await context.close();
      }
    }
  },
];
