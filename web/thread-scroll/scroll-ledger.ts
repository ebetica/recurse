// The thread's only offset writer and its batched scroll/edge controls.
// App offsets are recorded; other offsets (scrollbar, find-in-page, scripts)
// release the thread's holds. Hidden threads record their reset. Modeled by
// specs/tla/viewport/ViewportHolds.tla; dom.ts types the scroller read-only elsewhere.
import { msgsEl, scrollBtn, scrollEl as readOnly } from "../dom.js";
import { modelStep } from "../model-step/index.js";
import { BOTTOM_FOLLOW_THRESHOLD_PX } from "./scroll-anchor.js";

const scrollEl = readOnly as unknown as HTMLElement;

let recorded = 0;
let jumpTarget: number | null = null;
let jumpQueued = false;

/** Writes the thread offset and records where the browser landed it. */
export function writeThreadScroll(top: number): number {
  jumpTarget = null;
  scrollEl.scrollTop = top;
  return (recorded = scrollEl.scrollTop);
}

/** Records an offset the app's own layout produced, such as a clamp. */
export function recordThreadScroll(): void {
  // Invariant: Hiding the thread cancels a smooth jump without a scrollend.
  if (!scrollEl.clientHeight) jumpTarget = null;
  recorded = scrollEl.scrollTop;
}

/** Scrolls toward `top`; steps toward it are recorded as the app's. True
 * when the jump still needs a scrollend. */
export function jumpThreadScroll(
  top: number,
  behavior: ScrollBehavior,
): boolean {
  recorded = scrollEl.scrollTop;
  jumpTarget = Math.max(
    0,
    Math.min(top, scrollEl.scrollHeight - scrollEl.clientHeight),
  );
  // A short jump may round to no movement and never fire scrollend.
  if (Math.abs(jumpTarget - recorded) <= 1) {
    writeThreadScroll(jumpTarget);
    return false;
  }
  scrollEl.scrollTo({ top, behavior });
  return true;
}

/** Counts the thread as jumping from a row jump's release until it starts
 * next frame: a hold or bottom write there would cut it short. */
export function queueThreadJump(queued: boolean): void {
  jumpQueued = queued;
}

/** True while a jump is queued or its smooth scroll is still on its way. */
export function threadJumping(): boolean {
  if (jumpQueued) return true;
  return jumpTarget !== null && Math.abs(scrollEl.scrollTop - jumpTarget) > 1;
}

/** True until the jump's scrollend, an app write, the reader or hiding the
 * thread ends it, even once the offset has reached the target. */
export function threadJumpAwaited(): boolean {
  return jumpTarget !== null;
}

/** Moves the thread for reader input that sends no event of its own. */
export function scrollThreadForReader(top: number): void {
  modelStep("ViewportHolds", "PaneKeys", "thread");
  scrollEl.dispatchEvent(new Event("recurse:reader-scroll"));
  scrollEl.scrollTop = top;
}

/** True once the offset moved without the app; records it either way. */
export function threadScrolledByReader(): boolean {
  const top = scrollEl.scrollTop;
  const previous = recorded;
  recorded = top;
  if (!scrollEl.clientHeight || top === previous) return false;
  const target = jumpTarget;
  if (
    target !== null &&
    Math.sign(top - previous) === Math.sign(target - previous) &&
    Math.abs(target - top) < Math.abs(target - previous)
  )
    return false;
  jumpTarget = null;
  modelStep("ViewportHolds", "ForeignScroll", "thread");
  return true;
}

scrollEl.addEventListener("scrollend", () => (jumpTarget = null), {
  passive: true,
});

let scrollFrame = 0;
let pendingBottom = false;
export function updateScrollBtn(): void {
  if (scrollFrame) return;
  scrollFrame = requestAnimationFrame(() => {
    scrollFrame = 0;
    const height = scrollEl.scrollHeight;
    const viewport = scrollEl.clientHeight;
    const top = pendingBottom
      ? Math.max(0, height - viewport)
      : scrollEl.scrollTop;
    const fromBottom = height - top - viewport;
    if (pendingBottom) writeThreadScroll(top);
    pendingBottom = false;
    scrollBtn.classList.toggle(
      "visible",
      fromBottom > BOTTOM_FOLLOW_THRESHOLD_PX,
    );
    scrollEl.classList.toggle("content-above", top > 1);
    scrollEl.classList.toggle("content-below", fromBottom > 1);
  });
}
/** Coalesces bottom following and edge controls into one read/write batch. */
export function followThreadBottom(): void {
  pendingBottom = true;
  updateScrollBtn();
}
export function cancelThreadBottom(): void {
  pendingBottom = false;
}
scrollEl.addEventListener("scroll", updateScrollBtn, { passive: true });
// Disclosures/composer growth change edge fades without scroll events.
const edgeObserver = new ResizeObserver(updateScrollBtn);
edgeObserver.observe(scrollEl, { box: "content-box" });
edgeObserver.observe(msgsEl, { box: "content-box" });
