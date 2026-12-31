import { expect } from "bun:test";
import type { Browser, Locator, Page } from "playwright";
import { expect as browserExpect } from "playwright/test";
import {
  openPage,
  rootAgentId,
  runBrowserTests,
  screenshot,
  type BrowserTest,
} from "./harness";
import {
  commentHighlights,
  docPage,
  expectOneButtonRow,
  publishedDoc,
  submitArtifactComments,
  userMessages,
} from "./artifact_support";
import { answerDialog } from "./page_checks";
import { selectAcross, touchDrag, touchMove } from "./pointer_selection";
import { PNG_1X1 } from "./server/media";

type Rect = [color: string, x: number, y: number, w: number, h: number];
const quadrants: Rect[] = [
  ["red", 0, 0, 240, 160],
  ["lime", 30, 40, 60, 40],
  ["blue", 30, 80, 60, 40],
];

async function paint(page: Page, width: number, height: number, rects: Rect[]) {
  const url = await page.evaluate(
    ({ width, height, rects }) => {
      const canvas = Object.assign(document.createElement("canvas"), {
        width,
        height,
      });
      const context = canvas.getContext("2d")!;
      for (const [color, ...rect] of rects) {
        context.fillStyle = color;
        context.fillRect(...rect);
      }
      return canvas.toDataURL("image/png");
    },
    { width, height, rects },
  );
  return Uint8Array.from(Buffer.from(url.split(",")[1]!, "base64"));
}

async function openDoc(
  browser: Browser,
  base: string,
  data: string,
  phone: boolean,
  markdown: string,
  files: Record<string, Uint8Array> = {},
) {
  const painter = await browser.newPage();
  const diagram = await paint(painter, 240, 160, quadrants);
  const created = await painter.request.post(`${base}api/conversations`, {
    data: { parent: null },
  });
  const item = await publishedDoc(
    data,
    "Image review",
    markdown,
    { "diagram.png": diagram, "live.png": diagram, ...files },
    (await created.json()).id,
  );
  await painter.close();
  const view = await docPage(browser, base, item, phone ? 412 : 1280);
  const { page, pane, press } = view;
  await view.open();
  const doc = pane.locator(".report-doc");
  const popover = page.locator(".report-comment-popover:not([hidden])");
  const viewer = page.locator(".image-view");
  return {
    ...view,
    item,
    doc,
    popover,
    viewer,
    field: popover.locator("textarea"),
    enlarged: viewer.locator("img.files-image"),
    picture: (alt: string) => doc.locator(`img[alt="${alt}"]:not([hidden])`),
    box: (note: string) =>
      page
        .locator(".report-doc:visible, .image-view:visible")
        .last()
        .getByRole("button", { name: `Open comment: ${note}` }),
    stage: async (note: string) => {
      await popover.locator("textarea").fill(note);
      await press(
        popover.getByRole("button", { name: "Comment", exact: true }),
      );
      await popover.waitFor({ state: "hidden" });
    },
  };
}

async function drawBox(
  image: Locator,
  phone: boolean,
  beforeRelease?: () => Promise<void>,
) {
  await image.scrollIntoViewIfNeeded();
  await image.evaluate((node: HTMLImageElement) => node.decode());
  const page = image.page();
  const { x, y, width, height } = (await image.boundingBox())!;
  const from = { x: x + width / 8, y: y + height / 4 };
  const to = { x: x + (3 * width) / 8, y: y + (3 * height) / 4 };
  if (phone)
    await touchDrag(page, from, to, () =>
      image.locator("..").locator("mark.files-box-start").waitFor(),
    );
  else await ctrlDrag(page, from, to, beforeRelease);
}

async function ctrlDrag(
  page: Page,
  from: { x: number; y: number },
  to: { x: number; y: number },
  beforeRelease?: () => Promise<void>,
) {
  await page.mouse.move(from.x, from.y);
  await page.keyboard.down("Control");
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 4 });
  await beforeRelease?.();
  await page.mouse.up();
  await page.keyboard.up("Control");
}

