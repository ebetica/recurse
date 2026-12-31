import { expect } from "bun:test";
import type { Context } from "@earendil-works/pi-ai";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import * as artifacts from "../../src/extensions/plugins/artifacts";
import {
  addComment,
  listComments,
} from "../../src/extensions/plugins/artifacts/artifacts/index";
import type { Browser, Locator, Page } from "playwright";
import { expect as browserExpect } from "playwright/test";
import { openPage, rootAgentId } from "./harness";

export const ARTIFACT_VERSION = "a".repeat(40);
const OLDER_ARTIFACT_VERSION = "b".repeat(40);
const SVG_IMAGE = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10" viewBox="0 0 10 10"><rect width="10" height="10" fill="red"/></svg>',
);
export const ARTIFACT: any = {
  schema: 1,
  id: "browser-artifact",
  title: "Browser artifact",
  kind: "report",
  format: "markdown",
  status: "ready",
  entry: "browser.md",
  filename: "browser.md",
  get owner_agent_id() {
    return rootAgentId();
  },
  created_at: "2026-07-24T00:00:00Z",
  updated_at: "2026-07-24T00:00:00Z",
  version: ARTIFACT_VERSION,
  size_bytes: 24,
  asset_count: 0,
  changed: false,
};

export async function routeArtifacts(
  page: Page,
  base: string,
  content = "# Browser artifact\nVisible body.\n\n![SVG chart](chart.svg)\n",
): Promise<void> {
  await page.route(`${base}api/artifacts**`, (route) => {
    const url = route.request().url();
    if (url.includes("/file"))
      return route.fulfill({
        body: url.includes("chart.svg") ? SVG_IMAGE : content,
        contentType: url.includes("chart.svg")
          ? "image/svg+xml"
          : "text/markdown; charset=utf-8",
      });
    if (url.includes("/versions"))
      return route.fulfill({
        json: [
          {
            version: ARTIFACT_VERSION,
            created_at: ARTIFACT.created_at,
            status: "ready",
          },
          {
            version: OLDER_ARTIFACT_VERSION,
            created_at: "2026-07-23T00:00:00Z",
            status: "ready",
          },
        ],
      });
    return route.fulfill({ json: [ARTIFACT] });
  });
}

export async function dispatchArtifactSelection(
  page: Page,
  pointerType = "mouse",
  needle = "Visible body",
  root = page.locator(".report-doc").first(),
): Promise<void> {
  await root.evaluate(
    (root, { pointerType, needle }) => {
      const browser = globalThis as any;
      const walker = browser.document.createTreeWalker(
        root,
        browser.NodeFilter.SHOW_TEXT,
      );
      const nodes = [];
      let text = "";
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const start = text.length;
        text += node.textContent ?? "";
        nodes.push({ node, start, end: text.length });
      }
      const start = text.indexOf(needle);
      const end = start + needle.length;
      const first = nodes.find(
        (node) => node.start <= start && start < node.end,
      );
      const last = nodes.find((node) => node.start < end && end <= node.end);
      if (start < 0 || !needle || !first || !last)
        throw new Error(`artifact text is not rendered: ${needle}`);
      const range = browser.document.createRange();
      range.setStart(first.node, start - first.start);
      range.setEnd(last.node, end - last.start);
      const selection = browser.window.getSelection();
      selection.removeAllRanges();
      root.dispatchEvent(
        new browser.PointerEvent("pointerdown", {
          bubbles: true,
          pointerId: 17,
          pointerType,
        }),
      );
      selection.addRange(range);
      browser.document.dispatchEvent(new browser.Event("selectionchange"));
      root.dispatchEvent(
        new browser.PointerEvent("pointerup", {
          bubbles: true,
          pointerId: 17,
          pointerType,
        }),
      );
    },
    { pointerType, needle },
  );
}

export async function postArtifactComment(
  page: Page,
  pointerType: "mouse" | "touch",
  needle: string,
  note: string,
): Promise<void> {
  await dispatchArtifactSelection(page, pointerType, needle);
  const popover = page.locator(".report-comment-popover:not([hidden])");
  await popover.locator("textarea").fill(note);
  await popover.locator(".report-comment-popover-submit").click();
}

