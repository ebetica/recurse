import { expect } from "bun:test";
import { expect as browserExpect } from "playwright/test";
import { runBrowserTests, screenshot, type BrowserTest } from "./harness";
import {
  docPage,
  mapBox,
  mapFile,
  postArtifactComment,
  publishedDoc,
  seedComment,
} from "./artifact_support";
import { expectHitCorners } from "./page_checks";

const paragraphs = Array.from(
  { length: 60 },
  (_, i) => `Paragraph ${i}: long artifact body.`,
);
const nextFrames = `new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))`;

export const tests: BrowserTest[] = [
  // Regression: #2351 comment bar floated above the desktop pane bottom; #3750 phone comment bar wrapped onto a second row at 390 px
  async function test_artifact_comment_bar_stays_at_the_bottom(
    browser,
    base,
    data,
  ) {
    const doc = await publishedDoc(
      data,
      "Comment bar",
      `# Comment bar\n\nVisible body.\n\n${paragraphs.join("\n\n")}`,
    );
    for (const quote of ["Visible body.", paragraphs[55]!])
      await seedComment(doc, { quote, text: "Check this", status: "draft" });
    for (const width of [1280, 412, 390, 360]) {
      const phone = width < 700;
      const view = await docPage(browser, base, doc, width);
      const { page, pane } = view;
      await (phone ? view.open() : view.openWide());
      const bar = pane.locator(".comment-bar.on");
      const label = bar.locator(".report-sendbar-label");
      await browserExpect(label).toContainText("2");
      await pane.getByText("Paragraph 30:").scrollIntoViewIfNeeded();
      await page.evaluate(nextFrames);
      const buttons = ["Previous comment", "Next comment", "Submit (2)"].map(
        (name) => bar.getByRole("button", { name }),
      );
      const rows = await Promise.all(
        [label, ...buttons].map(async (part) => {
          const { y, height } = (await part.boundingBox())!;
          return Math.round(y + height / 2);
        }),
      );
      expect(new Set(rows).size).toBe(1);
      for (const button of buttons)
        await expectHitCorners(button, { scroll: false });
      await screenshot(page, `comment-bar-${width}`);
      const bottom = async (selector: string) => {
        const box = (await page.locator(selector).boundingBox())!;
        return box.y + box.height;
      };
      expect(
        Math.abs(
          (await bottom(".comment-bar.on")) -
            (await bottom('.pane-col[data-pane="report"]')),
        ),
      ).toBeLessThanOrEqual(1);
      for (const [name, position, text] of [
        ["Next comment", 2, paragraphs[55]!],
        ["Previous comment", 1, "Visible body."],
      ] as const) {
        await view.press(bar.getByRole("button", { name }));
        await browserExpect(label).toHaveText(`${position} of 2`);
        await browserExpect
          .poll(() =>
            page.evaluate(() => {
              const [range] = (CSS.highlights.get("artifact-comment-active") ??
                []) as Iterable<Range> & Range[];
              if (!range) return null;
              const box = range.getBoundingClientRect();
              const hit = document.elementFromPoint(
                box.left + 2,
                box.top + box.height / 2,
              );
              return [
                range.toString(),
                !!hit && range.startContainer.parentElement === hit,
              ];
            }),
          )
          .toEqual([text, true]);
      }
      await screenshot(page, `comment-jump-${width}`);
      expect(view.errors).toEqual([]);
      await view.context.close();
    }
  },
  // Regression: #4372 Edit covered a comment card for good.
  async function test_artifact_cards_beside_a_short_doc(browser, base, data) {
    const doc = await publishedDoc(
      data,
      "Short review",
      "# Short review\n\nOne line.",
    );
    for (let index = 0; index < 8; index++)
      await seedComment(doc, { quote: "One line.", text: `Note ${index}` });
    const { context, page, pane, openWide, errors } = await docPage(
      browser,
      base,
      doc,
    );
    await openWide();
    const cards = pane.locator(".report-comments .comment-thread");
    await browserExpect(cards).toHaveCount(8);
    await pane.getByRole("button", { name: "Edit", exact: true }).waitFor();
    for (const card of await cards.all()) {
      await card.evaluate((element) =>
        element.scrollIntoView({ block: "center" }),
      );
      await expectHitCorners(card, { scroll: false });
    }
    await screenshot(page, "comment-cards-1280");
    await expectHitCorners(
      cards.last().getByRole("button", { name: /^Resolve/ }),
      { scroll: false },
    );
    expect(errors).toEqual([]);
    await context.close();
  },
  // Regression: #4392 the image viewer's hint wrapped one word per line; #4388 a long quote made the phone comment card wider than the pane.
  async function test_artifact_long_quotes_fit_a_phone(browser, base, data) {
    const url = `https://example.com/${"unbroken".repeat(20)}`;
    const shown = [
      "Only if you want your own plugins: add a real loader, which brings installing from a folder, npm or git, and live reload.",
      url,
    ];
    const quotes = [`${url}/gone`, ...shown];
    const doc = await publishedDoc(
      data,
      "Long quotes",
      `# Long quotes\n\n${[...shown, "![Map](map.svg)", ...paragraphs].join("\n\n")}`,
      mapFile,
    );
    for (const quote of quotes)
      await seedComment(doc, {
        quote,
        text: `Check ${url}`,
        status: "draft",
      });
    await seedComment(
      doc,
      {
        quote: "Map",
        text: "Darker",
        box: mapBox,
      },
      { id: doc.owner, name: "Alex", kind: "agent", moderator: false },
    );
    const { context, page, pane, open, submit, errors } = await docPage(
      browser,
      base,
      doc,
      360,
    );
    await open();
    const card = pane.locator(".comment-bar-thread .comment-thread");
    const editDoc = pane.getByRole("button", { name: "Edit", exact: true });
    for (const quote of quotes) {
      await pane.getByRole("button", { name: "Next comment" }).tap();
      await browserExpect(card).toContainText(quote);
      await screenshot(page, "comment-long-quote-360");
      if (quote === quotes[0])
        expect(
          await card
            .locator(".report-comment-quote")
            .evaluate((element) => element.scrollWidth - element.clientWidth),
        ).toBe(0);
      for (const button of [
        card.getByRole("button", { name: /^Edit unsent/ }),
        card.getByRole("button", { name: /^Delete unsent/ }),
        submit,
        editDoc,
      ])
        await expectHitCorners(button, { scroll: false });
      expect((await editDoc.boundingBox())!.y).toBeCloseTo(
        (await submit.boundingBox())!.y,
        0,
      );
    }
    await pane
      .locator('.report-doc img[alt="Map"]:not([hidden])')
      .tap({ position: { x: 280, y: 180 } });
    const viewerBar = page.locator(".image-view .comment-bar");
    await browserExpect(viewerBar).toContainText("1 comment");
    await browserExpect(viewerBar).toContainText(
      "Submit all comments in the Doc.",
    );
    await screenshot(page, "image-viewer-hint-360");
    expect(
      await viewerBar.getByText("Hold to comment").evaluate((element) => {
        const range = document.createRange();
        range.selectNodeContents(element);
        return range.getClientRects().length;
      }),
    ).toBe(1);
    for (const name of ["Previous comment", "Next comment"])
      await expectHitCorners(viewerBar.getByRole("button", { name }), {
        scroll: false,
      });
    expect(errors).toEqual([]);
    await context.close();
  },
  // Regression: #4463 a pane refresh put the previous Doc's comment bar back while another Doc was opening; #4395 the previous Doc's comment bar and card stayed over the Doc being opened, and a tap on Next was lost.
  async function test_artifact_comment_bar_while_another_doc_opens(
    browser,
    base,
    data,
  ) {
    const doc = await publishedDoc(data, "First Doc", "# First\n\nFirst line.");
    const next = await publishedDoc(data, "Next Doc", "# Next\n\nNext line.");
    await seedComment(next, { quote: "Next line.", text: "On the next Doc" });
    const { context, page, pane, open, errors } = await docPage(
      browser,
      base,
      doc,
      412,
    );
    await open();
    await postArtifactComment(page, "touch", "First line.", "On the first Doc");
    await pane.getByRole("button", { name: "Next comment" }).tap();
    await browserExpect(pane.locator(".comment-bar-thread")).toContainText(
      "On the first Doc",
    );
    const heldRead = () => ({
      asked: Promise.withResolvers<void>(),
      release: Promise.withResolvers<void>(),
    });
    const reads = { [doc.id]: heldRead(), [next.id]: heldRead() };
    await page.route(
      (url) => url.pathname === "/api/artifacts",
      async (route) => {
        const selected = new URL(route.request().url()).searchParams;
        const read = reads[selected.get("selected") ?? next.id]!;
        read.asked.resolve();
        await read.release.promise;
        await route.continue();
      },
    );
    await pane.evaluate((body) => {
      const seen: string[] = ((globalThis as any).barsWithoutDoc = []);
      new MutationObserver(() => {
        const bar = body.querySelector(".comment-bar.on");
        if (
          bar &&
          !(body as HTMLElement).inert &&
          getComputedStyle(body).visibility === "visible" &&
          !body.querySelector(".report-doc")!.textContent
        )
          seen.push(bar.textContent!.replace(/\s+/g, " "));
      }).observe(body, { attributes: true, childList: true, subtree: true });
    });
    await reads[doc.id]!.asked.promise;
    await page.goto(`${base}#agent=${next.owner}&artifact=${next.id}`);
    reads[doc.id]!.release.resolve();
    await reads[next.id]!.asked.promise;
    const conversationRead = page.waitForResponse(
      (response) =>
        response.request().method() === "GET" &&
        new URL(response.url()).pathname === `/api/conversations/${next.owner}`,
    );
    await page.evaluate(() => dispatchEvent(new Event("focus")));
    await (await conversationRead).finished();
    await page.evaluate(nextFrames);
    reads[next.id]!.release.resolve();
    await pane.getByRole("heading", { name: "Next", level: 1 }).waitFor();
    expect(
      await page.evaluate(() => (globalThis as any).barsWithoutDoc),
    ).toEqual([]);
    await pane.getByRole("button", { name: "Next comment" }).tap();
    await browserExpect(
      pane.locator(".comment-bar-thread .comment-thread"),
    ).toContainText("On the next Doc");
    expect(errors).toEqual([]);
    await context.close();
  },
];

if (import.meta.main) await runBrowserTests([["artifact-comments", tests]]);