async function editDraft(
  card: Locator,
  press: (target: Locator) => Promise<void>,
  before: string,
  after: string,
) {
  await browserExpect(card).toContainText(before);
  await press(card.getByRole("button", { name: /Edit unsent comment/ }));
  const field = card.getByRole("textbox", { name: "Edit your comment" });
  await browserExpect(field).toBeFocused();
  await browserExpect(field).toHaveValue(before);
  await expectOneButtonRow(card, ["Cancel", "Save"]);
  await field.fill(after);
  await press(card.getByRole("button", { name: "Save" }));
  await browserExpect(card.locator(".report-comment-body")).toHaveText(after);
}

async function messageWith(
  page: Page,
  base: string,
  agent: string,
  note: string,
) {
  const find = async () =>
    (await userMessages(page, base, agent)).findLast((content) =>
      JSON.stringify(content).includes(note),
    );
  await browserExpect.poll(async () => !!(await find())).toBe(true);
  const content = (await find())!;
  if (typeof content === "string") throw new Error("The message has no images");
  return {
    text: content
      .map((part) => (part.type === "text" ? part.text : ""))
      .join("\n"),
    images: content.flatMap((part) =>
      part.type === "image"
        ? [`data:${part.mimeType};base64,${part.data}`]
        : [],
    ),
  };
}

const readCrop = (page: Page, src: string) =>
  page.evaluate(async (url) => {
    const image = new Image();
    image.src = url;
    await image.decode();
    const { naturalWidth: width, naturalHeight: height } = image;
    const canvas = Object.assign(document.createElement("canvas"), {
      width,
      height,
    });
    const context = canvas.getContext("2d")!;
    context.drawImage(image, 0, 0);
    const colors = [
      [12, 16],
      [46, 25],
      [36, 63],
    ].map(([x, y]) =>
      [...context.getImageData(x!, y!, 1, 1).data.slice(0, 3)]
        .map((value) => (value > 240 ? 1 : value < 12 ? 0 : "?"))
        .join(""),
    );
    return { width, height, colors };
  }, src);

