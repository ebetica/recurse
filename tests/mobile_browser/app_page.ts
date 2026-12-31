import { rootAgentId } from "./harness";
import type { Page } from "playwright";

export const MERMAID_DIAGRAM = ".mermaid-render > svg";

let layoutCheck = 0;

export async function waitForLayout(
  page: Page,
  { chatWindow = true } = {},
): Promise<void> {
  const key = `__layoutCheck${layoutCheck++}`;
  await page.waitForFunction(
    ({ key, chatWindow }) => {
      const browser = globalThis as any;
      const { document } = browser;
      const scroll = document.querySelector("#scroll");
      if (!scroll) return false;
      if (
        chatWindow &&
        browser.innerWidth > 700 &&
        document.querySelector("#main") &&
        !document.querySelector(
          '#dock .dock-panel[data-dock-panel="chat"] #main',
        )
      )
        return false;
      const snapshot = () =>
        [
          scroll.scrollTop,
          scroll.scrollHeight,
          ...Array.from(
            document.querySelectorAll(
              "#dock, #dock .dv-groupview, #dock .dv-render-overlay",
            ),
            (node: any) => {
              const box = node.getBoundingClientRect();
              return `${box.x},${box.y},${box.width},${box.height}`;
            },
          ),
          ...Array.from(
            scroll.querySelectorAll("button, .activity-group-summary"),
            (node: any) => {
              const box = node.getBoundingClientRect();
              return `${box.x},${box.y},${box.width},${box.height}`;
            },
          ),
        ].join(";");
      const time = document.timeline.currentTime ?? browser.performance.now();
      const previous = browser[key];
      if (previous?.time === time) return false;
      const current = snapshot();
      const frames = previous?.snapshot === current ? previous.frames + 1 : 0;
      browser[key] = { snapshot: current, frames, time };
      if (frames < 2) return false;
      delete browser[key];
      return true;
    },
    { key, chatWindow },
    { polling: "raf" },
  );
}

export async function showAgentList(page: Page): Promise<void> {
  await page.waitForFunction(() => {
    const browser = globalThis as any;
    return (
      !browser.matchMedia("(max-width: 700px)").matches ||
      browser.document.documentElement.classList.contains("phone-list") ||
      browser.document.querySelector("#sidebar")?.inert
    );
  });
  if (await page.locator("#sidebar").evaluate((el) => (el as any).inert))
    await page.locator("#menu-btn").click();
  await page.locator("#sidebar:not([inert])").waitFor();
}

export async function reselect(page: Page, id: string): Promise<void> {
  await page
    .locator(`.agent[data-id="${id}"]`)
    .evaluate((element) => (element as any).click());
}

export async function openSettingsPanel(page: Page): Promise<void> {
  await showAgentList(page);
  await page.locator("#settings-btn").click();
}

export async function startNewAgent(page: Page): Promise<void> {
  if (await page.locator("#new-top").isVisible())
    await page.locator("#new-top").click();
  else await page.locator("#new-list").click();
}

export async function gotoRoot(page: Page, base: string): Promise<void> {
  await page.goto(`${base}#agent=${rootAgentId()}`, {
    waitUntil: "domcontentloaded",
  });
}

export async function reloadConversation(page: Page): Promise<void> {
  await page.waitForFunction(() => {
    const browser = globalThis as any;
    return (
      !browser.matchMedia("(max-width: 700px)").matches ||
      (browser.history.state?.phoneScreen === "conversation" &&
        !!browser.history.state?.recurseView)
    );
  });
  await page.reload();
}

export async function focusComposer(page: Page): Promise<void> {
  await waitForLayout(page);
  await page.locator("#input:enabled").focus();
}

export async function askFor(page: Page, answer: string) {
  await page.locator("#input").fill(`Reply only ${answer}`);
  await page.locator("#input").press("Enter");
  const reply = page.locator(".msg.assistant p", { hasText: answer });
  await reply.waitFor();
  return reply;
}

export async function copyAll(page: Page): Promise<string[]> {
  await page.evaluate(() => navigator.clipboard.writeText("Before the copy"));
  await page.keyboard.press("Control+a");
  await page.keyboard.press("Control+c");
  return (await page.evaluate(() => navigator.clipboard.readText())).split(
    "\n",
  );
}