export async function expectOneButtonRow(
  card: Locator,
  names: string[],
): Promise<void> {
  const buttons = card.getByRole("button");
  await browserExpect(buttons).toHaveText(names);
  const middles = await buttons.evaluateAll((elements) =>
    elements.map((element) => {
      const { top, height } = element.getBoundingClientRect();
      return Math.round(top + height / 2);
    }),
  );
  expect(new Set(middles).size, names.join(", ")).toBe(1);
}

export async function submitArtifactComments(
  page: Page,
  pointerType: "mouse" | "touch" = "mouse",
): Promise<void> {
  const submit = page.locator(".comment-bar-submit");
  if (pointerType === "touch") await submit.tap();
  else await submit.click();
  await submit.waitFor({ state: "detached" });
}

export async function assertArtifactVersionMenuEscape(
  page: Page,
): Promise<void> {
  const pane = page.locator('.pane-col[data-pane="report"]');
  const button = page.locator(".artifact-version-btn");
  await button.click();
  await page.locator('.artifact-version-menu[role="menu"]').waitFor();
  await page.waitForFunction(
    "document.activeElement?.closest('.artifact-version-menu') !== null",
  );
  expect(await button.getAttribute("aria-expanded")).toBe("true");
  await page.waitForFunction(
    "document.querySelectorAll('.artifact-version-menu [role^=\\\"menuitem\\\"]').length >= 2",
  );
  const items = page.locator('.artifact-version-menu [role^="menuitem"]');
  const first = items.first();
  const last = items.last();
  await first.focus();
  expect(
    await first.evaluate((element) => {
      const browser = globalThis as any;
      return browser.document.activeElement === element;
    }),
  ).toBeTrue();
  await page.keyboard.press("ArrowUp");
  expect(
    await last.evaluate((element) => {
      const browser = globalThis as any;
      return browser.document.activeElement === element;
    }),
  ).toBeTrue();
  await page.keyboard.press("ArrowDown");
  expect(
    await first.evaluate((element) => {
      const browser = globalThis as any;
      return browser.document.activeElement === element;
    }),
  ).toBeTrue();
  await page.keyboard.press("Escape");
  await page.waitForFunction(
    "!document.querySelector('.artifact-version-menu')",
  );
  expect(await button.getAttribute("aria-expanded")).toBe("false");
  expect(
    await button.evaluate((element) => {
      const browser = globalThis as any;
      return browser.document.activeElement === element;
    }),
  ).toBeTrue();
  await pane.waitFor();
}

export function commentHighlights(page: Page): Promise<string[]> {
  return page.evaluate(() =>
    [...((globalThis as any).CSS.highlights.get("artifact-comment") ?? [])]
      .filter((range: any) => range.startContainer.isConnected)
      .map((range: any) => range.toString()),
  );
}

export async function resolveArtifactComment(
  page: Page,
  quote?: string,
): Promise<string> {
  const resolve = page.getByRole("button", {
    name: quote ? `Resolve comment on “${quote}”` : /^Resolve comment on/,
  });
  for (let step = 0; !(await resolve.isVisible()); step++) {
    if (step > 20) throw new Error(`no open comment on ${quote}`);
    await page.getByRole("button", { name: "Next comment" }).click();
  }
  const text = await resolve
    .locator("xpath=ancestor::*[contains(@class,'comment-thread')]")
    .innerText();
  await resolve.click();
  return text;
}

export async function publishedDoc(
  data: string,
  title: string,
  markdown: string,
  files: Record<string, string | Uint8Array> = {},
  owner = rootAgentId(),
) {
  const store = {
    artifactsDir: join(data, "data", "artifact_repos"),
    trashDir: join(data, "data", "trash"),
  };
  const artifact = await artifacts.create(store, { owner, title });
  const id = String(artifact.id);
  const write = (name: string, content: string | Uint8Array) =>
    writeFile(join(String(artifact.repo_path), name), content);
  const publish = async (markdown: string) => {
    await write("index.md", markdown);
    return String((await artifacts.publish(store, owner, id)).version);
  };
  for (const [name, content] of Object.entries(files))
    await write(name, content);
  const version = await publish(markdown);
  return { id, version, owner, store, write, publish };
}

export async function deliveredBy(
  page: Page,
  agent: string,
  action: () => Promise<unknown>,
): Promise<string> {
  const delivered = page.waitForRequest((request) =>
    request.url().endsWith(`/api/conversations/${agent}/deliver`),
  );
  await action();
  return (await delivered).postDataJSON().content;
}

