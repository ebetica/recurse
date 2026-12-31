// Check app pages under the pane sandbox, offline (the pane itself has network).
// Report source-mapped errors, control failures, blocked loads and screenshots.
// Chromium checks run in the commit publisher with private HOME/temp, no keys.
// Browser group closes on completion or the overall deadline.

import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Browser, Page } from "playwright";
import { ARTIFACT_APP_PAGE_CSP } from "../protocol";
import { ArtifactError } from "./store";
import { themedHtml } from "./theme";
import { APP_STATE_SCRIPT } from "./app_state_script";
import { locate, prependToHead, appSourceMap } from "./page/index";
import { currentTheme } from "recurse/theme";

export const PAGE_URL = "https://artifact-check.invalid/";
const FRAME = /artifact-check\.invalid\/:(\d+):(\d+)/gu;
const WIDTHS = { wide: 1200, narrow: 390 } as const;
const VIEWPORT_HEIGHT = 800;
const MAX_SHOT_HEIGHT = 3_000;
const QUIET_MS = 300;
const SETTLE_MAX_MS = 3_000;
const MAX_CLICKS = 12;
const MAX_ISSUES = 40;
const MAX_MESSAGE = 500;
export const DEADLINE_MS = 90_000;
const CONTROLS =
  'button, [role="button"], [role="tab"], summary, input[type="checkbox"], input[type="radio"]';

/** The browser could not run, so the page was not checked. */
export class ArtifactCheck extends ArtifactError {}

/** Say what to install when Chromium cannot launch; tests/check.sh uses the same commands. */
function launchFailure(error: string): string {
  // Invariant: The loader and Playwright's boxed host check both name libraries.
  const libraries = [
    ...new Set(
      [
        ...error.matchAll(
          /(lib[\w.+-]+\.so[\w.]*)(?:: cannot open shared object file|\s+║)/gu,
        ),
      ].map((match) => match[1]!),
    ),
  ];
  if (libraries.length || /missing dependencies/iu.test(error))
    return `the browser could not start: missing system libraries${libraries.length ? ` such as ${libraries.slice(0, 5).join(", ")}` : ""}; install them with \`bun x playwright install --with-deps chromium\` in $RECURSE_SRC (needs root)`;
  if (/Executable doesn't exist|playwright install(?!-deps)/iu.test(error))
    return "Chromium for Playwright is not installed; run `bun x playwright install chromium` in $RECURSE_SRC";
  return "the browser could not start";
}

export interface CheckIssue {
  level: "error" | "warning";
  message: string;
  /** Source file:line:column, when the source map names one. */
  source?: string;
  /** The click that raised it; absent while the page loads. */
  after?: string;
  /** The slides and elements that have it. */
  at?: string[];
  fix?: string;
}

type Width = keyof typeof WIDTHS;

interface CheckReport {
  ok: boolean;
  issues: CheckIssue[];
  screenshots: Record<Width, string>;
  layout: Record<
    Width,
    { height: number; blank: boolean; scrolls_sideways: boolean }
  >;
  clicked: string[];
}

const FIXES: readonly (readonly [RegExp, string])[] = [
  [
    /localStorage|sessionStorage|cookie|indexedDB/iu,
    "Browser storage needs a real origin; use window.recurse.setState.",
  ],
];

/**
 * Wait until the page stops changing its DOM (chart libraries animate their
 * first draw), so a screenshot shows the finished page.
 */
function settle(page: Page): Promise<void> {
  return page.evaluate(
    ([quiet, max]: number[]) =>
      new Promise<void>((done) => {
        let timer: ReturnType<typeof setTimeout>;
        const observer = new (globalThis as any).MutationObserver(() => {
          clearTimeout(timer);
          timer = setTimeout(finish, quiet);
        });
        const finish = () => {
          observer.disconnect();
          done();
        };
        observer.observe((globalThis as any).document, {
          subtree: true,
          childList: true,
          attributes: true,
          characterData: true,
        });
        timer = setTimeout(finish, quiet);
        setTimeout(finish, max);
      }),
    [QUIET_MS, SETTLE_MAX_MS],
  );
}

// Run Chromium with a private HOME in `outDir` and no other environment.
// It is closed when `run` ends or at the deadline, whichever comes first.
export async function withCheckBrowser(
  outDir: string,
  deadlineMs: number,
  run: (browser: Browser) => Promise<void>,
): Promise<void> {
  const { chromium } = await import("playwright");
  await mkdir(outDir, { recursive: true });
  const home = await mkdtemp(join(outDir, ".browser-"));
  let browser: Browser;
  try {
    browser = await chromium.launch({
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: home,
        TMPDIR: home,
      },
    });
  } catch (error) {
    await rm(home, { recursive: true, force: true });
    throw new ArtifactCheck(launchFailure(String(error)));
  }
  let late = false;
  const deadline = setTimeout(() => {
    late = true;
    void browser.close();
  }, deadlineMs);
  try {
    await run(browser);
  } catch (error) {
    if (late || !browser.isConnected())
      throw new ArtifactCheck(
        `the check did not finish within ${deadlineMs / 1000}s`,
      );
    const reason = String((error as Error)?.message ?? error).split("\n", 1)[0];
    throw new ArtifactCheck(`the check failed: ${reason}`);
  } finally {
    clearTimeout(deadline);
    await browser.close();
    await rm(home, { recursive: true, force: true });
  }
}