export const tests: BrowserTest[] = [
  // Regression: #3554 boxes on embedded Doc images reach the agent as crops of the version that was read.
  async function test_image_boxes_reach_the_agent(browser, base, data) {
    for (const phone of [false, true]) {
      const doc = await openDoc(
        browser,
        base,
        data,
        phone,
        "# Image review\n\n![External](https://example.com/map.png)\n\n![Marker](marker.png)\n\n![Diagram](diagram.png)\n\n**Check the explanation.**\n\n![Live diagram](live.png)",
        { "marker.png": PNG_1X1 },
      );
      const { page, pane, item, errors } = doc;
      const { version } = item;
      if (!phone) {
        await item.publish("# Newer revision\n");
        await page.reload();
        await pane.getByRole("heading", { name: "Newer revision" }).waitFor();
        await page
          .getByRole("button", { name: "Version history", exact: true })
          .click();
        await page
          .getByRole("menuitemradio")
          .filter({ hasText: version.slice(0, 8) })
          .click();
      }
      const image = doc.picture("Diagram");
      await drawBox(image, phone);
      await browserExpect(image.locator("..")).toHaveAttribute(
        "title",
        phone ? "Hold to comment" : "Ctrl-drag to comment",
      );
      await doc.stage("Change the green area");
      await selectAcross(doc.doc.locator("strong"));
      await doc.stage("Clarify this paragraph");
      await browserExpect
        .poll(() => commentHighlights(page))
        .toEqual(["Check the explanation."]);
      if (phone) {
        const crops = (url: URL) => url.pathname.endsWith("/attachment-crops");
        await page.route(crops, (route) => route.abort());
        await submitArtifactComments(page, "touch");
        await pane
          .locator(".comment-bar")
          .getByRole("alert")
          .filter({ hasText: "Couldn’t send your comments to the agent." })
          .waitFor();
        await page.unroute(crops);
        await page.reload();
      } else {
        await drawBox(doc.picture("Live diagram"), phone);
        await doc.stage("Change the live diagram");
        await submitArtifactComments(page);
      }
      const sent = await messageWith(
        page,
        base,
        item.owner,
        `version: ${version},`,
      );
      expect(sent.text).toContain('on artifact "Image review"');
      expect(sent.text).toMatch(
        /box 1 \(image 3\), x=30 y=40 w=60 h=80 px in the 240×160 original.*attached as Image-review-box-1\.jpg:\nChange the green area\n!\[Image-review-box-1\.jpg\]\(/,
      );
      expect(sent.text).toContain(
        "> Check the explanation.\nClarify this paragraph",
      );
      if (!phone)
        expect(sent.text).toMatch(
          /box 2 \(image 4\), x=30 y=40 w=60 h=80 px in the 240×160 original.*attached as Image-review-box-2\.jpg:\nChange the live diagram/,
        );
      expect(sent.images).toHaveLength(phone ? 1 : 2);
      for (const crop of sent.images)
        expect(await readCrop(page, crop)).toEqual({
          width: 60,
          height: 80,
          colors: ["010", "010", "001"],
        });
      await image.locator("..").locator("mark.report-cbox").waitFor();
      await screenshot(
        page,
        `artifact-image-comment-${phone ? "phone" : "desktop"}`,
      );
      if (!phone) {
        await item.write("live.png", PNG_1X1);
        await page.route(
          (url) =>
            url.pathname === `/api/artifacts/${item.id}/file` &&
            url.searchParams.get("path") === "live.png",
          (route) => route.abort(),
        );
        await page.reload();
        await browserExpect(
          doc.doc.getByText("Image not found: live.png", { exact: true }),
        ).toBeVisible();
        const thread = pane.locator(".comment-thread", {
          hasText: "Change the live diagram",
        });
        for (let step = 0; !(await thread.isVisible()); step++) {
          if (step > 5) throw new Error("no thread for the live diagram");
          await pane.getByRole("button", { name: "Next comment" }).click();
        }
        await browserExpect(thread).toContainText(
          "The commented image is no longer in this version",
        );
        await browserExpect(doc.doc.locator("mark.report-cbox")).toHaveCount(1);
      }
      await item.publish(
        `# Revised\n\n${"![Insert](diagram.png)\n\n".repeat(4)}![Diagram](diagram.png)\n\n${"![Plate](diagram.png)\n\n".repeat(32)}`,
      );
      if (page.url() !== doc.url) await page.goto(doc.url);
      await doc.doc.getByRole("heading", { name: "Revised" }).waitFor();
      const boxes = doc.doc.locator("mark.report-cbox[data-thread]");
      await browserExpect(boxes).toHaveCount(1);
      await browserExpect(
        image.locator("..").locator("mark[data-thread]"),
      ).toHaveCount(1);
      expect(errors).toEqual([]);
      await doc.context.close();
    }
  },
  // Regression: #4358 the comment card stacked a second row of buttons; #4358 selecting text after a comment lost its first letters; #3686 small drags on tall images did nothing.
  async function test_drawing_boxes_on_doc_images(browser, base, data) {
    const maker = await openPage(browser);
    const tall = await paint(maker.page, 900, 6000, [
      ["steelblue", 0, 0, 900, 6000],
      ["wheat", 180, 480, 540, 120],
    ]);
    const embedded = await maker.page.evaluate(() => {
      const canvas = document.createElement("canvas");
      canvas.width = 160;
      canvas.height = 100;
      const context = canvas.getContext("2d")!;
      const pixels = context.createImageData(160, 100);
      let seed = 7;
      for (let index = 0; index < pixels.data.length; index++) {
        seed = (seed * 1103515245 + 12345) >>> 0;
        const pixel = index >> 2;
        const noisy = pixel % 160 < 36 && pixel < 160 * 24;
        pixels.data[index] = index % 4 === 3 ? 255 : noisy ? seed >>> 24 : 90;
      }
      context.putImageData(pixels, 0, 0);
      return canvas.toDataURL("image/png");
    });
    expect(embedded.length).toBeGreaterThan(2048);
    await maker.context.close();
    const doc = await openDoc(
      browser,
      base,
      data,
      false,
      `# Drawing\n\n![Diagram](diagram.png)\n\n**Check the explanation.**\n\n![Embedded](${embedded})\n\n**Read this last.**\n\n![Tall diagram](tall.png)`,
      { "tall.png": tall },
    );
    const { page, pane, popover, field, errors } = doc;
    const image = doc.picture("Diagram");
    await drawBox(image, false);
    await doc.stage("Green area");
    await doc.box("Green area").click();
    await selectAcross(doc.doc.locator("strong").last());
    await editDraft(
      pane.locator(".comment-thread"),
      doc.press,
      "Green area",
      "Change the green area",
    );

    const tallImage = doc.picture("Tall diagram");
    await tallImage.scrollIntoViewIfNeeded();
    const { x, y, width, height } = (await tallImage.boundingBox())!;
    const view = (await pane.boundingBox())!;
    const middle =
      (Math.max(y, view.y) + Math.min(y + height, view.y + view.height)) / 2;
    await ctrlDrag(
      page,
      { x: x + width / 4, y: middle },
      { x: x + width / 2, y: middle + 20 },
      async () => {
        await browserExpect(
          tallImage.locator("..").locator("mark.report-cbox"),
        ).toBeVisible();
        await screenshot(page, "artifact-tall-image-dragging-1280");
      },
    );
    await browserExpect(field).toBeFocused();
    await screenshot(page, "artifact-tall-image-editor-1280");
    await popover.getByRole("button", { name: "Cancel", exact: true }).click();

    await selectAcross(doc.doc.locator("strong").first());
    await field.fill("Clarify this paragraph");
    await drawBox(image, false);
    await page.getByRole("dialog", { name: "Discard your comment?" }).waitFor();
    await screenshot(page, "artifact-comment-replace-confirm-1280");
    await answerDialog(page, "Keep editing");
    await browserExpect(field).toHaveValue("Clarify this paragraph");
    const start = (await image.boundingBox())!;
    const held = { x: start.x + 30, y: start.y + 30 };
    await touchDrag(page, held, { x: held.x + 5, y: held.y + 5 }, () =>
      image.locator("..").locator("mark.files-box-start").waitFor(),
    );
    const hint = doc.doc.locator(".files-box-hint");
    await hint.waitFor();
    await browserExpect(field).toHaveValue("Clarify this paragraph");
    await doc.press(
      popover.getByRole("button", { name: "Comment", exact: true }),
    );
    await popover.waitFor({ state: "hidden" });
    await browserExpect
      .poll(() => commentHighlights(page))
      .toEqual(["Check the explanation."]);

    const embeddedImage = doc.picture("Embedded");
    await drawBox(embeddedImage, false);
    await doc.stage("Embedded area");
    await browserExpect(
      embeddedImage.locator("..").locator("mark.report-cbox"),
    ).toHaveCount(1);
    expect(errors).toEqual([]);
  },
  // Regression: #4347 zoom hid Doc threads and pushed Comment offscreen; #4335 enlarged Doc images dropped new boxes and ignored taps.
  async function test_comments_on_enlarged_doc_images(browser, base, data) {
    for (const phone of [false, true]) {
      const doc = await openDoc(
        browser,
        base,
        data,
        phone,
        "# Enlarged\n\n![Diagram](diagram.png)\n",
      );
      const { page, viewer, enlarged, press, errors } = doc;
      const image = doc.picture("Diagram");
      const session = await page.context().newCDPSession(page);
      const pageScale = (pageScaleFactor: number) =>
        session.send("Emulation.setPageScaleFactor", { pageScaleFactor });
      if (phone) await pageScale(1.5);
      await drawBox(image, phone);
      await doc.field.fill("Change the green area");
      if (phone) {
        const comment = doc.popover.getByRole("button", {
          name: "Comment",
          exact: true,
        });
        expect(
          await comment.evaluate((button) => {
            const { right, bottom } = button.getBoundingClientRect();
            const view = visualViewport!;
            return (
              right <= view.offsetLeft + view.width &&
              bottom <= view.offsetTop + view.height
            );
          }),
        ).toBe(true);
      }
      await doc.stage("Change the green area");
      if (phone) await pageScale(1);
      await submitArtifactComments(page, phone ? "touch" : "mouse");
      await press(image);
      await enlarged.evaluate((node: HTMLImageElement) => node.decode());
      const fitted = (await enlarged.boundingBox())!;
      const x = fitted.x + fitted.width / 2;
      const y = fitted.y + fitted.height / 2;
      if (phone)
        await touchMove(page, [
          [
            { x: x - 24, y },
            { x: x - 96, y },
          ],
          [
            { x: x + 24, y },
            { x: x + 96, y },
          ],
        ]);
      else {
        await page.mouse.move(x, y);
        await page.mouse.wheel(0, -800);
      }
      await viewer.locator("[data-zoomed=true]").waitFor();
      if (phone)
        await touchDrag(page, { x, y }, { x: 390, y: 760 }, () =>
          viewer.locator("mark.files-box-start").waitFor(),
        );
      else await ctrlDrag(page, { x, y }, { x: x + 36, y: y + 32 });
      await browserExpect(viewer.locator("mark[data-thread]")).toHaveCount(1);
      await browserExpect(doc.field).toBeFocused();
      await doc.stage("Enlarged area");

      const box = viewer.getByRole("button", {
        name: /Open comment: (Enlarged|Revised) area/,
      });
      const placed = () =>
        box.evaluate((element) => {
          const { x, y, width, height } = element.getBoundingClientRect();
          const image = element
            .parentElement!.querySelector("img")!
            .getBoundingClientRect();
          return {
            position: [
              (x - image.x) / image.width,
              (y - image.y) / image.height,
              width / image.width,
              height / image.height,
            ],
            hit: [-21, 21].every((dx) =>
              [-21, 21].every(
                (dy) =>
                  document.elementFromPoint(
                    x + width / 2 + dx,
                    y + height / 2 + dy,
                  ) === element,
              ),
            ),
            imageMiddle: Math.round(image.x + image.width / 2),
          };
        });
      const drawn = (await placed()).position;
      const expectBoxInPlace = (middle?: number) =>
        browserExpect
          .poll(async () => {
            const { position, hit, imageMiddle } = await placed();
            return (
              hit &&
              position.every((part, i) => Math.abs(part - drawn[i]!) < 5e-4) &&
              imageMiddle === (middle ?? imageMiddle)
            );
          })
          .toBe(true);
      await expectBoxInPlace();
      const before = (await enlarged.boundingBox())!;
      if (phone) await touchDrag(page, { x: x - 45, y }, { x: x + 15, y });
      else {
        await page.mouse.move(x - 45, y);
        await page.mouse.down();
        await page.mouse.move(x + 15, y);
        await page.mouse.up();
      }
      await browserExpect
        .poll(async () => (await enlarged.boundingBox())!.x)
        .toBeGreaterThan(before.x);
      await expectBoxInPlace();

      await press(box);
      const thread = viewer.locator(".comment-thread");
      const close = thread.getByRole("button", { name: "Close" });
      if (phone) {
        const remove = (await thread
          .getByRole("button", { name: /Delete unsent comment/ })
          .boundingBox())!;
        await close.tap();
        const at = [remove.x + remove.width / 2, remove.y + remove.height / 2];
        expect(
          await box.evaluate(
            (element, [x, y]) => document.elementFromPoint(x!, y!) === element,
            at,
          ),
        ).toBe(true);
        await page.touchscreen.tap(at[0]!, at[1]!);
      }
      await editDraft(thread, press, "Enlarged area", "Revised area");
      await screenshot(page, `artifact-box-edit-${phone ? 412 : 1280}`);
      await close.click();
      await viewer.getByRole("button", { name: "Fit image" }).click();
      await expectBoxInPlace();
      if (phone) {
        await page.setViewportSize({ width: 640, height: 412 });
        await expectBoxInPlace(320);
        await page.setViewportSize({ width: 412, height: 844 });
      }
      const sent = viewer.getByRole("button", {
        name: "Open comment: Change the green area",
      });
      if (phone) await sent.tap();
      else await sent.press("Enter");
      await browserExpect(thread).toContainText("Change the green area");
      await browserExpect(
        thread.getByRole("img", { name: "Sent" }),
      ).toBeVisible();
      expect(errors).toEqual([]);
      await doc.context.close();
    }
  },
  // Regression: #4335 unfinished text on a Doc image was lost between the Doc and the enlarged image.
  async function test_unfinished_image_comments_are_kept(browser, base, data) {
    for (const phone of [false, true]) {
      const doc = await openDoc(
        browser,
        base,
        data,
        phone,
        "# Unfinished\n\n![Diagram](diagram.png)\n\n![Other](diagram.png)\n",
      );
      const { page, viewer, press, errors } = doc;
      const image = doc.picture("Diagram");
      const corner = { position: { x: 12, y: 12 } };
      if (phone) {
        await drawBox(image, phone);
        await doc.stage("Sent area");
        await submitArtifactComments(page, "touch");
        await image.tap(corner);
        const thread = viewer.locator(".comment-thread");
        const cancel = thread.getByRole("button", { name: "Cancel" });
        await doc.box("Sent area").tap();
        await thread.getByRole("button", { name: /Reply to comment/ }).tap();
        await thread.getByLabel("Your reply").fill("Unfinished reply");
        await expectOneButtonRow(thread, ["Cancel", "Reply"]);
        await page.goBack();
        await drawBox(doc.picture("Other"), phone);
        await doc.stage("Unsent area");
        await doc.box("Unsent area").tap();
        const card = doc.pane.locator(".comment-thread");
        await card.getByRole("button", { name: /Edit unsent comment/ }).tap();
        await card.getByLabel("Edit your comment").fill("Still editing");
        await image.tap(corner);
        await doc.box("Sent area").tap();
        await browserExpect(thread.getByLabel("Your reply")).toHaveValue(
          "Unfinished reply",
        );
        await cancel.tap();
        await page.goBack();
        await doc.picture("Other").tap(corner);
        const submit = viewer.getByRole("button", { name: "Submit (1)" });
        await submit.tap();
        await browserExpect(thread.getByLabel("Edit your comment")).toHaveValue(
          "Still editing",
        );
        await cancel.tap();
        await submit.tap();
        await doc.box("Unsent area").tap();
        await browserExpect(
          thread.getByRole("img", { name: "Sent" }),
        ).toBeVisible();
      } else {
        const exit = page.getByRole("button", {
          name: "Exit fullscreen",
          exact: true,
        });
        await image.dblclick(corner);
        await exit.click();
        await drawBox(doc.enlarged, phone);
        await doc.field.fill("Unfinished comment");
        await doc.picture("Other").dblclick(corner);
        await viewer.locator('img[alt="Other"]').waitFor();
        await exit.click();
        const unfinished = viewer.getByRole("button", {
          name: "Open comment: Unfinished comment",
        });
        await image.dblclick(corner);
        await unfinished.waitFor();
        await page.goto(`${base}#agent=${rootAgentId()}`);
        await viewer.waitFor({ state: "hidden" });
        await page.goto(doc.url);
        await image.waitFor();
        if (!(await viewer.isVisible())) await press(image);
        await unfinished.waitFor();
      }
      expect(errors).toEqual([]);
      await doc.context.close();
    }
  },
];
if (import.meta.main)
  await runBrowserTests([["artifact-image-comments", tests]]);
