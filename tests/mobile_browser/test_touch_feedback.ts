import { expect } from "bun:test";
import type { Locator, Page } from "playwright";
import { expect as browserExpect } from "playwright/test";
import {
  openPage,
  postFixture,
  runBrowserTests,
  screenshot,
  type BrowserTest,
} from "./harness";
import {
  gotoRoot,
  openSettingsPanel,
  showAgentList,
  waitForLayout,
} from "./app_page";
import {
  mockConversation,
  summary,
  turn,
  TURN_TOTAL_USAGE as usage,
} from "./conversation_mock";
import { checkedHitPoint, expectHitCorners } from "./page_checks";
import { showCategory } from "./settings_support";
import { routeArtifacts } from "./artifact_support";

async function visibleFieldSizes(
  page: Page,
): Promise<Array<{ field: string; size: number }>> {
  return page
    .locator(
      'textarea, select, input:not([type="button"], [type="submit"], [type="reset"], [type="image"], [type="checkbox"], [type="radio"], [type="range"], [type="color"], [type="file"], [type="hidden"])',
    )
    .filter({ visible: true })
    .evaluateAll((fields) =>
      fields.map((field) => ({
        field: field.id || field.className,
        size: parseFloat(
          field.ownerDocument.defaultView!.getComputedStyle(field).fontSize,
        ),
      })),
    );
}

function paint(control: Locator) {
  return control.evaluate((el) => {
    const style = el.ownerDocument.defaultView!.getComputedStyle(el);
    return { background: style.backgroundColor, filter: style.filter };
  });
}

async function tapPaint(page: Page, cid: string) {
  await page.locator("#menu-btn").tap();
  const settings = page.locator("#sidebar:not([inert]) #settings-btn");
  const settingsResting = await paint(settings);
  await settings.tap();
  await page.getByRole("button", { name: "Close settings" }).tap();
  expect(await paint(settings)).toEqual(settingsResting);
  await page.locator(`.agent[data-id="${cid}"]`).tap();
  const attach = page.locator("#attach");
  await attach.scrollIntoViewIfNeeded();
  const box = (await attach.boundingBox())!;
  const resting = await paint(attach);
  const touch = await page.context().newCDPSession(page);
  const hold = async () => {
    await touch.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x: box.x + box.width / 2, y: box.y + box.height / 2 }],
    });
    await browserExpect.poll(() => paint(attach)).not.toEqual(resting);
  };
  await hold();
  await Promise.all([
    page.waitForEvent("filechooser"),
    touch.send("Input.dispatchTouchEvent", {
      type: "touchEnd",
      touchPoints: [],
    }),
  ]);
  expect(await paint(attach)).toEqual(resting);
  await page.mouse.move(0, 0);
  expect(await paint(attach)).toEqual(resting);
  await hold();
  await touch.send("Input.dispatchTouchEvent", {
    type: "touchCancel",
    touchPoints: [],
  });
  expect(await paint(attach)).toEqual(resting);
}

function footerThread() {
  const t = turn("touch", "Earlier question", "Footer answer.", {
    cursor: 100,
  });
  t.summary = summary({ tools: 1, usage });
  t.segments = [
    {
      user: [
        {
          kind: "user",
          offset: 110,
          role: "user",
          content: "Earlier question",
          ts: 1,
        },
      ],
      tools: [
        {
          call_id: "touch:c0",
          name: "read",
          input: '{"path":"context.txt"}',
          result: "Earlier context.",
        },
      ],
      assistant: {
        id: "touch:a0",
        kind: "assistant",
        offset: 120,
        role: "assistant",
        final: false,
        content: "Earlier context.",
      },
      summary: summary(),
    },
    {
      user: [],
      tools: [],
      assistant: {
        id: "touch:a1",
        kind: "assistant",
        offset: 130,
        role: "assistant",
        final: true,
        content: "Footer answer.",
        usage,
      },
      summary: summary({ tools: 1 }),
    },
  ];
  return {
    id: "main",
    title: "Touch targets",
    status: "idle",
    msg_count: 2,
    window_cursor: 0,
    turns: [t],
  };
}

async function expectFooterPairTargets(page: Page) {
  const tokens = page.locator(".turn-foot .turn-tokens");
  const expand = page.locator(".turn-foot .turn-expand");
  const box = (await tokens.boundingBox())!;
  const expandLeft = (await expand.boundingBox())!.x;
  const half = (expandLeft - box.x - box.width) / 2;
  const width = box.width;
  for (const y of [box.height / 2 - 21, box.height / 2 + 21]) {
    for (const x of [width + half - 43, width + half - 1])
      await checkedHitPoint(tokens, { x, y });
    for (const x of [1 - half, 43 - half])
      await checkedHitPoint(expand, { x, y });
  }
}