type Doc = Awaited<ReturnType<typeof publishedDoc>>;

export const reader = {
  id: "operator",
  name: "Owner",
  kind: "operator",
  moderator: true,
} as const;

export const mapFile = {
  "map.svg":
    '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="200"><rect width="300" height="200" fill="teal"/></svg>',
};
export const mapBox = {
  x: 0.2,
  y: 0.2,
  w: 0.3,
  h: 0.3,
  image: 1,
  src: "map.svg",
  alt: "Map",
};

export const seedComment = (
  doc: Doc,
  item: Omit<Parameters<typeof addComment>[4], "version">,
  author: Parameters<typeof addComment>[3] = reader,
) =>
  addComment(doc.store, doc.owner, doc.id, author, {
    version: doc.version,
    ...item,
  });

export const commentsOnServer = async (doc: Doc) =>
  (await listComments(doc.store, doc.owner, doc.id, reader))
    .map(({ status, text }) => `${status} ${text}`)
    .sort();

export async function docPage(
  browser: Browser,
  base: string,
  doc: Doc,
  width = 1280,
) {
  const { context, page, errors } = await openPage(browser, {
    viewport: { width, height: 844 },
    touch: width < 700,
  });
  const delivered: string[] = [];
  context.on("response", (response) => {
    const request = response.request();
    if (
      response.ok() &&
      request.url().endsWith(`/api/conversations/${doc.owner}/deliver`)
    )
      delivered.push(String(request.postDataJSON().content));
  });
  const pane = page.locator('.pane-body[data-pane="report"]');
  const url = `${base}#agent=${doc.owner}&artifact=${doc.id}`;
  const press = (button: Locator) =>
    width < 700 ? button.tap() : button.click();
  const open = async () => {
    await page.goto(url);
    await pane.locator(".report-doc > *").first().waitFor();
  };
  return {
    context,
    page,
    pane,
    url,
    open,
    openWide: async () => {
      await open();
      await pane
        .getByRole("button", { name: "Edit", exact: true })
        .waitFor({ state: "attached" });
      await page
        .getByRole("button", { name: "Close Chat", exact: true })
        .click();
    },
    press,
    reply: async (thread: Locator, text: string) => {
      await press(thread.getByRole("button", { name: /^Reply to/ }));
      await thread.getByLabel("Your reply").fill(text);
      await press(thread.getByRole("button", { name: "Reply", exact: true }));
    },
    thread: (hasText: string) => pane.locator(".comment-thread", { hasText }),
    submit: pane.locator(".comment-bar-submit"),
    alert: (hasText: string) =>
      pane.locator(".comment-bar").getByRole("alert").filter({ hasText }),
    highlighted: async () => (await commentHighlights(page)).sort(),
    delivered,
    errors,
  };
}

export async function gateWrites(page: Page, doc: Doc) {
  const writes = {
    gate: Promise.withResolvers<void>(),
    saves: 0,
    answer: "normal" as "lost" | "busy" | "down" | "normal",
    hold: () => (writes.gate = Promise.withResolvers<void>()),
    release: () => writes.gate.resolve(),
  };
  await page.route(
    (url) => url.pathname.startsWith(`/api/artifacts/${doc.id}/comments`),
    async (route) => {
      if (route.request().method() === "GET") return route.fallback();
      if (/\/comments$/.test(new URL(route.request().url()).pathname))
        writes.saves++;
      await writes.gate.promise;
      const { answer } = writes;
      if (answer === "normal") return route.fallback();
      if (answer === "lost") {
        writes.answer = "normal";
        await route.fetch();
      }
      if (answer === "busy") {
        writes.answer = "normal";
        return route.fulfill({ status: 500, json: { detail: "busy" } });
      }
      await route.abort();
    },
  );
  return writes;
}

export async function userMessages(page: Page, base: string, agent: string) {
  const captured = await page.request.get(
    `${base}api/conversations/${agent}/prompt`,
  );
  const { request } = (await captured.json()) as {
    request?: { context: Context };
  };
  return (request?.context.messages ?? []).flatMap((message) =>
    message.role === "user" ? [message.content] : [],
  );
}
