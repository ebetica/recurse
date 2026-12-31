import { expect } from "bun:test";
import type { Browser, Page } from "playwright";
import { expect as browserExpect } from "playwright/test";
declare const window: any;
declare const MutationObserver: any;
import {
  captureErrors,
  postFixture,
  screenshot,
  type BrowserTest,
} from "./harness";
import { recordJumpHighlight } from "./thread_helpers";
import { focusComposer, waitForLayout } from "./app_page";
import {
  checkedHitPoint,
  checkedTap,
  expectHitCorners,
  visibleAndUncovered,
  answerDialog,
} from "./page_checks";
import { renderThemeCss, themeDefaults, themePalettes } from "../../src/themes";
import type { TreeUpdate } from "../../src/shared/tree_protocol";

const shots = process.env.RECURSE_BROWSER_SCREENSHOT_DIR;

function pageAt(
  browser: Browser,
  width: number,
  height = 900,
  touch = width < 700,
) {
  return browser.newPage({
    viewport: { width, height },
    isMobile: touch,
    hasTouch: touch,
  });
}

function deliver(
  page: Page,
  base: string,
  agent: string,
  content: string,
  { id, headers }: { id?: string; headers?: Record<string, string> } = {},
) {
  return page.request.post(`${base}api/conversations/${agent}/deliver`, {
    headers,
    data: { content, client_message_id: id },
  });
}

const sleeping = () =>
  Bun.spawnSync(["pgrep", "-x", "-f", "sleep 31[.]25"]).stdout.toString();

async function startSleepingTurn(page: Page, base: string, agent: string) {
  await page.goto(`${base}#agent=${agent}`);
  await page.locator("#input").fill("Sleep a while.");
  await page.locator("#send").click();
  await page.locator(".working.status-bar").waitFor();
  await browserExpect.poll(sleeping).not.toBe("");
}

