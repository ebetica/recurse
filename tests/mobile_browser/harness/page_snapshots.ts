import type { Browser, BrowserContext, Page } from "playwright";

const SNAPSHOT_CHARS = 2_000;
const SNAPSHOTS_KEPT = 6;
const SNAPSHOT_WAIT_MS = 1_000;

let snapshots: string[] = [];

function describePage(): unknown {
  const doc = (globalThis as any).document;
  const clip = (text: unknown, max = 120) =>
    String(text ?? "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, max);
  const name = (element: any) =>
    clip(
      element.getAttribute("aria-label") ||
        doc.getElementById(element.getAttribute("aria-labelledby") || "")
          ?.textContent ||
        "",
    );
  const visible = (element: any) =>
    !!(element.offsetWidth || element.offsetHeight);
  const active = doc.activeElement;
  let state = "";
  try {
    state = clip(JSON.stringify((globalThis as any).history.state), 400);
  } catch {
    state = "unserializable";
  }
  return {
    url: clip((globalThis as any).location.href, 300),
    historyState: state,
    dialogs: [...doc.querySelectorAll("dialog[open], [role=dialog]")]
      .filter(visible)
      .map(name),
    focused: active
      ? clip(
          `${active.tagName.toLowerCase()}${active.id ? `#${active.id}` : ""}${
            typeof active.className === "string" && active.className
              ? `.${active.className.trim().split(/\s+/).join(".")}`
              : ""
          } ${name(active)}`,
        )
      : "",
    panes: [...doc.querySelectorAll(".pane-col[data-pane]")]
      .filter(visible)
      .map((pane: any) => clip(pane.dataset.pane, 80)),
    tabs: [...doc.querySelectorAll("[data-dock-panel][aria-label]")]
      .filter(visible)
      .map(name),
  };
}

async function snapshot(page: Page, when: string): Promise<void> {
  if (page.isClosed()) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const detail = await Promise.race([
    page.evaluate(describePage).then(
      (value) => JSON.stringify(value),
      (error) => `unavailable: ${String(error).split("\n")[0]}`,
    ),
    new Promise<string>((resolve) => {
      timer = setTimeout(
        () => resolve("unavailable: page busy"),
        SNAPSHOT_WAIT_MS,
      );
    }),
  ]);
  clearTimeout(timer);
  snapshots.push(`${when}: ${detail}`.slice(0, SNAPSHOT_CHARS));
  if (snapshots.length > SNAPSHOTS_KEPT) snapshots.shift();
}

async function snapshotContext(context: BrowserContext, when: string) {
  for (const page of context.pages()) await snapshot(page, when);
}

function recordOnClose(context: BrowserContext): void {
  const close = context.close.bind(context);
  context.close = async (...args) => {
    await snapshotContext(context, "page at context close");
    return close(...args);
  };
}

export function recordPageSnapshots(browser: Browser): void {
  const newContext = browser.newContext.bind(browser);
  browser.newContext = async (...args) => {
    const context = await newContext(...args);
    recordOnClose(context);
    return context;
  };
  const newPage = browser.newPage.bind(browser);
  browser.newPage = async (...args) => {
    const page = await newPage(...args);
    recordOnClose(page.context());
    return page;
  };
}

export function startPageSnapshots(): void {
  snapshots = [];
}

export async function failurePageSnapshots(browser: Browser) {
  for (const context of browser.contexts())
    await snapshotContext(context, "page open at failure");
  return snapshots;
}
