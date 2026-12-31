// Draw selection-comment boxes on Files and Artifact images/PDFs. Image mouse comments
// require a modifier; touch and pen hold before dragging. PDF mouse drag is
// unchanged. A touch tap on a PDF page explains the gesture; native cancel abandons it.
import type { CommentBox } from "../comment-state.js";
import { imageCommentHint } from "../../image-preview/index.js";
import { HOLD_MS, SLOP_PX } from "../../touch-hold.js";

const inlineSources = new WeakMap<Element, Promise<string | null>>();

/** Register the authored position and the actual immutable source after decode. */
export function registerInlineBoxFrame(
  frame: HTMLElement,
  index: number,
  source: Promise<string | null>,
): void {
  frame.classList.add("report-box-frame");
  frame.dataset.boxImage = String(index);
  frame.title = imageCommentHint();
  inlineSources.set(
    frame,
    source.then((value) => {
      if (!value) return null;
      const url = new URL(value, location.href);
      url.searchParams.delete("refresh");
      return url.href;
    }),
  );
}

/** Mutable or missing images do not have an immutable source for reanchoring. */
export function inlineBoxSource(
  frame: Element,
): Promise<string | null> | undefined {
  return inlineSources.get(frame);
}

// Values longer than the server's box src/alt caps are stored as a digest.
function fitted(value: string, limit: number): string {
  if (value.length <= limit) return value;
  const hashes = [0x811c9dc5, 0x2f8a1c3b, 0x6b43a9b5, 0x9e3779b9];
  for (let index = 0; index < value.length; index++)
    for (let lane = 0; lane < hashes.length; lane++)
      hashes[lane] = Math.imul(
        hashes[lane]! ^ value.charCodeAt(index),
        16777619 + 2 * lane,
      );
  const hex = hashes.map((hash) => (hash >>> 0).toString(16).padStart(8, "0"));
  return `digest:${value.length}:${hex.join("")}`;
}

/** An inline image's authored source and alt text, which stay the same when images are added around it. */
export function boxImageIdentity(
  frame: Element,
): { src: string; alt: string } | null {
  const src = (frame as HTMLElement).dataset.imageSource;
  return src === undefined
    ? null
    : {
        src: fitted(src, 2048),
        alt: fitted(frame.querySelector("img")?.alt ?? "", 1000),
      };
}

/** Find the exact source of a box, even when the document was remounted. */
export function findBoxFrame(root: Element, box: CommentBox): Element | null {
  const source = box.image
    ? `[data-box-image="${box.image}"]`
    : box.page
      ? `[data-page="${box.page}"]`
      : ":not([data-box-image], [data-page])";
  const selector = `.report-box-frame${source}`;
  return root.matches(selector) ? root : root.querySelector(selector);
}

type BoxCommentOffer = (
  frame: Element,
  mark: HTMLElement,
  box: CommentBox,
) => void;
let offerBoxComment: BoxCommentOffer;

export function configureBoxCommentOffer(offer: BoxCommentOffer): void {
  offerBoxComment = offer;
}

/** Show `box` as a highlight over its frame. */
export function placeBox(
  frame: Element,
  box: CommentBox,
  mark = frame.ownerDocument.createElement("mark"),
): HTMLElement {
  mark.className = "report-cmark report-cbox";
  Object.assign(mark.style, {
    left: `${box.x * 100}%`,
    top: `${box.y * 100}%`,
    width: `${box.w * 100}%`,
    height: `${box.h * 100}%`,
  });
  if (mark.parentNode !== frame) frame.append(mark);
  return mark;
}

const MIN_IMAGE_BOX_PX = 4;
const MIN_PDF_BOX_FRACTION = 0.01;

interface Point {
  x: number;
  y: number;
}
interface Press {
  id: number;
  frame: HTMLElement;
  from: Point;
  client: Point;
  time: number;
  timer?: number;
  mark?: HTMLElement;
}

let touchDrew = false;
/** Whether the latest touch drew a box, so it must not also swipe. */
export function touchDrewBox(): boolean {
  return touchDrew;
}