export const tests: BrowserTest[] = [
  // Regression: #4110 activity counted create commands instead of accepted spawns.
  async function test_accepted_spawns(browser, base) {
    const { agent } = await postFixture(base, "seed-spawn-counts");
    for (const width of [1280, 412]) {
      const page = await pageAt(browser, width);
      try {
        await page.goto(`${base}#agent=${agent}`);
        await page.getByText("The level was invalid.").waitFor();
        await browserExpect(page.locator(".activity-group-toggle")).toHaveText([
          "Created 3 agents",
          "Ran 1 command",
        ]);
        await screenshot(page, `accepted-spawns-${width}`);
      } finally {
        await page.close();
      }
    }
  },
  // Feature: #3331 Imported Pi history keeps recorded times and inline tool details.
  async function test_imported_pi_history(browser, base) {
    const { agent } = await postFixture(base, "import-recorded-pi");
    const page = await browser.newPage({
      viewport: { width: 1280, height: 900 },
    });
    const errors = captureErrors(page);
    try {
      await page.goto(`${base}#agent=${agent}`);
      const reply =
        'The bash command printed "one", "two", and "three" (with a 2-second pause before "three"), and notes.txt contains the two lines "alpha" and "beta".';
      await page.getByText(reply, { exact: true }).waitFor();
      const view = await page.request.get(
        `${base}api/conversations/${agent}/view?limit=100`,
      );
      expect(view.status()).toBe(200);
      const { blocks } = await view.json();
      expect(
        blocks
          .filter((row: any) => row.role === "assistant" && row.kind === "text")
          .map((row: any) => row.model_time_ms),
      ).toEqual([8068, 8068]);
      const calls = blocks.filter((row: any) => row.kind === "tool_call");
      expect(
        calls.map((row: any) => ({
          name: row.name,
          args: row.args,
          result: row.result,
          artifact: row.artifact_id,
        })),
      ).toEqual([
        {
          name: "bash",
          args: "printf 'one\\ntwo\\n'; sleep 2; echo three",
          result: "one\ntwo\nthree\n",
          artifact: undefined,
        },
        {
          name: "read",
          args: '{"path":"notes.txt"}',
          result: "alpha\nbeta\n",
          artifact: undefined,
        },
      ]);
      await page
        .getByRole("button", { name: "Expand all", exact: true })
        .click();
      await page.getByText("Thought for 8s", { exact: false }).waitFor();
      for (const [input, output] of [
        ["notes.txt", "alpha\nbeta\n"],
        ["printf 'one\\ntwo\\n'; sleep 2; echo three", "one\ntwo\nthree\n"],
      ]) {
        const tool = page.locator(".turn-tool", { hasText: input });
        expect(await tool.locator(".turn-tool-detail").innerText()).toBe(input);
        await tool.locator(".turn-tool-head").click();
        const detail = tool.locator('.tool-payload[aria-label="Output"] pre');
        await detail.waitFor();
        expect(await detail.innerText()).toBe(output);
      }
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  },
  async function test_hook_rewritten_call_shows_what_ran(browser, base) {
    const { agent } = await postFixture(base, "hook-rewritten-call");
    for (const width of [1280, 390]) {
      const page = await pageAt(browser, width, 900, false);
      const errors = captureErrors(page);
      try {
        await page.goto(`${base}#agent=${agent}`);
        await page.getByText("The last two commits are listed.").waitFor();
        await browserExpect(page.locator(".msg.user .bubble")).toHaveText(
          "Show the last two commits.",
        );
        await page
          .getByRole("button", { name: "Expand all", exact: true })
          .click();
        const tool = page.locator(".turn-tool", { hasText: "git log -2" });
        await tool.locator(".turn-tool-head").click();
        const ran = tool.locator(
          '.tool-payload[aria-label="Ran as changed by a hook"]',
        );
        await ran.waitFor();
        expect(await ran.locator("pre").innerText()).toBe(
          "git --no-pager log -2",
        );
        expect(
          await tool
            .locator('.tool-payload[aria-label="Full command"] pre')
            .innerText(),
        ).toBe("git log -2");
        await screenshot(page, `hook-rewritten-call-${width}`);
        expect(errors).toEqual([]);
      } finally {
        await page.close();
      }
    }
  },
  // Regression: #3911 a hook's continuation message rendered as a user bubble.
  async function test_hook_context_shows_the_text_sent(browser, base) {
    const { agent } = await postFixture(base, "hook-context");
    for (const width of [1280, 390]) {
      const page = await pageAt(browser, width);
      const errors = captureErrors(page);
      try {
        await page.goto(`${base}#agent=${agent}`);
        await page.getByText("The tests pass.").waitFor();
        await browserExpect(
          page.locator(".msg.user", { hasText: "Reminder: run the tests." }),
        ).toHaveCount(0);
        const group = page.locator(".activity-group-toggle", {
          hasText: "1 platform note",
        });
        await group.click();
        const notice = page.locator(".platform-interruption");
        await browserExpect(notice).toContainText("Platform message");
        const head = notice.locator(".agent-message-row");
        await expectHitCorners(head, {
          horizontalInset: 1,
          verticalInset: 1,
        });
        await head.click();
        await browserExpect(
          notice.locator(".agent-message-content"),
        ).toHaveText('Hook "remind.ts" (agent): Reminder: run the tests.');
        await screenshot(page, `hook-message-notice-${width}`);
        await browserExpect(
          page.locator(".msg.user", { hasText: "Reminder: run the tests." }),
        ).toHaveCount(0);
        const row = page.getByRole("button", {
          name: "Show text added by hook branch.ts",
        });
        await browserExpect(row).toHaveText("Added by hook branch.ts");
        await browserExpect(row).toHaveAttribute("aria-expanded", "false");
        await browserExpect(page.locator(".hook-context pre")).toHaveCount(0);
        if (width < 700)
          await expectHitCorners(row, {
            horizontalInset: 1,
            verticalInset: 1,
          });
        await screenshot(page, `hook-context-collapsed-${width}`);
        if (width < 700) await checkedTap(row, { x: 1, y: 1 });
        else {
          const { x, y } = await checkedHitPoint(row, { x: 1, y: 1 });
          await page.mouse.click(x, y);
        }
        const text = page.locator(".hook-context pre");
        await browserExpect(text).toBeVisible();
        expect(await text.innerText()).toBe(
          'Hook "branch.ts" (agent): Current branch: main\nUncommitted files: 2\n\nEnvironment set by hooks:\nGIT_BRANCH=main (branch.ts (agent))',
        );
        await screenshot(page, `hook-context-open-${width}`);
        expect(errors).toEqual([]);
      } finally {
        await page.close();
      }
    }
  },
  async function test_imported_pi_compaction_jump(browser, base) {
    const { agent } = await postFixture(base, "import-recorded-pi-compaction");
    const page = await browser.newPage({
      viewport: { width: 1280, height: 900 },
    });
    try {
      await page.goto(`${base}#agent=${agent}`);
      const notice = page.locator(".thread-marker", {
        hasText: "Context compacted at 45k tokens.",
      });
      await notice.waitFor();
      await browserExpect(page.locator(".compacted-activity")).toHaveCount(0);
      const view = await page.request.get(
        `${base}api/conversations/${agent}/view?limit=100`,
      );
      expect(view.ok()).toBe(true);
      const { blocks } = await view.json();
      expect(blocks.filter((row: any) => row.role === "user")).toHaveLength(2);
      expect(blocks.some((row: any) => row.role === "compaction")).toBe(false);
      const replies = blocks.filter(
        (row: any) =>
          row.role === "assistant" && row.text === "Captured message",
      );
      expect(replies).toHaveLength(2);
      const firstReplyAfterCut = replies[1];
      const highlight = await recordJumpHighlight(page);
      await notice
        .getByRole("button", { name: "Jump to first kept message" })
        .click();
      expect(await highlight()).toBe(`row:${firstReplyAfterCut.id}`);
    } finally {
      await page.close();
    }

    const failure = await postFixture(
      base,
      "import-recorded-pi-compaction-failure",
    );
    const failedSession = await browser.newPage({
      viewport: { width: 1280, height: 900 },
    });
    try {
      await failedSession.goto(`${base}#agent=${failure.agent}`);
      const failedNotice = failedSession.locator(".thread-marker", {
        hasText: "Compaction failed: instant-summarizer-error:socket closed",
      });
      await browserExpect(failedNotice).toHaveText(
        "Compaction failed: instant-summarizer-error:socket closed",
      );
      await browserExpect(failedNotice.getByRole("button")).toHaveCount(0);
    } finally {
      await failedSession.close();
    }
  },
  // Regression: #2317 #2515 #3565 show distinct Durable context categories after #2281/#2299; Shift+C preserves desktop layout; #3615 keeps the last text line close to the controls; #3902 shows lifetime token usage.
  async function test_recorded_durable_context_split(browser, base) {
    const { agent, tokens } = await postFixture(base, "seed-durable-context");
    expect(tokens).toBeGreaterThan(0);
    const page = await pageAt(browser, 412, 915);
    try {
      await page.goto(`${base}#agent=${agent}`);
      await page
        .locator("#conv-title")
        .filter({ hasText: "Recorded Durable context" })
        .waitFor();
      const expectCompactGap = async (page: Page) => {
        const gaps = await page.locator("#input").evaluate((field) => {
          const { paddingTop, lineHeight } = getComputedStyle(field);
          const lineBottom =
            field.getBoundingClientRect().top +
            parseFloat(paddingTop) +
            parseFloat(lineHeight);
          return ["#send", "#model-trigger"].map(
            (selector) =>
              field.ownerDocument
                .querySelector(selector)!
                .getBoundingClientRect().top - lineBottom,
          );
        });
        expect(Math.min(...gaps)).toBeGreaterThanOrEqual(0);
        expect(
          Math.max(...gaps),
          `${page.viewportSize()!.width}px: placeholder to Send and effort pill`,
        ).toBeLessThanOrEqual(page.viewportSize()!.width <= 700 ? 16 : 14);
      };
      const expectTokenUsage = async (target: Page) => {
        const section = target.locator("#context-body .token-usage");
        await section.waitFor();
        const view = await target.evaluate(
          async (id) =>
            (await fetch(`/api/conversations/${id}/token-usage`)).json(),
          agent,
        );
        expect(view.own.output).toBeGreaterThan(0);
        const titles = (counts: Record<string, number>) =>
          ["input", "output", "cache_read", "cache_write"].map(
            (key) => `${counts[key]!.toLocaleString("en-US")} tokens`,
          );
        expect(
          await section
            .locator("tbody tr")
            .evaluateAll((rows) =>
              rows.map((row) => [
                row.firstElementChild!.textContent,
                ...[...row.querySelectorAll("td")].map((cell) => cell.title),
              ]),
            ),
        ).toEqual([
          ["This agent", ...titles(view.own)],
          ["Total", ...titles(view.total)],
        ]);
      };
      await focusComposer(page);
      await page.locator("#context-indicator.on").waitFor();
      await waitForLayout(page);
      await expectCompactGap(page);
      const touch = await browser.newPage({
        viewport: { width: 1280, height: 800 },
        hasTouch: true,
      });
      try {
        await touch.goto(`${base}#agent=${agent}`);
        await touch.locator("#context-indicator.on").waitFor();
        await waitForLayout(touch);
        expect(
          await touch.evaluate(() => matchMedia("(pointer: coarse)").matches),
        ).toBe(true);
        await expectCompactGap(touch);
        for (const touchPage of [page, touch]) {
          for (const selector of [
            "#attach",
            "#send",
            "#context-indicator",
            "#model-trigger",
          ])
            await expectHitCorners(touchPage.locator(selector));
        }
        const draft = "Keep this draft.";
        for (const touchPage of [page, touch]) {
          const field = touchPage.locator("#input");
          await field.fill(draft);
          for (const edge of ["left", "right"] as const) {
            await field.blur();
            const point = await field.evaluate((el, edge) => {
              const rect = el.getBoundingClientRect();
              return {
                x: rect[edge] + (edge === "left" ? 2 : -2),
                y: rect.bottom - 2,
              };
            }, edge);
            await touchPage.touchscreen.tap(point.x, point.y);
            await browserExpect(field).toBeFocused();
            await browserExpect(field).toHaveValue(draft);
          }
        }
        await page.locator("#input").fill("");
      } finally {
        await touch.close();
      }
      await page.locator("#context-indicator").click();
      const desktop = await browser.newPage({
        viewport: { width: 1280, height: 900 },
      });
      try {
        await desktop.goto(`${base}#agent=${agent}`);
        await desktop
          .locator("#context-indicator.on")
          .waitFor({ state: "attached" });
        await waitForLayout(desktop);
        await expectCompactGap(desktop);
        await visibleAndUncovered(desktop, "#context-indicator");
        const composer = desktop.locator("#composer");
        const card = await composer.boundingBox();
        await desktop.keyboard.press("Shift+C");
        await visibleAndUncovered(desktop, "#context-close");
        await expectTokenUsage(desktop);
        await screenshot(desktop, "token-usage-1280");
        expect(
          await desktop
            .locator("#context-close")
            .evaluate(
              (button) => button.ownerDocument.activeElement === button,
            ),
        ).toBeTrue();
        await browserExpect(desktop.locator("#conv-controls")).toBeVisible();
        expect(await composer.boundingBox()).toEqual(card);
        await desktop.keyboard.press("Escape");
        await visibleAndUncovered(desktop, "#context-indicator");
        expect(await composer.boundingBox()).toEqual(card);
      } finally {
        await desktop.close();
      }
      const body = page.locator("#context-body");
      await body
        .getByText("The total is provider-reported.", { exact: false })
        .waitFor();
      await expectTokenUsage(page);
      if (shots) {
        await screenshot(page, "durable-context-split");
        await page.setViewportSize({ width: 390, height: 844 });
        await screenshot(page, "token-usage-390");
      }
      expect(await body.innerText()).not.toContain("split is unavailable");
      expect(await body.innerText()).toContain("split is estimated");
      expect(await body.locator(".turn-usage-totals").innerText()).toContain(
        tokens.toLocaleString("en-US"),
      );
      expect(
        await body.locator(".turn-usage-legend > span").allTextContents(),
      ).toEqual([
        "System",
        "User prompts",
        "Messages",
        "Tool calls",
        "Tool outputs",
      ]);
      for (const name of ["Material Dark", "Solarized Light"]) {
        await page.addStyleTag({
          content: renderThemeCss(themePalettes.find((p) => p.name === name)!),
        });
        const colors = await body
          .locator(".turn-usage-dot")
          .evaluateAll((dots) =>
            dots.map(
              (dot) => window.getComputedStyle(dot).backgroundColor as string,
            ),
          );
        expect(new Set(colors).size).toBe(5);
        const rgb = colors.map((color) => color.match(/\d+/g)!.map(Number));
        for (let i = 0; i < rgb.length; i++)
          for (let j = i + 1; j < rgb.length; j++)
            expect(
              Math.hypot(...rgb[i]!.map((v, k) => v - rgb[j]![k]!)),
            ).toBeGreaterThan(80);
        if (shots)
          for (const width of [412, 1280]) {
            await page.setViewportSize({ width, height: 915 });
            await screenshot(
              page,
              `context-${name.replaceAll(" ", "-")}-${width}`,
            );
          }
      }
      expect(
        await body.locator(".turn-usage-bar").getAttribute("aria-label"),
      ).toContain("estimated split");
    } finally {
      await page.close();
    }
  },

  // Regression: #2333 pending platform notes paint; #2514 collapsed headers hide bodies; #3677 waiting skill text stays intact.
  async function test_agent_steer_keeps_status_bar_and_waiting_disclosure(
    browser,
    base,
  ) {
    const { agent, sender, senderToken } = await postFixture(
      base,
      "seed-durable-queued-agent",
    );
    const senderHeaders = {
      "x-loopback-token": senderToken,
      "x-recurse-agent": sender,
      "x-recurse-bundled-tool": "subagent",
    };
    const page = await pageAt(browser, 412, 915);
    const errors = captureErrors(page);
    try {
      await page.goto(`${base}#agent=${agent}`);
      await deliver(page, base, agent, "Run the command.");
      await page.locator(".working.status-bar").waitFor();
      let runningTool = false;
      for (let i = 0; !runningTool && i < 100; i++) {
        const view = await (
          await page.request.get(`${base}api/conversations/${agent}/view`)
        ).json();
        runningTool = view.blocks.some((row: any) => row.running);
        if (!runningTool) await Bun.sleep(50);
      }
      expect(runningTool).toBeTrue();
      const delivered = await deliver(
        page,
        base,
        agent,
        "(turn started by your message)\nCHILD_REPORT: the requested checks passed.",
        { headers: senderHeaders },
      );
      expect(delivered.ok()).toBeTrue();
      const waiting = page.locator(".pending.agent .agent-message-row");
      await waiting.waitFor();
      expect(await waiting.getAttribute("aria-expanded")).toBe("false");
      expect(await waiting.innerText()).toContain("Waiting…");
      expect(await waiting.innerText()).toContain("CHILD_REPORT");
      expect(await waiting.innerText()).not.toContain("turn started");
      expect(await page.locator(".msg.user.pending").count()).toBe(0);
      expect(await page.locator(".status-bar-box.is-queued").count()).toBe(0);
      expect(await page.locator(".working.status-bar").count()).toBe(1);
      await waiting.tap();
      await page
        .locator(".pending.agent .agent-message-content", {
          hasText: "CHILD_REPORT",
        })
        .waitFor();
      expect(await page.locator(".pending.agent").innerText()).not.toContain(
        "turn started",
      );
      const skill =
        "/skill:recurse-settings Show example labels\n[recurse-origin-quoted: agent]\n[example]";
      const queued = await deliver(page, base, agent, skill, {
        headers: senderHeaders,
      });
      expect(queued.ok()).toBeTrue();
      const waitingSkill = page.locator(".pending.agent").nth(1);
      await waitingSkill.locator(".agent-message-row").tap();
      const body = waitingSkill.locator(".agent-message-content");
      await body.waitFor();
      expect((await body.textContent())?.trim()).toBe(skill);
      await postFixture(base, "durable-platform-note");
      const platform = page.locator(".pending.agent .platform-interruption");
      await platform.waitFor();
      expect(await platform.innerText()).toContain("Platform message");
      expect(
        await platform
          .locator(".agent-message-row")
          .getAttribute("aria-expanded"),
      ).toBe("false");
      expect(await platform.locator(".agent-message-body").count()).toBe(0);
      expect(await page.locator(".msg.user.pending").count()).toBe(0);
      await page.getByText("PARENT_COMPLETE", { exact: true }).waitFor();
      await page
        .locator(".pending.agent")
        .first()
        .waitFor({ state: "detached" });
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  },

  // Regression: #4134 a progress update displaced a worker’s final report.
  async function test_worker_finding(browser, base) {
    const { agent } = await postFixture(base, "worker-finding");
    const previews = [];
    for (const width of [1280, 412]) {
      const page = await pageAt(browser, width);
      await page.goto(`${base}#agent=${agent}`);
      const report = page.locator(".worker-report .agent-message-row");
      if (width === 1280) {
        await browserExpect(report).toHaveText("Warm reads took 12 ms.");
        await postFixture(base, "worker-finding", { update: true });
      }
      await report.getByText("2 messages").waitFor();
      previews.push(await report.locator("span").innerText());
      await screenshot(page, `finding-${width}`);
      await page.close();
    }
    expect(previews).toEqual([
      "Warm reads took 12 ms.",
      "Warm reads took 12 ms.",
    ]);
  },

  // Feature: #4217 Parent assignments use the full row below the sender link.
  async function test_parent_assignment(browser, base) {
    const title = "Research/finetuning-policy-checks";
    const brief = `Review the policy checks for the training project. Adding a folder to the shared configuration should enable every check for that folder.

Check the following:
   - Compare the strict lint rules against the existing project settings, including the complexity limits.
   - Verify that the type checker reads the same folder list.

Report any differences and include the commands you ran.`;
    const { agent } = await postFixture(base, "seed-parent-assignment", {
      title,
      brief,
    });
    const aligned = [];
    for (const width of [1280, 412]) {
      const touch = width === 412;
      const page = await pageAt(browser, width);
      try {
        await page.goto(`${base}#agent=${agent}`);
        await page.getByText("I’ll review the checks.").waitFor();
        const report = page.locator(".worker-report");
        const link = report.getByRole("link", { name: title });
        await expectHitCorners(link);
        await screenshot(page, `assignment-${width}`);
        const body = report.locator(".agent-message-content");
        expect(await body.innerText()).toBe(brief);
        const sender = (await report.locator(".report-sender").boundingBox())!;
        const text = (await body.boundingBox())!;
        const { rowRight, bodyRight, textRight } = await report.evaluate(
          (row) => {
            const view = row.ownerDocument.defaultView!;
            const style = view.getComputedStyle(row);
            const line = row.querySelector(".agent-message-body")!;
            const details = line.querySelector(".agent-message-inspect")!;
            return {
              rowRight:
                row.getBoundingClientRect().right -
                parseFloat(style.borderRightWidth) -
                parseFloat(style.paddingRight),
              bodyRight: line.getBoundingClientRect().right,
              textRight:
                details.getBoundingClientRect().left -
                parseFloat(view.getComputedStyle(line).columnGap),
            };
          },
        );
        expect(Math.abs(bodyRight - rowRight)).toBeLessThanOrEqual(1);
        expect(Math.abs(text.x + text.width - textRight)).toBeLessThanOrEqual(
          1,
        );
        aligned.push(text.x === sender.x && text.y >= sender.y + sender.height);
        if (touch) await checkedTap(link);
        else await link.press("Enter");
        await page.waitForURL(`${base}#agent=training`);
      } finally {
        await page.close();
      }
    }
    expect(aligned).toEqual([true, true]);
  },

  // Regression: #4120 #4109 attached messages from removed workers looked like user bubbles.
  async function test_worker_reports(browser, base) {
    const { agent } = await postFixture(base, "seed-worker-reports");
    for (const width of [1280, 412]) {
      const touch = width === 412;
      const page = await pageAt(browser, width);
      try {
        if (!touch)
          expect(
            (await page.request.delete(`${base}api/conversations/audit`)).ok(),
          ).toBeTrue();
        await page.goto(`${base}#agent=${agent}`);
        await page.getByText("Publish the results?").waitFor();
        const reports = page.locator(".worker-report");
        await browserExpect(reports).toHaveCount(3);
        await browserExpect(reports.locator(".report-sender")).toHaveText([
          "Benchmarks",
          "Review",
          "Cache audit (removed)",
        ]);
        await browserExpect(reports.locator(".agent-message-row")).toHaveText([
          "Warm reads are faster. 3 messages",
          "Cache invalidation looks correct.",
          "No stale entries found.",
        ]);
        await browserExpect(
          reports.last().locator(".report-sender a"),
        ).toHaveCount(0);
        await browserExpect(page.locator(".msg.user .bubble")).toHaveText([
          "Check the cache changes.",
        ]);
        await browserExpect(
          page.locator(".activity-group-toggle"),
        ).toContainText("4 agent messages");
        const removed = reports.last().getByRole("button", {
          name: "Show message from Cache audit: No stale entries found.",
        });
        const link = reports.getByRole("link", { name: "Benchmarks" });
        const toggle = reports.first().getByRole("button", {
          name: /3 messages from Benchmarks: Warm reads are faster/,
        });
        if (touch) {
          await expectHitCorners(link);
          await expectHitCorners(toggle);
          await expectHitCorners(removed);
        }
        await screenshot(page, `reports-${width}`);
        if (touch) await toggle.tap();
        else await toggle.press("Enter");
        await browserExpect(
          reports.locator(".agent-message-content"),
        ).toHaveText([
          /^Warm reads are faster\.\nThe median fell from 80 ms to 12 ms\.$/,
          "The cache is warm.",
          "The cold run finished.",
        ]);
        await screenshot(page, `reports-open-${width}`);
        await toggle.click();
        await browserExpect(toggle).toHaveAttribute("aria-expanded", "false");
        await removed.click();
        await browserExpect(
          reports.last().locator(".agent-message-content"),
        ).toContainText("No stale entries found.");
        await link.click();
        await browserExpect(page.locator("#conv-title")).toHaveText(
          "Benchmarks",
        );
      } finally {
        await page.close();
      }
    }
  },

  // Regression: #2275 Durable inspector resolves stored entry, not 404
  async function test_parent_input_inspector_reads_durable_entry(
    browser,
    base,
  ) {
    const { agent, delivered, stored } = await postFixture(
      base,
      "seed-durable-inspector",
    );
    for (const mobile of [true, false]) {
      const page = await pageAt(
        browser,
        mobile ? 390 : 1280,
        mobile ? 844 : 900,
      );
      const errors = captureErrors(page);
      try {
        await page.goto(`${base}#agent=${agent}`);
        const message = page
          .locator(".agent-message")
          .filter({ hasText: "INSPECT_PARENT_INPUT" });
        const response = page.waitForResponse((r) =>
          r.url().includes(`/api/conversations/${agent}/turn-prompt?`),
        );
        await message.locator(".agent-message-inspect").click();
        expect((await response).status()).toBe(200);
        await page.getByText("User input as stored", { exact: true }).waitFor();
        expect(await page.locator("#prompt-body pre").innerText()).toBe(stored);
        expect(stored).not.toBe(delivered);
        expect(await page.locator("#prompt-body").innerText()).not.toContain(
          "Couldn't load",
        );
        expect(errors).toEqual([]);
      } finally {
        await page.close();
      }
    }
  },

  // Regression: #2205 #3569 events clear Stop, the status bar and the running border while reads are held.
  async function test_durable_stop_clears_from_the_events_frame(browser, base) {
    const { agent } = await postFixture(base, "seed-durable-stop");
    const page = await browser.newPage();
    const runningCard = page.locator("#composer-card[data-turn-running]");
    await startSleepingTurn(page, base, agent);
    await browserExpect(runningCard).toHaveCount(1);
    let holding = false;
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    page.on("request", (r) => void (holding ||= r.url().endsWith("/deliver")));
    const reads = RegExp(`/api/conversations/${agent}[?]`);
    await page.route(reads, async (route) => {
      if (holding) await held;
      await route.fallback();
    });
    let releaseStop = () => {};
    const stopHeld = new Promise<void>((resolve) => (releaseStop = resolve));
    await page.route(
      `${base}api/conversations/${agent}/deliver`,
      async (route) => {
        await stopHeld;
        await route.continue();
      },
      { times: 1 },
    );
    try {
      await page.locator("#send.stop").click();
      await page.locator("#send.stop.armed").click();
      await browserExpect(
        page.locator("#status-bar .working.stopping"),
      ).toContainText("Interrupting this turn…");
      await browserExpect(runningCard).toHaveCount(0);
      releaseStop();
      for (const shown of [
        "#conv-status.running",
        "#send.stop",
        `#agent-list .agent[data-id="${agent}"] .working, #conv-titlebar .working, #composer-wrap .working`,
      ])
        await page.waitForFunction(
          (selector) => !document.querySelector(selector),
          shown,
          { timeout: 8_000 },
        );
      await browserExpect(runningCard).toHaveCount(0);
      expect(sleeping()).toBe("");
    } finally {
      releaseStop();
      release();
      await page.close();
    }
  },

  // Regression: #2430 quick Stop must not leave the admitted send looking queued after chrome is idle.
  async function test_quick_stop_clears_thread_with_reads_free(browser, base) {
    const { agent } = await postFixture(base, "seed-durable-stop", {
      agent: "durable-stop-quick",
    });
    const page = await browser.newPage();
    try {
      await startSleepingTurn(page, base, agent);
      await page.locator("#send.stop").click();
      await page.locator("#send.stop.armed").click();
      await page.waitForFunction(
        (selector) => !document.querySelector(selector),
        `#conv-status.running, #send.stop, #agent-list .agent[data-id="${agent}"] .working`,
        { timeout: 8_000 },
      );
      expect(await page.locator("#status-bar .working").count()).toBe(0);
      expect(
        await page
          .locator("#messages")
          .getByText("Sleep a while.", { exact: true })
          .count(),
      ).toBe(1);
      expect(sleeping()).toBe("");
    } finally {
      await page.close();
    }
  },

  // Regression: #2172 cleared Durable view paints later messages; #2357 resets context; #3677 preserves authored skill text.
  async function test_durable_message_after_clear_is_visible_without_reload(
    browser,
    base,
  ) {
    const { agent } = await postFixture(base, "seed-durable-clear");
    const page = await browser.newPage();
    const errors = captureErrors(page);
    let releaseContext!: () => void;
    let releaseTree!: () => void;
    const heldContext = new Promise<void>((resolve) => {
      releaseContext = resolve;
    });
    const heldTree = new Promise<void>((resolve) => {
      releaseTree = resolve;
    });
    try {
      await page.route(
        `${base}api/conversations/${agent}/context-usage`,
        async (route) => {
          const response = await route.fetch();
          await heldContext;
          await route.fulfill({ response });
        },
      );
      await page.goto(`${base}#agent=${agent}`, {
        waitUntil: "domcontentloaded",
      });
      await page.locator("#input").waitFor();
      const before = await deliver(page, base, agent, "before-clear", {
        id: "before-clear",
      });
      expect(before.ok()).toBeTrue();
      await page.getByText("Before Durable clear.", { exact: true }).waitFor();
      await page.locator("#conv-status.running").waitFor({ state: "detached" });
      await focusComposer(page);
      const tokens = page.locator("#context-indicator");
      await browserExpect(tokens).toBeVisible();
      await browserExpect(tokens).toHaveAttribute(
        "aria-label",
        /^Latest provider context: .*tokens used/,
      );
      await page.route(`${base}api/tree`, async (route) => {
        const response = await route.fetch();
        await heldTree;
        await route.fulfill({ response });
      });
      await page.locator("#input").fill("/clear");
      const cleared = page.waitForResponse(
        `${base}api/conversations/${agent}/clear`,
      );
      await page
        .locator("#skill-menu .skill-option.action", { hasText: "/clear" })
        .click();
      await answerDialog(page, "Clear");
      expect((await cleared).ok()).toBeTrue();
      await page
        .getByText("Before Durable clear.", { exact: true })
        .waitFor({ state: "detached" });
      await focusComposer(page);
      await browserExpect(page.locator("#context-control")).toBeHidden();
      const skill =
        "/skill:recurse-settings Show example labels\n[recurse-origin-quoted: agent]\n[example]";
      const after = await deliver(page, base, agent, skill, {
        id: "after-clear",
      });
      expect(after.ok()).toBeTrue();
      await page
        .getByText("After Durable clear.", { exact: true })
        .waitFor({ timeout: 10_000 });
      expect(
        (await page.locator(".msg.user .bubble").textContent())?.trim(),
      ).toBe(skill);
      const freshView = page.waitForResponse(
        (response) =>
          new URL(response.url()).pathname ===
          `/api/conversations/${agent}/view`,
      );
      await page.evaluate(() => window.dispatchEvent(new Event("pageshow")));
      expect((await (await freshView).json()).status).toBe("ready");
      await waitForLayout(page);
      await page.locator(`#agent-list .agent[data-id="${agent}"]`).click();
      await waitForLayout(page);
      await focusComposer(page);
      await browserExpect(page.locator("#context-control")).toBeHidden();
      expect(
        await page.getByText("Before Durable clear.", { exact: true }).count(),
      ).toBe(0);
      expect(errors).toEqual([]);
    } finally {
      releaseContext();
      releaseTree();
      await page.unrouteAll({ behavior: "wait" });
      await page.close();
    }
  },

  // Regression: #4108 failed turns had no error marker in the agent list; #4123 failure notes showed only an HTTP status; #4383 a usage-limit error did not say when the limit resets.
  async function test_durable_refused_turn_is_left_out_and_resent(
    browser,
    base,
  ) {
    for (const [kind, marker, errorMessage, expected] of [
      [
        "bad-request",
        "400:",
        '400: {"message":"Invalid project (scripted)","headers":{"x-private":"omit"}}',
        "400: Invalid project (scripted)",
      ],
      [
        "auth",
        "",
        '401: {"message":"Invalid session for alice@example.com"}',
        "Provider durable-rejected-auth rejected the API key. Check it in Settings.",
      ],
      [
        "wrapped-auth",
        "",
        "400: OpenAI API error (401) for alice@example.com",
        "Provider durable-rejected-wrapped-auth rejected the API key. Check it in Settings. Pick an effort level again for this conversation.",
      ],
      [
        "wrapped-bad-request",
        "",
        '401: {"message":"OpenAI API error (400) for alice@example.com"}',
        "The configured API key was rejected. Check it in Settings.",
      ],
      [
        "detail-limit",
        "400:",
        `400: {"padding":"${"🌐".repeat(500)}","message":"Outside the tooltip"}`,
        "400:",
      ],
      [
        "credentials",
        "400:",
        '400: {"message":"Invalid token example123"}',
        "400:",
      ],
      [
        "api-key",
        "400:",
        '400: {"message":"API key example123 is invalid."}',
        "400:",
      ],
      [
        "no-status",
        "",
        '{"error":{"message":"Project unavailable. Contact support."}}',
        "Project unavailable.",
      ],
      [
        "usage-limit",
        "It resets around",
        "You have hit your ChatGPT usage limit (pro plan). Try again in ~6439 min.",
      ],
      ["refusal", "refused"],
      ["overloaded", "(4 attempts)"],
    ] as const) {
      const { agent } = await postFixture(base, "seed-durable-rejected", {
        agent: `durable-rejected-${kind}`,
        kind,
        errorMessage,
      });
      const page = await pageAt(browser, 1280, 800);
      const errors = captureErrors(page);
      await page.goto(`${base}#agent=${agent}`, {
        waitUntil: "domcontentloaded",
      });
      await page.locator("#input").waitFor();
      const first = await deliver(page, base, agent, "First question", {
        id: `${kind}-1`,
      });
      expect(first.ok()).toBeTrue();
      await page.getByText("First answer.", { exact: true }).waitFor();
      await page.locator("#conv-status.running").waitFor({ state: "detached" });
      const rejected = await deliver(page, base, agent, "Rejected question", {
        id: `${kind}-2`,
      });
      expect(rejected.ok()).toBeTrue();
      const note = page.locator(".msg.assistant .error-note");
      await note.filter({ hasText: marker }).waitFor({ timeout: 30_000 });
      const row = page.locator(`#agent-list .agent[data-id="${agent}"]`);
      await browserExpect(row.locator(".agent-state.error")).toBeVisible();
      expect(await note.count()).toBe(1);
      expect(await page.getByText("the model will see it").count()).toBe(0);
      expect(
        await page.getByRole("button", { name: "Remove from context" }).count(),
      ).toBe(0);
      if (kind === "refusal") {
        const refused = page.locator(".activity-boundary.refused");
        await refused.waitFor();
        expect(await refused.locator(".refused-note").innerText()).toContain(
          "The model refused to complete the request.",
        );
        expect(
          await refused.getByText("Rejected question", { exact: true }).count(),
        ).toBe(1);
      } else if (kind === "usage-limit") {
        const limit = "You have hit your ChatGPT usage limit (pro plan). It";
        const text = await note.innerText();
        const reset = text.slice(`${limit} resets around `.length, -1);
        expect(text).toBe(`${limit} resets around ${reset}.`);
        expect(reset).toMatch(/^[A-Z][a-z]{2} \d{1,2}, \d{1,2}:\d{2}\s[AP]M$/);
        const failed = Date.now();
        for (const [minutes, outcome] of [
          [6439 - 300, `resets in about 5 hours (${reset}).`],
          [6439 - 90, `resets in about 90 minutes (${reset}).`],
          [6439 + 10, `was due to reset around ${reset}.`],
        ] as const) {
          const later = await browser.newPage();
          await later.clock.setFixedTime(failed + minutes * 60_000);
          await later.goto(`${base}#agent=${agent}`, {
            waitUntil: "domcontentloaded",
          });
          await browserExpect(
            later.locator(".msg.assistant .error-note"),
          ).toHaveText(`${limit} ${outcome}`);
          await later.close();
        }
      } else {
        expect(await page.locator(".activity-boundary.refused").count()).toBe(
          0,
        );
        expect(await note.innerText()).toBe(
          expected ??
            `Provider ${agent} returned a server error. Try again. (4 attempts)`,
        );
      }
      if (kind === "bad-request")
        await browserExpect(note).toHaveAttribute("title", errorMessage);
      for (const [name, options] of [
        ["desktop", { viewport: { width: 1280, height: 800 } }],
        [
          "phone",
          {
            viewport: { width: 412, height: 844 },
            isMobile: true,
            hasTouch: true,
          },
        ],
      ] as const) {
        if (!shots) break;
        const view = await browser.newPage(options);
        await view.goto(`${base}#agent=${agent}`, {
          waitUntil: "domcontentloaded",
        });
        await view.locator(".msg.assistant .error-note").waitFor();
        await screenshot(view, `durable-rejected-${kind}-${name}`);
        if (kind === "refusal" && name === "desktop") {
          await view.addStyleTag({
            content: renderThemeCss(
              themePalettes.find((p) => p.name === themeDefaults.light)!,
            ),
          });
          await screenshot(view, `durable-rejected-${kind}-${name}-light`);
        }
        await view.close();
      }
      if (kind === "refusal") {
        await page.locator("#input").fill("Draft");
        await page.getByRole("button", { name: "Resend" }).click();
        expect(await page.locator("#input").inputValue()).toBe(
          "Draft\n\nRejected question",
        );
        await page.locator("#input").fill("Next question");
      } else await page.locator("#input").fill("Next question");
      await page.locator("#input").press("Enter");
      try {
        await browserExpect(row.locator(".agent-state.running")).toBeVisible();
      } finally {
        await postFixture(base, "release", { agent });
      }
      await page
        .getByText(
          kind === "refusal"
            ? "The rejected question is not in my context."
            : "The rejected question is in my context.",
          { exact: true },
        )
        .waitFor({ timeout: 10_000 });
      await browserExpect(row.locator(".agent-state.idle")).toBeVisible();
      await browserExpect(row.locator(".agent-state.error")).toHaveCount(0);
      expect(errors).toEqual([]);
      await page.close();
    }
  },

  // Regression: #4095 replies closed the Context window; #2357 running controls stay above Thinking without usage; #3115 older backends retain the count and width during refresh.
  async function test_durable_turn_streams_and_reloads(browser, base) {
    const { agent } = await postFixture(base, "seed-durable");
    const page = await browser.newPage({
      viewport: { width: 412, height: 915 },
    });
    const errors = captureErrors(page);
    const eventCodings = new Set<string>();
    page.on("response", (response) => {
      if (response.url().includes(`/api/conversations/${agent}/events`))
        eventCodings.add(response.headers()["content-encoding"] ?? "identity");
    });
    await page.goto(`${base}#agent=${agent}`, {
      waitUntil: "domcontentloaded",
    });
    await page.locator("#composer, textarea").first().waitFor();
    const contextButton = page.locator("#context-indicator");
    const contextLabel = () => contextButton.getAttribute("aria-label");
    await page.route(`${base}api/tree`, async (route) => {
      const response = await route.fetch();
      if (!response.ok()) return route.fulfill({ response });
      type ContextRow = { id: string; agent?: { context?: unknown } };
      const tree = (await response.json()) as
        | ContextRow[]
        | TreeUpdate<ContextRow>;
      const rows = Array.isArray(tree)
        ? tree
        : "changed" in tree
          ? tree.changed
          : [];
      for (const row of rows)
        if (row.id === agent && row.agent) delete row.agent.context;
      await route.fulfill({ response, json: tree });
    });
    let previous!: string;
    let tokenWidth!: number;
    let releaseRefresh!: () => void;
    const refreshGate = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    let refreshCaptured = false;
    await page.route(
      `${base}api/conversations/${agent}/context-usage`,
      async (route) => {
        const label = await contextLabel();
        if (!label || refreshCaptured) {
          await route.continue();
          return;
        }
        refreshCaptured = true;
        previous = label;
        await contextButton.waitFor();
        tokenWidth = await contextButton.evaluate(
          (node) => node.getBoundingClientRect().width,
        );
        const response = await route.fetch();
        await page.evaluate(() => {
          Object.assign(window, { contextRefreshHeld: true });
        });
        await refreshGate;
        await route.fulfill({ response });
      },
    );
    const sent = await deliver(page, base, agent, "List the files.", {
      id: "durable-1",
    });
    expect(sent.ok()).toBe(true);
    await page.getByText("List the files.", { exact: true }).waitFor();
    await page
      .locator('.working .status-bar-label[title="Listing the files"]')
      .waitFor({ timeout: 10_000 });
    await screenshot(page, "running-footer");
    await page.evaluate(() => {
      const samples: unknown[] = [];
      const sample = () => {
        const block = document.querySelector(".activity-boundary.current");
        if (!block) throw new Error("Running block disappeared");
        const footer = block.querySelector(".turn-foot");
        const working = document.querySelector("#status-bar .working");
        samples.push({
          controls: Boolean(footer?.querySelector(".turn-expand")),
          usage: Boolean(footer?.querySelector(".turn-tokens")),
          above: Boolean(
            footer &&
            working &&
            footer.getBoundingClientRect().bottom <=
              working.getBoundingClientRect().top,
          ),
        });
      };
      sample();
      const observer = new MutationObserver(sample);
      observer.observe(document.querySelector("#messages")!, {
        childList: true,
        subtree: true,
      });
      Object.assign(window, {
        footerSamples: samples,
        footerObserver: observer,
      });
    });
    await page.locator(".activity-group-toggle").first().click();
    await page.locator(".turn-series-toggle").first().click();
    await page.locator(".turn-tool").first().click();
    await page.getByText("tick 1").first().waitFor({ timeout: 10_000 });
    await focusComposer(page);
    await contextButton.waitFor();
    await screenshot(page, "durable-tool-running");
    await page.getByText("tick 2").first().waitFor({ timeout: 10_000 });
    await page.waitForFunction(
      () =>
        (window as unknown as { contextRefreshHeld?: boolean })
          .contextRefreshHeld,
    );
    await screenshot(page, "context-refresh");
    const duringRefresh = await contextLabel();
    const duringWidth = await contextButton.evaluate(
      (node) => node.getBoundingClientRect().width,
    );
    releaseRefresh();
    expect(previous).toMatch(
      /^Latest provider context: .+ tokens used(?:; context limit unavailable)?\. Open context details\.$/,
    );
    expect(duringRefresh).toBe(previous);
    expect(duringWidth).toBe(tokenWidth);
    await page.unrouteAll({ behavior: "wait" });
    const samples = await page.evaluate(() => {
      const captured = window as unknown as {
        footerSamples: unknown[];
        footerObserver: { disconnect(): void };
      };
      captured.footerObserver.disconnect();
      return captured.footerSamples;
    });
    expect(samples.length).toBeGreaterThan(1);
    expect(samples).toEqual(
      samples.map(() => ({ controls: true, usage: false, above: true })),
    );
    const point = await checkedHitPoint(contextButton);
    await page.mouse.click(point.x, point.y);
    const totals = page.locator("#context-body .turn-usage-totals");
    await totals.waitFor();
    const selected = await totals.evaluate((node) => {
      window.getSelection().selectAllChildren(node);
      return node.textContent;
    });
    await postFixture(base, "release", { agent, gate: "reply" });
    await page
      .getByText("Durable answer: the command", { exact: false })
      .first()
      .waitFor();
    expect(
      await page
        .getByText("This sentence streams slowly so the live answer shows.")
        .count(),
    ).toBe(0);
    const partial = await (
      await page.request.get(`${base}api/conversations/${agent}/view?limit=50`)
    ).json();
    const next = await page.evaluate(
      async ({ url, id }) => {
        const abort = new AbortController();
        const response = await fetch(url, {
          headers: { "Last-Event-ID": id },
          signal: abort.signal,
        });
        const reader = response.body!.getReader();
        const decoder = new TextDecoder();
        let text = "";
        while (
          !/"text_from": ?[1-9]/.test(text) &&
          !/"turn_status":"(?!running)/.test(text)
        ) {
          const { value, done } = await reader.read();
          if (done) break;
          text += decoder.decode(value, { stream: true });
        }
        abort.abort();
        return text;
      },
      {
        url: `${base}api/conversations/${agent}/events?text_deltas=true`,
        id: `${partial.instance_id}:${partial.revision}`,
      },
    );
    expect(next).toMatch(/"text_from": ?[1-9]/);
    await screenshot(page, "durable-streaming");
    await page
      .getByText("This sentence streams slowly so the live answer shows.", {
        exact: false,
      })
      .first()
      .waitFor({ timeout: 15_000 });
    expect(eventCodings).toContain("gzip");
    const answer = page
      .locator(".msg.assistant .content", { hasText: "Durable answer" })
      .first();
    expect((await answer.innerText()).trim()).toBe(
      "Durable answer: the command printed two ticks. " +
        "It ran in the work directory. ".repeat(12) +
        "This sentence streams slowly so the live answer shows.",
    );
    await page.locator("#conv-status.running").waitFor({ state: "detached" });
    await browserExpect(totals).toBeVisible();
    expect(await page.evaluate(() => window.getSelection().toString())).toBe(
      selected,
    );
    await screenshot(page, "context-reply-412");
    const close = await checkedHitPoint(page.locator("#context-close"));
    await page.mouse.click(close.x, close.y);
    await browserExpect(totals).toBeHidden();
    const block = page
      .locator("#messages > .activity-boundary")
      .filter({ hasText: "Durable answer" });
    const foot = block.locator(".turn-foot");
    await foot.waitFor();
    const view = await (
      await page.request.get(`${base}api/conversations/${agent}/view?limit=50`)
    ).json();
    const replies = view.blocks.filter((b: any) => b.usage);
    expect(replies.length).toBe(2);
    const total = replies.reduce(
      (sum: number, b: any) =>
        sum +
        b.usage.input +
        b.usage.output +
        b.usage.cacheRead +
        b.usage.cacheWrite,
      0,
    );
    const title = await foot.locator(".turn-tokens").getAttribute("title");
    const shown = /^View activity token usage: ([\d.]+)k model tokens$/.exec(
      title ?? "",
    );
    expect(Math.abs(Number(shown?.[1]) * 1000 - total)).toBeLessThan(50);
    const groups = block.locator(".activity-group-toggle");
    const states = () =>
      groups.evaluateAll((nodes) =>
        nodes.map((node) => node.getAttribute("aria-expanded")),
      );
    expect(await states()).toEqual(["true"]);
    await groups.first().click();
    expect(await states()).toEqual(["false"]);
    await foot.locator(".turn-expand").click();
    expect(await states()).toEqual(["true"]);
    await block.locator(".turn-tool").first().waitFor();
    expect(await block.locator(".turn-thinking-toggle").count()).toBe(1);
    await screenshot(page, "durable-expanded");
    await foot.locator(".turn-expand").click();
    expect(await states()).toEqual(["false"]);
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.locator("#scroll").click({ position: { x: 5, y: 5 } });
    await page.keyboard.press("v");
    expect(await states()).toEqual(["true"]);
    await page.keyboard.press("v");
    expect(await states()).toEqual(["false"]);
    await page.reload();
    await page
      .getByText("This sentence streams slowly so the live answer shows.", {
        exact: false,
      })
      .first()
      .waitFor();
    await page.getByText("List the files.", { exact: true }).waitFor();
    await page.context().setOffline(true);
    const again = await fetch(`${base}api/conversations/${agent}/deliver`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        content: "Again.",
        client_message_id: "durable-2",
      }),
    });
    expect(again.ok).toBe(true);
    await Bun.sleep(1500);
    await page.context().setOffline(false);
    await page
      .getByText("Second durable answer.", { exact: true })
      .waitFor({ timeout: 20_000 });
    if (shots) {
      const open = async (name: string) => {
        await screenshot(page, `${name}-final`);
        await page.locator(".activity-group-toggle").first().click();
        await page.locator(".turn-series-toggle").first().click();
        await screenshot(page, `${name}-open`);
      };
      await open("durable");
    }
    expect(errors).toEqual([]);
  },
];
