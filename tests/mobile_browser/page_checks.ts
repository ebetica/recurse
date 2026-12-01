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
  size = 44,
  {
    label = String(control),
    scroll = true,
    horizontalInset,
    verticalInset,
    centerOnHitArea = false,
    exact = false,
  }: {
    label?: string;
    scroll?: boolean;
    horizontalInset?: number;
    verticalInset?: number;
    centerOnHitArea?: boolean;
    exact?: boolean;
  } = {},
) {
  if (scroll) await control.scrollIntoViewIfNeeded();
  const hits = await control.evaluate(
    (el, { size, horizontalInset, verticalInset, centerOnHitArea, exact }) => {
      const r = el.getBoundingClientRect();
      const offset = (size - 2) / 2;
      const centerX = r.left + r.width / 2;
      const centerY = r.top + r.height / 2;
      const hitAt = (x: number, y: number) => {
        const hit = el.ownerDocument.elementFromPoint(x, y);
        return exact ? hit === el : el.contains(hit);
      };
      let targetY = centerY;
      if (centerOnHitArea) {
        if (!hitAt(centerX, centerY)) return [false, false, false, false];
        let top = centerY;
        let bottom = centerY;
        while (top > centerY - size && hitAt(centerX, top - 1)) top--;
        while (bottom < centerY + size && hitAt(centerX, bottom + 1)) bottom++;
        targetY = (top + bottom) / 2;
      }
      const xs =
        horizontalInset === undefined
          ? [centerX - offset, centerX + offset]
          : [r.left + horizontalInset, r.right - horizontalInset];
      const ys =
        verticalInset === undefined
          ? [targetY - offset, targetY + offset]
          : [r.top + verticalInset, r.bottom - verticalInset];
      return xs.flatMap((x) => ys.map((y) => hitAt(x, y)));
    },
    { size, horizontalInset, verticalInset, centerOnHitArea, exact },
  );
  expect(hits, label).toEqual([true, true, true, true]);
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
