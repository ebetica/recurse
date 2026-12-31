// Draw a deck's slides offline with the viewer's own bundle (slide-check.js),
// report text and images that don't fit, and save labelled contact sheets.
import { mkdir, readdir, unlink } from "node:fs/promises";
import { join, normalize } from "node:path";
import { CHECKOUT_ROOT } from "recurse/files";
import {
  parseDeck,
  slideFallback,
  slideTheme,
  type Slide,
  type SlideCheckPage,
  type SlideProblem,
} from "../protocol";

import { currentTheme } from "recurse/theme";
import {
  ArtifactCheck,
  DEADLINE_MS,
  PAGE_URL,
  withCheckBrowser,
  type CheckIssue,
} from "./check";

const DIST = join(CHECKOUT_ROOT, "web", "dist");
const entry = join(import.meta.dir, "../web/slides/check.ts");
async function buildRenderer() {
  const result = await Bun.build({
    entrypoints: [entry],
    target: "browser",
    minify: true,
    define: { "process.env.NODE_ENV": '"production"' },
    plugins: [
      {
        name: "slide-packages",
        setup(build) {
          build.onResolve({ filter: /^[a-z@]/ }, async ({ path }) => ({
            path: await Bun.resolve(path, CHECKOUT_ROOT),
          }));
        },
      },
    ],
  });
  if (!result.success)
    throw new ArtifactCheck("The slide renderer could not be built.");
  return result.outputs[0]!.text();
}
const SLIDES_PER_SHEET = 4;
const MAX_ISSUES = 20;
const MAX_PLACES = 10;
const CSP =
  "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data:";

interface SlideReport {
  ok: boolean;
  issues: CheckIssue[];
  screenshots: Record<string, string>;
  not_drawn?: string;
}

/** "slides 1-4, 9" */
function slideNumbers(numbers: number[]): string {
  const runs: [number, number][] = [];
  for (const number of numbers) {
    const last = runs.at(-1);
    if (last && last[1] === number - 1) last[1] = number;
    else runs.push([number, number]);
  }
  return `${numbers.length === 1 ? "slide" : "slides"} ${runs
    .map(([from, to]) => (from === to ? from : `${from}-${to}`))
    .join(", ")}`;
}

/** Nothing for a file published before decks were validated. */
function slideTexts(source: string): string[] {
  try {
    return parseDeck(source).slides.map((slide) => JSON.stringify(slide));
  } catch {
    return [];
  }
}

/** One issue per message, naming every place it happens. */
function grouped(problems: SlideProblem[], slides: Slide[]): CheckIssue[] {
  const places = new Map<string, string[]>();
  for (const { slide, elements, message } of problems)
    places.set(message, [
      ...(places.get(message) ?? []),
      `slide ${slide} (${slides[slide - 1]!.id}): ${elements.join(", ")}`,
    ]);
  const issues = Array.from(
    places,
    ([message, at]): CheckIssue => ({
      level: "warning",
      message,
      at: [
        ...at.slice(0, MAX_PLACES),
        ...(at.length > MAX_PLACES ? [`${at.length - MAX_PLACES} more`] : []),
      ],
    }),
  );
  const more = new Set(issues.splice(MAX_ISSUES).map(({ message }) => message));
  if (more.size) {
    const on = new Set(
      problems.filter((p) => more.has(p.message)).map(({ slide }) => slide),
    );
    issues.push({
      level: "warning",
      message: `${more.size} more problems on ${slideNumbers([...on])}`,
    });
  }
  return issues;
}

/**
 * Check a published deck. Slides that `previous` lacks are drawn first; when
 * two thirds of the deadline has passed, the rest are named in `not_drawn`.
 */