export const tests: BrowserTest[] = [
  async function test_touch_controls_have_44px_targets(browser, base) {
    for (const [width, height] of [
      [390, 844],
      [1024, 768],
    ]) {
      const phone = width < 700;
      const { context, page } = await openPage(browser, {
        viewport: { width, height },
        hasTouch: true,
        isMobile: phone,
      });
      try {
        await mockConversation(page, base, "main", footerThread);
        await routeArtifacts(page, base);
        await gotoRoot(page, base);
        await page.locator(".turn-foot .turn-expand").waitFor();
        await waitForLayout(page);
        await screenshot(page, `touch-targets/${width}-thread`);
        for (const id of ["#attach", "#send", "#model-trigger"])
          await expectHitCorners(page.locator(id), 44, {
            centerOnHitArea: true,
          });
        await expectHitCorners(page.locator("#input"), 36, {
          centerOnHitArea: true,
        });
        await expectHitCorners(page.locator(".prompt-banner-row"));
        await expectFooterPairTargets(page);
        await expectHitCorners(page.locator(".activity-group-toggle"), 26, {
          centerOnHitArea: true,
        });
        if (!phone) {
          await expectHitCorners(page.locator(".dv-default-tab-action"));
          await expectHitCorners(page.locator(".dv-tab"), 44, {
            centerOnHitArea: true,
          });
          await expectHitCorners(page.locator("#shortcut-pane > summary"));
        }
        await page.goto(`${base}#artifact=browser-artifact`);
        await page.locator("#artifact-picker").waitFor();
        await waitForLayout(page);
        await expectHitCorners(page.locator("#artifact-picker"));
        await screenshot(page, `touch-targets/${width}-artifact`);
        await gotoRoot(page, base);
        await page.locator(".turn-foot .turn-expand").waitFor();
        await showAgentList(page);
        await expectHitCorners(page.locator(".tree-section-toggle").first());
        await openSettingsPanel(page);
        await showCategory(page, "models");
        await expectHitCorners(
          page.getByRole("slider", { name: "Reasoning for level 1" }),
        );
        await expectHitCorners(
          page
            .locator("label.item.check", {
              has: page.locator("input.switch"),
            })
            .first(),
        );
      } finally {
        await context.close();
      }
    }
  },
  // Regression: #3693 touch fields must not zoom and Attach must show feedback only while pressed.
  async function test_touch_fields_and_tap_feedback(browser, base) {
    const { cid } = await postFixture(base, "seed-changes-base");
    const { context, page } = await openPage(browser, {
      viewport: { width: 412, height: 915 },
      touch: true,
    });
    try {
      await page.goto(`${base}#agent=${cid}`);
      await page
        .getByText("Show the branch's changes", { exact: true })
        .waitFor();
      await waitForLayout(page);
      const composer = page.locator("#input");
      await composer.tap();
      await browserExpect(composer).toBeFocused();
      expect(
        await composer.evaluate(
          (el) => el.ownerDocument.defaultView!.visualViewport!.scale,
        ),
      ).toBe(1);
      await screenshot(page, "touch-feedback/412-composer-focused");
      const composerFields = await visibleFieldSizes(page);
      await browserExpect(page.locator("#attach")).toHaveCSS(
        "-webkit-tap-highlight-color",
        "rgba(0, 0, 0, 0)",
      );
      await tapPaint(page, cid);
      await composer.fill("/revive");
      await page
        .locator("#skill-menu .skill-option.action", { hasText: "/revive" })
        .tap();
      await page.locator("#agent-finder-query").waitFor();
      const finderFields = await visibleFieldSizes(page);
      await page.keyboard.press("Escape");
      await page.locator("#pane-fab").tap();
      await page.locator('.pane-menu-item[data-pane="diff"]').tap();
      const pane = page.locator('.pane-col[data-pane="diff"]');
      await pane.locator(".diff-row.add > .diff-num").last().tap();
      await pane.locator(".diff-line-input").waitFor();
      const commentFields = await visibleFieldSizes(page);
      expect(composerFields.some(({ field }) => field === "input")).toBe(true);
      expect(
        finderFields.some(({ field }) => field === "agent-finder-query"),
      ).toBe(true);
      expect(
        commentFields.some(({ field }) => field.includes("diff-line-input")),
      ).toBe(true);
      const fields = [...composerFields, ...finderFields, ...commentFields];
      expect(fields.filter(({ size }) => size < 16)).toEqual([]);
    } finally {
      await context.close();
    }
  },
];
if (import.meta.main) await runBrowserTests([["touch-feedback", tests]]);
