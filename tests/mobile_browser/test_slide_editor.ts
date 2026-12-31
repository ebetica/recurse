import { expect, type Locator } from "playwright/test";
import { parseDeck, serializeDeck } from "recurse/artifacts";
import { openPage, postFixture, screenshot, type BrowserTest } from "./harness";
import { checkedHitPoint, expectHitCorners, themeColors } from "./page_checks";
import { generateTheme, themePalettes } from "../../src/themes";

export const tests: BrowserTest[] = [
  // Feature: #4161 Edit and save slides with mouse and touch in the Artifact pane.
  async function test_edit_deck(browser, base) {
    for (const width of [1280, 412]) {
      const touch = width === 412;
      const { agent, id } = await postFixture(base, "seed-slide-deck");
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
        const editor = page.locator(".slide-editor");
        const element = editor.locator(".slide-stage .slide-element");
        const title = element.first();
        const button = (name: string) =>
          page.getByRole("button", { name, exact: true });
        const menu = (name: string) =>
          page.getByRole("combobox", { name, exact: true });
        await expect(title).toHaveText("Spring fieldwork");
        const session = await context.newCDPSession(page);
        if (!touch) {
          await editor.locator(".slide-stage").focus();
          await page.keyboard.press("Tab");
          await expect(title).toHaveClass(/selected/);
          await page.keyboard.press("Alt+ArrowRight");
          await expect(title).toHaveCSS("width", "1121px");
          await page.keyboard.press("Control+z");
          await expect(title).toHaveCSS("width", "1120px");
        }
        async function drag(
          target: Locator,
          dx: number,
          dy: number,
          guide: "vertical" | "spacing" | "off" = "vertical",
        ) {
          const scale = await editor
            .locator(".slide-stage .slide-canvas")
            .evaluate((el) => el.getBoundingClientRect().width / 1280);
          const { x, y } = await checkedHitPoint(target);
          const start = Date.now() / 1000;
          if (touch) {
            for (const fraction of [0, 0.5, 1])
              await session.send("Input.dispatchTouchEvent", {
                timestamp: start + fraction * 0.04,
                type: fraction ? "touchMove" : "touchStart",
                touchPoints: [
                  {
                    x: x + dx * scale * fraction,
                    y: y + dy * scale * fraction,
                  },
                ],
              });
          } else {
            await page.mouse.move(x, y);
            await page.mouse.down();
            await page.mouse.move(x + dx * scale, y + dy * scale, { steps: 4 });
          }
          if (guide === "spacing") {
            await expect(
              editor.locator(".slide-guide.gap:visible"),
            ).toHaveCount(2);
            await screenshot(page, `spacing-${width}`);
          } else if (guide === "off")
            await expect(editor.locator(".slide-guide:visible")).toHaveCount(0);
          else
            await expect(editor.locator(".slide-guide.vertical")).toBeVisible();
          if (touch)
            await session.send("Input.dispatchTouchEvent", {
              type: "touchEnd",
              timestamp: start + 0.045,
              touchPoints: [],
            });
          else await page.mouse.up();
          return start;
        }
        if (touch) await title.tap();
        else await title.click();
        const handles = editor.locator(".slide-handle");
        await expect(handles).toHaveCount(8);
        if (touch) {
          for (const handle of await handles.all())
            await expectHitCorners(handle);
          for (const name of [
            "Bold",
            "Italic",
            "Underline",
            "Bulleted list",
            "Link…",
            "Duplicate",
            "Delete",
            "Text box",
            "Insert image",
            "Theme",
            "Present",
            "Undo",
            "Redo",
            "Comment",
          ])
            await expectHitCorners(button(name));
          for (const name of [
            "Text style",
            "Text color",
            "Alignment",
            "Shape",
            "New slide",
            "Slide actions",
            "More",
          ])
            await expectHitCorners(menu(name));
        }
        await button("Bold").scrollIntoViewIfNeeded();
        await screenshot(page, `canvas-${width}-light`);
        if (touch) await drag(title, -60, -56);
        else {
          await page.keyboard.down("Alt");
          await drag(title, -77, -56, "off");
          await page.keyboard.up("Alt");
          await expect(title).toHaveCSS("left", "3px");
          await page.keyboard.press("ArrowLeft");
          await expect(title).toHaveCSS("left", "0px");
          await page.keyboard.press("ArrowRight");
          await expect(title).toHaveCSS("left", "1px");
          await page.keyboard.press("ArrowLeft");
        }
        await expect(title).toHaveCSS("left", "0px");
        await expect(title).toHaveCSS("top", "0px");
        const resize = await drag(editor.locator('[data-edge="se"]'), -480, 74);
        await expect(title).toHaveCSS("width", "640px");
        await expect(title).toHaveCSS("height", "184px");
        if (touch) {
          await session.send("Input.dispatchTouchEvent", {
            type: "touchStart",
            timestamp: resize + 0.06,
            touchPoints: [await checkedHitPoint(title)],
          });
          await session.send("Input.dispatchTouchEvent", {
            type: "touchEnd",
            timestamp: resize + 0.105,
            touchPoints: [],
          });
        } else await title.dblclick();
        const field = editor.getByRole("textbox", { name: "Slide text" });
        await expect(field).toBeFocused();
        if (touch)
          for (const name of ["Bold", "Italic", "Underline", "Link…", "Done"])
            await expectHitCorners(button(name));
        if (!touch) {
          await page.keyboard.insertText("a".repeat(20481));
          await expect(page.getByText(/Edit not applied/)).toBeVisible();
          await expect(field).toHaveText("Spring fieldwork");
        }
        await page.keyboard.press("End");
        await button("Bold").click();
        await page.keyboard.type(" 2027");
        await page.keyboard.press("Escape");
        await expect(title.locator("strong")).toHaveText("2027");
        await menu("Shape").selectOption("rect");
        await expect(element.last().locator("rect")).toBeVisible();
        if (touch)
          for (const name of [
            "Bring forward",
            "Send backward",
            "Duplicate",
            "Delete",
          ])
            await expectHitCorners(button(name));
        await page.keyboard.press("Shift+ArrowRight");
        await expect(element.last()).toHaveCSS("left", "490px");
        const background = await button("Present").evaluate(
          (el) => getComputedStyle(el).color,
        );
        await page.emulateMedia({ colorScheme: "dark" });
        await expect(button("Present")).not.toHaveCSS("color", background);
        await screenshot(page, `canvas-${width}-dark`);
        const sent = page.waitForRequest((request) => {
          if (request.method() !== "PUT") return false;
          const source = request.postDataJSON()?.files?.["slides.json"];
          return !!source && parseDeck(source).slides[1]?.id === "intro";
        });
        await menu("Slide actions").selectOption("later");
        const nav = editor.locator(".slide-nav");
        await expect(nav).toContainText("Slide 2 of 3");
        await page.keyboard.press("Control+z");
        await expect(nav).toContainText("Slide 1 of 3");
        await page.keyboard.press("Control+Shift+z");
        await expect(nav).toContainText("Slide 2 of 3");
        const source = (await sent).postDataJSON().files["slides.json"];
        expect(source).toBe(serializeDeck(parseDeck(source)));
        await expect(page.locator(".slide-status")).toHaveText("Saved");
        const saved = parseDeck(source).slides[1];
        expect(saved.elements[0]).toMatchObject({
          id: "title",
          x: 0,
          y: 0,
          w: 640,
          h: 184,
          text: "# Spring fieldwork **2027**",
        });
        expect(saved.elements[1].x).toBeUndefined();
        expect(saved.elements.at(-1)).toMatchObject({
          type: "shape",
          shape: "rect",
          x: 490,
        });
        const themeUrl = `${base}api/settings/slide-themes`;
        const canvas = editor.locator(".slide-stage .slide-canvas");
        const builtin = themePalettes.find((p) => p.name === "Dracula")!;
        const light = themePalettes.find((p) => p.name === "GitHub Light")!;
        async function colors(palette: typeof builtin) {
          const { bg, text } = generateTheme(palette);
          const [background, foreground] = await themeColors(page, bg!, text!);
          await expect(canvas).toHaveCSS("background-color", background);
          await expect(title).toHaveCSS("color", foreground);
        }
        const { bg, text } = generateTheme(light);
        const expected = await themeColors(page, bg!, text!);
        await page.route(themeUrl, () => {});
        await page.reload({ waitUntil: "commit" });
        const firstPaint = await editor
          .locator(".slide-stage .slide-element:visible")
          .first()
          .evaluate((el) => [
            getComputedStyle(el.closest(".slide-canvas")!).backgroundColor,
            getComputedStyle(el).color,
          ]);
        expect(firstPaint).toEqual(expected);
        await expect(title).toHaveText("Stream survey");
        await page.unroute(themeUrl);
        await button("Slide 2").click();
        await expect(title.locator("strong")).toHaveText("2027");
        await expect(title).toHaveCSS("width", "640px");
        await expect(element.last()).toHaveCSS("left", "490px");
        if (!touch) {
          await title.click();
          await element.last().click({ modifiers: ["Shift"] });
          await expect(editor.locator(".slide-stage")).toBeFocused();
          await expect(editor.locator(".slide-element.selected")).toHaveCount(
            2,
          );
          await page.keyboard.press("Control+d");
          await expect(element).toHaveCount(7);
          await page.keyboard.press("Backspace");
          await expect(element).toHaveCount(5);
          await menu("New slide").selectOption("title-body");
          await expect(nav).toContainText("Slide 3 of 4");
          await expect(element).toHaveCount(2);
          await title.click();
          await page.keyboard.press("Enter");
          await expect(field).toBeFocused();
          await page.keyboard.press("Escape");
          const copied = page.waitForResponse((response) => {
            const request = response.request();
            if (
              request.method() !== "PUT" ||
              response.url() !== `${base}api/artifacts/${id}/edit`
            )
              return false;
            return (
              parseDeck(request.postDataJSON().files["slides.json"]).slides
                .length === 5
            );
          });
          await menu("Slide actions").selectOption("copy");
          await expect(nav).toContainText("Slide 4 of 5");
          expect((await copied).ok()).toBe(true);
          await expect(page.locator(".slide-status")).toHaveText("Saved");
          await menu("Slide actions").selectOption("remove");
          await expect(nav).toContainText("Slide 4 of 4");
        }
        await button("Slide 1").click();
        await title.click();
        await button("Underline").click();
        await button("Done").click();
        await expect(title.locator("u")).toHaveText("Stream survey");
        await menu("Text style").selectOption("size:48");
        await menu("Alignment").selectOption("align:center");
        const activate = (item: Locator) => (touch ? item.tap() : item.click());
        await activate(button("Theme"));
        await page.keyboard.press("Escape");
        await expect(button("Theme")).toBeVisible();
        await activate(button("Theme"));
        const picker = page.getByRole("dialog", { name: "Deck theme" });
        await expect(button(light.name)).toHaveAttribute(
          "aria-pressed",
          "true",
        );
        await screenshot(page, `themes-${width}`);
        if (touch)
          for (const choice of await picker.getByRole("button").all())
            await expectHitCorners(choice);
        await activate(button(builtin.name));
        await colors(builtin);
        await expect(title).toHaveCSS("font-size", "48px");
        await expect(title).toHaveCSS("text-align", "center");
        await screenshot(page, `dracula-${width}`);
        const custom = {
          ...light,
          name: "Field: mist",
          background: "#def4ed",
          foreground: "#113322",
        };
        await postFixture(base, "add-slide-theme", {
          agent,
          name: custom.name,
          palette: [
            "background=" + custom.background,
            "foreground=" + custom.foreground,
            ...custom.palette.map((color, i) => `palette=${i}=${color}`),
          ].join("\n"),
        });
        await activate(button("Theme"));
        await picker.getByRole("searchbox").fill("mist");
        await expect(button(custom.name)).toBeVisible();
        await page.keyboard.press("ArrowDown");
        await expect(button(custom.name)).toBeFocused();
        await page.keyboard.press("Enter");
        await colors(custom);
        await expect(page.locator(".slide-status")).toHaveText("Saved");
        await screenshot(page, `mist-${width}`);
        await page.request.post(`${base}api/settings/theme`, {
          data: { custom: [] },
        });
        let resume!: () => void;
        const held = new Promise<void>((resolve) => (resume = resolve));
        await page.route(themeUrl, async (route) => {
          await held;
          await route.continue();
        });
        await activate(button("Theme"));
        await expect(button(custom.name)).toHaveAttribute(
          "aria-pressed",
          "true",
        );
        await expect(picker.getByRole("status")).toHaveCount(0);
        resume();
        await expect(picker).toContainText("Missing theme: Field: mist");
        await page.unroute(themeUrl);
        await colors(light);
        await page.keyboard.press("Escape");
        await button("Undo").click();
        await colors(builtin);
        await button("Undo").click();
        await colors(light);
        await activate(button("Insert image"));
        const photo = button("images/marsh.svg");
        await expect(photo.locator("img")).toHaveJSProperty(
          "naturalWidth",
          650,
        );
        await screenshot(page, `images-${width}`);
        if (touch) await expectHitCorners(photo, { scroll: false });
        await activate(photo);
        const added = element.last().locator("img");
        await expect(added).toHaveAttribute("alt", "images/marsh.svg");
        await expect(added).toHaveCSS("object-fit", "contain");
        if (touch) {
          await expectHitCorners(editor.locator(".slide-stage"), {
            scroll: false,
            verticalInset: 2,
            horizontalInset: 2,
          });
          for (const control of [
            button("Replace image"),
            menu("Image fit"),
            button("Bring forward"),
            button("Send backward"),
            button("Duplicate"),
            button("Delete"),
          ])
            await expectHitCorners(control, { scroll: false });
          expect(
            await page.evaluate(
              () =>
                document.documentElement.scrollWidth <=
                document.documentElement.clientWidth,
            ),
          ).toBe(true);
        }
        await activate(menu("Image fit"));
        await page.keyboard.press("End");
        await page.keyboard.press("Enter");
        await expect(added).toHaveCSS("object-fit", "cover");
        await activate(button("Replace image"));
        await activate(button("images/trees.svg"));
        await expect(added).toHaveAttribute("alt", "images/trees.svg");
        await expect(added).toHaveJSProperty("naturalWidth", 480);
        await screenshot(page, `image-tools-${width}`);
        await activate(button("Undo"));
        await expect(added).toHaveAttribute("alt", "images/marsh.svg");
        await activate(button("Redo"));
        await expect(added).toHaveAttribute("alt", "images/trees.svg");
        await expect(page.locator(".slide-status")).toHaveText("Saved");
        await page.reload();
        await expect(added).toHaveAttribute("alt", "images/trees.svg");
        await expect(added).toHaveCSS("object-fit", "cover");
        if (touch) {
          await button("Comment").tap();
          await expect(
            page.getByRole("textbox", { name: "Comment on selected text" }),
          ).toBeFocused();
          await page.keyboard.press("Escape");
        }
        await activate(button(touch ? "Slide 3" : "Slide 4"));
        const plot = element.nth(3);
        const save = page.waitForResponse(
          (response) =>
            response.request().method() === "PUT" &&
            response.url() === `${base}api/artifacts/${id}/edit`,
        );
        await drag(plot, touch ? 80 : 92, 0, "spacing");
        await expect(plot).toHaveCSS("left", "470px");
        await expect(editor.locator(".slide-guide:visible")).toHaveCount(0);
        const { version } = await (await save).json();
        await expect(page.locator(".slide-status")).toHaveText("Saved");
        const file = await page.request.get(`${base}api/artifacts/${id}/file`, {
          params: { agent, version, path: "slides.json" },
        });
        const forest = parseDeck(await file.text()).slides.find(
          (slide) => slide.id === "forest",
        );
        expect(forest?.elements.find((item) => item.id === "plot-370")?.x).toBe(
          470,
        );
        expect(errors).toEqual([]);
      } finally {
        await context.close();
      }
    }
  },
];