export async function checkSlides(
  source: string,
  previous: string | null,
  image: (path: string) => Promise<[{ media_type: string }, Buffer]>,
  outDir: string,
  { deadlineMs = DEADLINE_MS }: { deadlineMs?: number } = {},
): Promise<SlideReport> {
  const started = performance.now();
  const script = await buildRenderer();
  await mkdir(outDir, { recursive: true });
  for (const name of await readdir(outDir))
    if (/^slides-\d+\.png$/u.test(name)) await unlink(join(outDir, name));
  const deck = parseDeck(source);
  const before = new Set(previous && slideTexts(previous));
  const order = deck.slides
    .map((slide, index) => ({
      slide,
      number: index + 1,
      seen: before.has(JSON.stringify(slide)),
    }))
    .sort((a, b) => Number(a.seen) - Number(b.seen));
  const { css, themes } = await currentTheme();
  const theme = slideTheme(themes, deck.theme);
  const { slideColors } = theme ?? slideTheme(themes, slideFallback)!;
  // Servers rarely have the app's fonts. Arial is about as wide; the usual
  // Linux fallback, DejaVu Sans, is much wider and would report false cut-offs.
  const html = `<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/static/app.css"><link rel="stylesheet" href="/static/slide-check.css"><style>${css}:root{--font-sans:Arial,sans-serif}</style><link rel="stylesheet" href="/static/katex.css"><script type="module" src="/static/slide-check.js"></script>`;
  const problems: SlideProblem[] = [];
  const screenshots: Record<string, string> = {};
  let drawn = 0;
  let stopped = "the time limit was reached";
  await withCheckBrowser(outDir, deadlineMs, async (browser) => {
    const page = await browser.newPage({
      viewport: { width: 1568, height: 1000 },
      reducedMotion: "reduce",
    });
    await page.route("**/*", async (route) => {
      const { pathname } = new URL(route.request().url());
      if (pathname === "/")
        return route.fulfill({
          contentType: "text/html; charset=utf-8",
          headers: { "content-security-policy": CSP },
          body: html,
        });
      const [, kind, path] = /^\/(static|images)\/(.+)$/u.exec(pathname) ?? [];
      try {
        if (pathname === "/static/slide-check.js")
          return await route.fulfill({
            body: script,
            contentType: "text/javascript",
          });
        if (pathname === "/static/slide-check.css")
          return await route.fulfill({
            path: join(import.meta.dir, "../style.css"),
          });
        if (kind === "static")
          return await route.fulfill({ path: join(DIST, normalize(path!)) });
        const [{ media_type }, body] = await image(decodeURIComponent(path!));
        return await route.fulfill({ contentType: media_type, body });
      } catch {
        // The page reports an image that it could not load.
        return route.abort().catch(() => undefined);
      }
    });
    await page.goto(PAGE_URL, { waitUntil: "load", timeout: deadlineMs });
    while (
      drawn < order.length &&
      performance.now() - started < (deadlineMs * 2) / 3
    ) {
      const sheet = order.slice(drawn, drawn + SLIDES_PER_SHEET);
      problems.push(
        ...(await page.evaluate(
          ({ sheet, slideColors }) =>
            (globalThis as unknown as SlideCheckPage).drawSheet(
              sheet,
              slideColors,
            ),
          { sheet, slideColors },
        )),
      );
      const path = join(
        outDir,
        `slides-${Object.keys(screenshots).length + 1}.png`,
      );
      await page.locator("main").screenshot({ path });
      screenshots[slideNumbers(sheet.map(({ number }) => number))] = path;
      drawn += sheet.length;
    }
  }).catch((error) => {
    if (!drawn || !(error instanceof ArtifactCheck)) throw error;
    stopped = error.message;
  });
  const issues = grouped(problems, deck.slides);
  if (!theme)
    issues.unshift({
      level: "warning",
      message: `the theme ${JSON.stringify(deck.theme)} is not installed; the deck shows in ${slideFallback}`,
    });
  const rest = order.slice(drawn).map(({ number }) => number);
  return {
    ok: !issues.length && !rest.length,
    issues,
    screenshots,
    ...(rest.length
      ? {
          not_drawn: `${slideNumbers(rest)}: not drawn or checked; ${stopped}`,
        }
      : {}),
  };
}
