// Shared file and image stepping, without taking over zoom or box gestures.
import { touchDrewBox } from "../comments/box/index.js";
import { installImageWheelNavigation } from "../image-preview/index.js";

export const coarsePointer = matchMedia("(pointer: coarse)");

// Invariant: A horizontal swipe steps files only at normal zoom and only when
// no element under the finger scrolls sideways; pinch-zoomed drags pan. The
// image follows the finger; with `close`, a long vertical swipe at fit closes.
export function installSwipe(
  element: HTMLElement,
  step: (delta: -1 | 1, swiped?: boolean) => void,
  close?: () => void,
): void {
  installImageWheelNavigation(element, step);
  let start: { x: number; y: number } | null = null;
  let viewport: HTMLElement | null = null;
  const scrollsSideways = (node: Element | null): boolean => {
    for (let at = node; at && at !== element; at = at.parentElement)
      if (at.scrollWidth > at.clientWidth + 1) return true;
    return false;
  };
  const settle = () => {
    if (!viewport) return;
    viewport.classList.add("swipe-settle");
    viewport.style.removeProperty("transform");
    viewport = null;
  };
  element.addEventListener(
    "touchstart",
    (event) => {
      const target = event.target as Element;
      start =
        event.touches.length === 1 &&
        (window.visualViewport?.scale ?? 1) <= 1.01 &&
        !target.closest('[data-zoomed="true"]') &&
        target.closest(".files-detail") &&
        (!close || target.closest(".image-zoom-viewport")) &&
        (close || !scrollsSideways(target))
          ? { x: event.touches[0]!.clientX, y: event.touches[0]!.clientY }
          : null;
      settle();
      viewport = start
        ? target.closest<HTMLElement>(".image-view .image-zoom-viewport")
        : null;
      viewport?.classList.remove(
        "swipe-settle",
        "swipe-enter-next",
        "swipe-enter-previous",
      );
    },
    { passive: true },
  );
  element.addEventListener(
    "touchmove",
    (event) => {
      const touch = event.touches[0];
      if (!start || !viewport || !touch || event.touches.length !== 1) return;
      if (touchDrewBox()) return settle();
      const dx = touch.clientX - start.x;
      const dy = touch.clientY - start.y;
      viewport.style.transform =
        Math.abs(dx) >= Math.abs(dy)
          ? `translateX(${dx}px)`
          : close
            ? `translateY(${dy}px)`
            : "";
    },
    { passive: true },
  );
  element.addEventListener("touchcancel", () => {
    start = null;
    settle();
  });
  element.addEventListener(
    "touchend",
    (event) => {
      const touch = event.changedTouches[0];
      const began = start;
      start = null;
      settle();
      if (
        !began ||
        !touch ||
        touchDrewBox() ||
        (event.target as Element).closest('[data-zoomed="true"]')
      )
        return;
      const dx = touch.clientX - began.x;
      const dy = touch.clientY - began.y;
      if (Math.abs(dx) >= 50 && Math.abs(dx) > Math.abs(dy))
        step(dx < 0 ? 1 : -1, true);
      else if (close && Math.abs(dy) >= 120 && Math.abs(dy) > Math.abs(dx))
        close();
    },
    { passive: true },
  );
}
