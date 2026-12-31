import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import type {
  Browser,
  BrowserContext,
  BrowserContextOptions,
  Page,
  Response,
} from "playwright";
import { browserProgress } from "./group_log";

export async function closeWithRoutes(
  target: Page | BrowserContext,
  deadlineMs = 5_000,
): Promise<void> {
  const pages = "pages" in target ? target.pages() : [target];
  const holder = pages.map((page) => page.url()).join(", ");
  const bounded = async (phase: string, work: () => Promise<void>) => {
    const started = performance.now();
    let timer: ReturnType<typeof setTimeout>;
    try {
      await Promise.race([
        work(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () =>
              reject(
                Error(
                  `Browser cleanup ${phase} exceeded ${deadlineMs}ms; pages=${holder}`,
                ),
              ),
            deadlineMs,
          );
        }),
      ]);
    } finally {
      clearTimeout(timer!);
      browserProgress(
        `cleanup-${phase} elapsed_ms=${Math.round(performance.now() - started)} pages=${holder}`,
      );
    }
  };
  try {
    await bounded("route-drain", async () => {
      if ("pages" in target)
        for (const page of pages) await page.unrouteAll({ behavior: "wait" });
      await target.unrouteAll({ behavior: "wait" });
    });
  } finally {
    await bounded("close", () => target.close());
  }
}

export function captureErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  page.on("console", (message) => {
    if (
      message.type() === "error" &&
      !message.text().startsWith("Failed to load resource:")
    )
      errors.push(message.text());
  });
  return errors;
}

export async function openPage(
  browser: Browser,
  { touch, ...options }: BrowserContextOptions & { touch?: boolean } = {},
) {
  const context = await browser.newContext({
    ...(touch === undefined ? {} : { isMobile: touch, hasTouch: touch }),
    ...options,
  });
  try {
    const page = await context.newPage();
    return { context, page, errors: captureErrors(page) };
  } catch (error) {
    await context.close().catch((cleanupError) => {
      console.error(
        "Browser context cleanup after page setup failed",
        cleanupError,
      );
    });
    throw error;
  }
}

export async function waitForJson(
  page: Page,
  matches: (response: Response) => boolean,
  accepts: (body: any) => boolean,
): Promise<void> {
  await page.waitForEvent("requestfinished", async (request) => {
    const response = await request.response();
    return (
      !!response &&
      response.ok() &&
      matches(response) &&
      accepts(await response.json())
    );
  });
}

export async function screenshot(
  page: Page,
  name: string,
  options: { fullPage?: boolean } = {},
): Promise<void> {
  const directory = process.env.RECURSE_BROWSER_SCREENSHOT_DIR;
  if (!directory) return;
  const path = join(directory, `${name}.png`);
  await mkdir(dirname(path), { recursive: true });
  await page.screenshot({ ...options, path });
}
