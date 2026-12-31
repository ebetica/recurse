import { expect } from "bun:test";
import type { Locator, Page } from "playwright";
import { expect as browserExpect } from "playwright/test";

export async function dragAcross(target: Locator, text?: string) {
  await target.scrollIntoViewIfNeeded();
  const [from, to] = await target.evaluate((element, text) => {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    const nodes: Text[] = [];
    while (walker.nextNode()) nodes.push(walker.currentNode as Text);
    const full = nodes.map((node) => node.data).join("");
    const start = text ? full.lastIndexOf(text) : 0;
    if (start < 0) throw new Error(`No text to drag across: ${text}`);
    const at = (offset: number) => {
      let node = 0;
      while (offset > nodes[node]!.length) offset -= nodes[node++]!.length;
      return [nodes[node]!, offset] as const;
    };
    const range = document.createRange();
    range.setStart(...at(start));
    range.setEnd(...at(start + (text ?? full).length));
    const lines = [...range.getClientRects()].filter(({ width }) => width);
    const first = lines[0]!;
    const last = lines.at(-1)!;
    return [
      { x: first.left + 1, y: first.top + first.height / 2 },
      { x: last.right - 1, y: last.top + last.height / 2 },
    ] as const;
  }, text);
  const { mouse } = target.page();
  await mouse.move(from.x, from.y);
  await mouse.down();
  await mouse.move(to.x, to.y, { steps: 8 });
  return () => mouse.up();
}

export async function selectAcross(target: Locator, text?: string) {
  const release = await dragAcross(target, text);
  await release();
}

export async function longPressWord(
  paragraph: Locator,
  word: string,
  {
    alreadySelected = false,
    whileSelected,
  }: { alreadySelected?: boolean; whileSelected?: () => Promise<void> } = {},
) {
  const page = paragraph.page();
  await paragraph.scrollIntoViewIfNeeded();
  const point = await paragraph.evaluate((element, word) => {
    const text = element.firstChild as Text;
    const start = text.data.indexOf(word);
    const range = document.createRange();
    range.setStart(text, start);
    range.setEnd(text, start + word.length);
    const box = range.getBoundingClientRect();
    const point = {
      x: Math.round(box.x + box.width / 2),
      y: Math.round(box.y + box.height / 2),
    };
    if (!element.contains(document.elementFromPoint(point.x, point.y)))
      throw new Error(`Touch target is covered: ${word}`);
    return point;
  }, word);
  const touch = await page.context().newCDPSession(page);
  const events = await page.evaluateHandle((alreadySelected) => {
    const ends = () => {
      const range = getSelection()!.getRangeAt(0);
      return [
        range.startContainer,
        range.startOffset,
        range.endContainer,
        range.endOffset,
      ];
    };
    const before = alreadySelected ? ends() : [];
    const seen: string[] = [];
    const listeners = new AbortController();
    for (const type of [
      "pointerdown",
      "selectionchange",
      "pointercancel",
      "touchcancel",
    ])
      document.addEventListener(
        type,
        (event) => {
          if (event.isTrusted) seen.push(`${type} ${getSelection()}`);
        },
        { capture: true, signal: listeners.signal },
      );
    return {
      seen,
      listeners,
      kept: () => before.every((end, index) => end === ends()[index]),
    };
  }, alreadySelected);
  const sawEvent = (type: string) =>
    page.waitForFunction(({ events, wanted }) => events.seen.includes(wanted), {
      events,
      wanted: `${type} ${word}`,
    });
  try {
    await touch.send("Emulation.setEmitTouchEventsForMouse", {
      enabled: true,
      configuration: "mobile",
    });
    await touch.send("Input.emulateTouchFromMouseEvent", {
      type: "mousePressed",
      ...point,
      button: "left",
      clickCount: 1,
    });
    await sawEvent(alreadySelected ? "pointerdown" : "selectionchange");
    await whileSelected?.();
    await touch.send("Emulation.setEmitTouchEventsForMouse", {
      enabled: false,
    });
    await sawEvent("pointercancel");
    await sawEvent("touchcancel");
    expect(await events.evaluate(({ kept }) => kept())).toBe(true);
  } finally {
    await events.evaluate(({ listeners }) => listeners.abort());
    await touch.detach();
  }
}

export async function expectLongPressKeepsOfferHidden(
  paragraph: Locator,
  word: string,
  offer: Locator,
) {
  await longPressWord(paragraph, word, { alreadySelected: true });
  await paragraph
    .page()
    .evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => setTimeout(resolve, 0)),
        ),
    );
  await browserExpect(offer).toBeHidden();
}

interface Point {
  x: number;
  y: number;
}

export async function touchDrag(
  page: Page,
  from: Point,
  to: Point,
  held?: () => Promise<unknown>,
) {
  await touchMove(page, [[from, to]], held);
}

export async function touchMove(
  page: Page,
  fingers: [Point, Point][],
  held?: () => Promise<unknown>,
) {
  const touch = await page.context().newCDPSession(page);
  const send = (type: "touchStart" | "touchMove" | "touchEnd", part?: number) =>
    touch.send("Input.dispatchTouchEvent", {
      type,
      touchPoints:
        part === undefined
          ? []
          : fingers.map(([from, to], id) => ({
              id,
              x: from.x + (to.x - from.x) * part,
              y: from.y + (to.y - from.y) * part,
            })),
    });
  await send("touchStart", 0);
  await held?.();
  for (let step = 1; step <= 10; step++) await send("touchMove", step / 10);
  await send("touchEnd");
  await touch.detach();
}
