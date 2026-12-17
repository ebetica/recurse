import { expect } from "bun:test";
import type { Locator, Page } from "playwright";

export async function checkedHitPoint(
  control: Locator,
  offset?: { x: number; y: number },
) {
  await control.scrollIntoViewIfNeeded();
  const { x, y, hit } = await control.evaluate((el, offset) => {
    const box = el.getBoundingClientRect();
    const x = box.left + (offset?.x ?? box.width / 2);
    const y = box.top + (offset?.y ?? box.height / 2);
    return { x, y, hit: el.contains(el.ownerDocument.elementFromPoint(x, y)) };
  }, offset);
  expect(hit, `hit ${control} at (${x}, ${y})`).toBe(true);
  return { x, y };
}

export async function checkedTap(
  control: Locator,
  offset?: { x: number; y: number },
) {
  const { x, y } = await checkedHitPoint(control, offset);
  await control.page().touchscreen.tap(x, y);
}

export async function expectHitCorners(
  control: Locator,
  {
    label = String(control),
    scroll = true,
    horizontalInset,
    verticalInset,
    exact = false,
    hitSibling,
  }: {
    label?: string;
    scroll?: boolean;
    horizontalInset?: number;
    verticalInset?: number;
    exact?: boolean;
    hitSibling?: string;
  } = {},
) {
  if (scroll) await control.scrollIntoViewIfNeeded();
  const hits = await control.evaluate(
    (el, { horizontalInset, verticalInset, exact, hitSibling }) => {
      const r = el.getBoundingClientRect();
      const hitAt = (x: number, y: number) => {
        const hit = el.ownerDocument.elementFromPoint(x, y);
        if (hitSibling)
          return !!hit && hit === el.parentElement?.querySelector(hitSibling);
        return exact ? hit === el : el.contains(hit);
      };
      const dx = Math.min(horizontalInset ?? r.width / 4, r.width / 4);
      const dy = Math.min(verticalInset ?? r.height / 4, r.height / 4);
      const xs = [r.left + dx, r.right - dx];
      const ys = [r.top + dy, r.bottom - dy];
      return [
        hitAt(r.left + r.width / 2, r.top + r.height / 2),
        ...xs.flatMap((x) => ys.map((y) => hitAt(x, y))),
      ];
    },
    { horizontalInset, verticalInset, exact, hitSibling },
  );
  expect(hits, label).toEqual([true, true, true, true, true]);
}

export async function themeColors(page: Page, ...colors: string[]) {
  return page.evaluate((colors) => {
    const browser = globalThis as any;
    const probe = browser.document.createElement("span");
    browser.document.body.append(probe);
    const resolved = colors.map((color) => {
      probe.style.color = color;
      return browser.getComputedStyle(probe).color as string;
    });
    probe.remove();
    return resolved;
  }, colors);
}

export async function visibleAndUncovered(
  page: Page,
  selector: string,
): Promise<any> {
  const result: any = await page.locator(selector).evaluate((element) => {
    const browser = globalThis as any;
    const rect = element.getBoundingClientRect();
    const style = browser.getComputedStyle(element);
    const x = Math.max(
      0,
      Math.min(browser.innerWidth - 1, rect.left + rect.width / 2),
    );
    const y = Math.max(
      0,
      Math.min(browser.innerHeight - 1, rect.top + rect.height / 2),
    );
    const top = browser.document.elementFromPoint(x, y);
    return {
      width: rect.width,
      height: rect.height,
      display: style.display,
      visibility: style.visibility,
      opacity: style.opacity,
      color: style.color,
      uncovered: Boolean(top && (top === element || element.contains(top))),
    };
  });
  if (
    !(
      result.width > 0 &&
      result.height > 0 &&
      result.display !== "none" &&
      result.visibility === "visible" &&
      Number(result.opacity) > 0 &&
      result.uncovered
    )
  )
    throw new Error(
      `${selector} is not visible and uncovered: ${JSON.stringify(result)}`,
    );
  if (result.color.includes("rgba(0, 0, 0, 0)"))
    throw new Error(`${selector} is transparent`);
  return result;
}

export async function answerDialog(page: Page, button: string) {
  const dialog = page.locator("dialog.confirm-dialog");
  const { x, y } = await checkedHitPoint(
    dialog.getByRole("button", { name: button, exact: true }),
  );
  await page.mouse.click(x, y);
  await dialog.waitFor({ state: "detached" });
}