function pointIn(rect: DOMRectReadOnly, event: PointerEvent): Point {
  const clamp = (value: number) => Math.min(1, Math.max(0, value));
  return {
    x: clamp((event.clientX - rect.left) / rect.width),
    y: clamp((event.clientY - rect.top) / rect.height),
  };
}

function boxOf(frame: HTMLElement, a: Point, b: Point): CommentBox {
  const page = Number(frame.dataset.page);
  const image = Number(frame.dataset.boxImage);
  return {
    ...(page ? { page } : image ? { image } : {}),
    x: Math.min(a.x, b.x),
    y: Math.min(a.y, b.y),
    w: Math.abs(a.x - b.x),
    h: Math.abs(a.y - b.y),
  };
}

/** Let boxes be drawn on every `.report-box-frame` inside `pane`. */
export function installBoxComments(
  pane: HTMLElement,
  signal?: AbortSignal,
): void {
  let press: Press | null = null;
  let drawnFrame: HTMLElement | null = null;
  let hint: HTMLElement | null = null;
  let hintTimer: number | undefined;
  const clearHint = () => {
    clearTimeout(hintTimer);
    hint?.remove();
    hint = null;
  };
  const showHint = (frame: HTMLElement, point: Point) => {
    clearHint();
    hint = document.createElement("span");
    hint.className = "files-box-hint";
    hint.setAttribute("role", "status");
    hint.textContent = "Hold, then drag to comment on an area";
    const host = frame.closest('[data-zoomed="true"]') ?? frame;
    const area = host.getBoundingClientRect();
    const image = frame.getBoundingClientRect();
    const x = image.x - area.x + point.x * image.width;
    const y = image.y - area.y + point.y * image.height;
    hint.style.left = `${Math.max(8, Math.min(x - 140, area.width - 288))}px`;
    hint.style.top = `${Math.max(40, y - 12)}px`;
    host.append(hint);
    hintTimer = window.setTimeout(clearHint, 2000);
  };
  const cancel = () => {
    if (!press) return;
    clearTimeout(press.timer);
    if (press.frame.hasPointerCapture(press.id))
      press.frame.releasePointerCapture(press.id);
    press.mark?.remove();
    press = null;
  };
  signal?.addEventListener(
    "abort",
    () => {
      cancel();
      clearHint();
    },
    { once: true },
  );
  const begin = (current: Press) => {
    current.mark = placeBox(
      current.frame,
      boxOf(current.frame, current.from, current.from),
    );
  };
  pane.addEventListener(
    "pointerdown",
    (event) => {
      clearHint();
      touchDrew = false;
      drawnFrame = null;
      cancel();
      const frame = (event.target as Element).closest<HTMLElement>(
        ".report-box-frame",
      );
      if (!event.isPrimary || event.button !== 0 || !frame?.offsetHeight)
        return;
      const inline = !!frame.dataset.boxImage;
      if (inline && frame.hasAttribute("aria-busy")) return;
      const image = inline || !!frame.closest(".image-zoom-viewport");
      if (image && event.pointerType === "mouse") {
        const mac = /Mac|iPhone|iPad/.test(navigator.platform);
        if (!(mac ? event.metaKey : event.ctrlKey)) return;
      }
      const current: Press = {
        id: event.pointerId,
        frame,
        from: pointIn(frame.getBoundingClientRect(), event),
        client: { x: event.clientX, y: event.clientY },
        time: event.timeStamp,
      };
      press = current;
      if (
        event.pointerType === "mouse" ||
        (!image && event.pointerType !== "touch")
      ) {
        event.preventDefault();
        frame.setPointerCapture(event.pointerId);
        begin(current);
        return;
      }
      current.timer = window.setTimeout(() => {
        if (press !== current || !current.frame.isConnected) return;
        touchDrew = true;
        current.frame.setPointerCapture(current.id);
        begin(current);
        current.mark!.classList.add("files-box-start");
        navigator.vibrate?.(10);
      }, HOLD_MS);
    },
    { signal },
  );
  // Invariant: Capture phase runs before the image viewer's own handler, so
  // a drag that cancels the hold here pans with this same move.
  pane.addEventListener(
    "pointermove",
    (event) => {
      if (event.pointerId !== press?.id) return;
      const { frame, mark, client } = press;
      if (!mark || mark.classList.contains("files-box-start")) {
        if (
          Math.hypot(event.clientX - client.x, event.clientY - client.y) <=
          SLOP_PX
        )
          return;
        // Invariant: Holds are timed by when the finger moved, so a busy
        // page that ran the hold timer first still pans a quick drag.
        if (!mark || event.timeStamp - press.time < HOLD_MS) {
          touchDrew = false;
          cancel();
          frame
            .closest(".image-zoom-viewport")
            ?.setPointerCapture(event.pointerId);
          return;
        }
      }
      const to = pointIn(frame.getBoundingClientRect(), event);
      placeBox(frame, boxOf(frame, press.from, to), mark);
    },
    { capture: true, signal },
  );
  // Invariant: Capture phase releases a quick tap's hold before the image
  // viewer's handler, so a busy page that ran the hold timer first still taps.
  pane.addEventListener(
    "pointerup",
    (event) => {
      if (event.pointerId !== press?.id) return;
      const { frame, mark, time } = press;
      if (
        !mark?.classList.contains("files-box-start") ||
        event.timeStamp - time >= HOLD_MS
      )
        return;
      touchDrew = false;
      frame.releasePointerCapture(event.pointerId);
      mark.remove();
      press.mark = undefined;
    },
    { capture: true, signal },
  );
  pane.addEventListener(
    "pointerup",
    (event) => {
      if (event.pointerId !== press?.id) return;
      const { frame, from, mark, timer } = press;
      clearTimeout(timer);
      press = null;
      if (!mark) {
        const button = (event.target as Element).closest<HTMLElement>(
          'mark.report-cbox[role="button"]',
        );
        // Chromium can omit click just after a pan. Replace it only when we can
        // cancel the native click, which could hit Delete on the newly opened card.
        if (event.pointerType === "touch" && button?.dataset.thread)
          button.addEventListener(
            "touchend",
            (end) => {
              if (!end.cancelable) return;
              end.preventDefault();
              button.click();
            },
            { once: true, passive: false, signal },
          );
        if (event.pointerType !== "mouse" && frame.dataset.page && !button)
          showHint(frame, from);
        return;
      }
      const rect = frame.getBoundingClientRect();
      const box = boxOf(frame, from, pointIn(rect, event));
      const tooSmall = box.page
        ? box.w < MIN_PDF_BOX_FRACTION || box.h < MIN_PDF_BOX_FRACTION
        : mark.classList.contains("files-box-start") ||
          box.w * rect.width < MIN_IMAGE_BOX_PX ||
          box.h * rect.height < MIN_IMAGE_BOX_PX;
      if (tooSmall) {
        mark.remove();
        if (box.image && event.pointerType !== "mouse") {
          drawnFrame = frame;
          showHint(frame, from);
        }
      } else {
        drawnFrame = frame;
        offerBoxComment(frame, placeBox(frame, box, mark), box);
      }
    },
    { signal },
  );
  // The drag's click must not follow a link or refocus the dock behind the editor.
  pane.addEventListener(
    "click",
    (event) => {
      if (!event.detail || !drawnFrame?.contains(event.target as Node)) return;
      event.preventDefault();
      event.stopPropagation();
    },
    { capture: true, signal },
  );
  pane.addEventListener("pointercancel", cancel, { signal });
  // Invariant: Once a held finger draws, its moves must not scroll the pane.
  pane.addEventListener(
    "touchmove",
    (event) => {
      if (event.touches.length !== 1) cancel();
      else if (press?.mark && event.cancelable) event.preventDefault();
    },
    { passive: false, signal },
  );
  // Invariant: Chrome's long-press menu must not take over an armed touch;
  // native scroll/pinch pointercancel still cancels, even after capture.
  for (const type of ["contextmenu", "dragstart", "selectstart"])
    pane.addEventListener(
      type,
      (event) => {
        if (
          press ||
          (type === "contextmenu" &&
            (event as PointerEvent).pointerType === "touch" &&
            (event.target as Element).closest(".report-box-frame"))
        )
          event.preventDefault();
      },
      { signal },
    );
}