// Check a built page. `sourceMap` is Bun's external map for that build.
// Screenshots are written to `outDir` as wide.png and narrow.png. The whole
// check, page loads included, ends within `deadlineMs`.
export async function checkPage(
  html: Buffer,
  sourceMap: string | null,
  outDir: string,
  { deadlineMs = DEADLINE_MS }: { deadlineMs?: number } = {},
): Promise<CheckReport> {
  const servedHtml = prependToHead(
    themedHtml(html.toString("utf8"), (await currentTheme()).css),
    APP_STATE_SCRIPT,
  );
  const map = appSourceMap(servedHtml, sourceMap);
  const issues: CheckIssue[] = [];
  const seen = new Set<string>();
  let after: string | undefined;
  const add = (issue: CheckIssue) => {
    const key = `${issue.level}\0${issue.message}\0${issue.source}\0${after}`;
    if (seen.has(key) || issues.length >= MAX_ISSUES) return;
    const message = issue.message.split("\n", 1)[0]!.slice(0, MAX_MESSAGE);
    seen.add(key);
    const fix = FIXES.find(([pattern]) => pattern.test(message))?.[1];
    // Invariant: Only keys with values: the report is printed as strict JSON.
    issues.push({
      level: issue.level,
      message,
      ...(issue.source ? { source: issue.source } : {}),
      ...(after ? { after } : {}),
      ...(fix ? { fix } : {}),
    });
  };
  const report: CheckReport = {
    ok: false,
    issues,
    screenshots: { wide: "", narrow: "" },
    layout: {} as CheckReport["layout"],
    clicked: [],
  };
  await withCheckBrowser(outDir, deadlineMs, async (browser) => {
    for (const [name, width] of Object.entries(WIDTHS) as [Width, number][]) {
      const context = await browser.newContext({
        viewport: { width, height: VIEWPORT_HEIGHT },
        reducedMotion: "reduce",
      });
      const page = await context.newPage();
      page.on("pageerror", (error) =>
        add({
          level: "error",
          message: `${error.name}: ${error.message}`,
          source: locate(map, [
            Array.from(
              (error.stack ?? "").matchAll(FRAME),
              ([, line, column]) => [Number(line), Number(column)] as const,
            ),
          ])[0],
        }),
      );
      page.on("console", (message) => {
        const type = message.type();
        if (type !== "error" && type !== "warning") return;
        const text = message.text();
        // Invariant: Chromium repeats each blocked load as a generic network
        // failure.
        if (text.startsWith("Failed to load resource")) return;
        const { url, lineNumber, columnNumber } = message.location();
        add({
          // Invariant: React reports development warnings through
          // console.error.
          level:
            type === "error" && !text.startsWith("Warning:")
              ? "error"
              : "warning",
          message: text,
          source:
            url === PAGE_URL && (lineNumber || columnNumber)
              ? locate(map, [[[lineNumber + 1, columnNumber + 1]]])[0]
              : undefined,
        });
      });
      page.on("dialog", (dialog) => void dialog.dismiss());
      await context.route("**/*", (route) =>
        route.request().url() === PAGE_URL
          ? route.fulfill({
              contentType: "text/html; charset=utf-8",
              headers: { "content-security-policy": ARTIFACT_APP_PAGE_CSP },
              body: servedHtml,
            })
          : // Invariant: The server-side check stays offline (no SSRF); a 503
            // keeps network apps from failing the check with fetch errors.
            route.fulfill({ status: 503, body: "" }),
      );
      after = undefined;
      await page.goto(PAGE_URL, { waitUntil: "load", timeout: deadlineMs });
      await settle(page);
      const measure = () =>
        page.evaluate(() => {
          const doc = (globalThis as any).document;
          const root = doc.documentElement;
          const body = doc.body;
          const drawn = [
            ...(body?.querySelectorAll("canvas, svg, img, video") ?? []),
          ].some((el: any) => el.getBoundingClientRect().width > 0);
          return {
            height: Math.ceil(root.scrollHeight),
            blank: !body || (!body.innerText.trim() && !drawn),
            scrolls_sideways:
              root.scrollWidth > (globalThis as any).innerWidth + 1,
          };
        });
      const layout = await measure();
      report.layout[name] = layout;
      const shot = join(outDir, `${name}.png`);
      await page.screenshot({
        path: shot,
        fullPage: true,
        clip: {
          x: 0,
          y: 0,
          width,
          height: Math.min(Math.max(layout.height, 1), MAX_SHOT_HEIGHT),
        },
      });
      report.screenshots[name] = shot;
      if (name === "wide") {
        const controls = await page.$$(CONTROLS);
        for (const control of controls.slice(0, MAX_CLICKS)) {
          if (!(await control.isVisible().catch(() => false))) continue;
          const label = await control
            .evaluate((el: any) => {
              const text = (el.getAttribute("aria-label") || el.innerText || "")
                .trim()
                .replace(/\s+/gu, " ")
                .slice(0, 40);
              return `${el.tagName.toLowerCase()}${text ? ` "${text}"` : ""}`;
            })
            .catch(() => "a control");
          after = `clicking ${label}`;
          report.clicked.push(label);
          await control.click({ timeout: 2_000 }).catch(() => undefined);
          await settle(page);
          if (!layout.blank && (await measure()).blank)
            add({ level: "error", message: "the page went blank" });
        }
      }
      await context.close();
    }
  });
  after = undefined;
  if (report.layout.wide?.blank)
    issues.unshift({ level: "error", message: "the page shows nothing" });
  report.ok = !issues.some((issue) => issue.level === "error");
  return report;
}
