// Shared image gestures transform the frame and comment marks together.
// A vertical wheel zooms about the pointer, 1.2x per notch either way, so
// scrolling back undoes it; a horizontal or Shift wheel pans once zoomed and
// navigates at fit. Arrow keys pan once zoomed. Touch gestures are unchanged.
import { SLOP_PX } from "../touch-hold.js";

const editableBox = 'mark.report-cbox[role="button"]';

export function imageCommentHint(pointer?: string): string {
  if (pointer ? pointer !== "mouse" : matchMedia("(pointer: coarse)").matches)
    return "Hold to comment";
  return `${/Mac|iPhone|iPad/.test(navigator.platform) ? "⌘" : "Ctrl"}-drag to comment`;
}

function wheelPixels(event: WheelEvent, viewport: HTMLElement) {
  const unit = event.deltaMode === 1 ? 16 : 1;
  return {
    x: event.deltaX * (event.deltaMode === 2 ? viewport.clientWidth : unit),
    y: event.deltaY * (event.deltaMode === 2 ? viewport.clientHeight : unit),
  };
}

let wheelDistance = 0;
let wheelNavigated = false;
let wheelIdle: ReturnType<typeof setTimeout> | undefined;

/** Share the wheel stream's latch across image replacements and file tabs. */
export function installImageWheelNavigation(
  gallery: HTMLElement,
  step: (delta: -1 | 1) => void,
): void {
  gallery.addEventListener(
    "wheel",
    (event) => {
      clearTimeout(wheelIdle);
      wheelIdle = setTimeout(() => {
        wheelDistance = 0;
        wheelNavigated = false;
      }, 250);
      const viewport = (event.target as Element).closest<HTMLElement>(
        ".image-zoom-viewport",
      );
      if (!viewport) return;
      const { x, y } = wheelPixels(event, viewport);
      if (
        wheelNavigated ||
        viewport.dataset.zoomed === "true" ||
        event.ctrlKey ||
        event.metaKey ||
        Math.abs(x) <= Math.abs(y)
      )
        return;
      wheelDistance += x;
      if (Math.abs(wheelDistance) < 60) return;
      wheelNavigated = true;
      step(wheelDistance > 0 ? 1 : -1);
    },
    { passive: true },
  );
}

const panners = new WeakMap<HTMLElement, (dx: number, dy: number) => void>();

export function revealImageBox(mark: Element): boolean {
  const viewport = mark.closest<HTMLElement>(".image-zoom-viewport");
  if (!viewport) return false;
  if (viewport.dataset.zoomed === "true") {
    const box = mark.getBoundingClientRect();
    const area = viewport.getBoundingClientRect();
    panners.get(viewport)?.(
      area.left + area.width / 2 - box.left - box.width / 2,
      area.top + area.height / 2 - box.top - box.height / 2,
    );
  }
  return true;
}

/** Pan a zoomed image by an arrow key; false at fit, where arrows step. */
export function panZoomedImage(viewport: HTMLElement, key: string): boolean {
  const pan = panners.get(viewport);
  if (!pan || viewport.dataset.zoomed !== "true") return false;
  const step = 40;
  const moves: Record<string, [number, number]> = {
    ArrowLeft: [step, 0],
    ArrowRight: [-step, 0],
    ArrowUp: [0, step],
    ArrowDown: [0, -step],
  };
  const move = moves[key];
  if (!move) return false;
  pan(...move);
  return true;
}

export function installImageZoom(image: HTMLImageElement): void {
  const frame = image.closest<HTMLElement>(".files-image-frame");
  if (frame) installFrameZoom(frame);
}

export function installFrameZoom(
  frame: HTMLElement,
  controls?: {
    zoomIn: HTMLButtonElement;
    zoomOut: HTMLButtonElement;
    fit: HTMLButtonElement;
    maxScale: () => number;
  },
): void {
  const viewport = frame.parentElement;
  if (!viewport || viewport.dataset.imageZoom) return;
  viewport.dataset.imageZoom = "1";
  const updateHint = (event: PointerEvent) => {
    const pane = viewport.closest<HTMLElement>(".image-popout-body");
    if (!pane || !event.pointerType) return;
    pane.dataset.imagePointer = event.pointerType;
    const hint = pane.querySelector<HTMLElement>("[data-image-comment-hint]");
    if (hint) hint.textContent = imageCommentHint(event.pointerType);
  };
  viewport.addEventListener("pointerdown", updateHint);
  viewport.addEventListener("pointermove", updateHint);
  let scale = 1,
    x = 0,
    y = 0;
  const pointers = new Map<number, { x: number; y: number }>();
  let tap = { time: 0, x: 0, y: 0 };
  let moved = false;
  let pinched = false;
  let lastPointerTouch = false;
  const reset = controls?.fit ?? document.createElement("button");
  if (!controls) {
    reset.type = "button";
    reset.className = "btn sm image-zoom-reset";
    reset.textContent = "Fit image";
    viewport.append(reset);
  }
  const paint = () => {
    const limitX = (frame.offsetWidth * (scale - 1)) / 2;
    const limitY = (frame.offsetHeight * (scale - 1)) / 2;
    x = Math.max(-limitX, Math.min(limitX, x));
    y = Math.max(-limitY, Math.min(limitY, y));
    frame.style.transform = `translate(${x}px, ${y}px) scale(${scale})`;
    frame.style.setProperty("--image-scale", String(scale));
    viewport.dataset.zoomed = String(scale > 1);
    if (!controls) reset.hidden = scale === 1;
  };
  const zoom = (next: number, cx: number, cy: number) => {
    // Opposite wheel deltas can leave a rounding remainder above fit.
    next = next < 1 + 1e-10 ? 1 : Math.min(controls?.maxScale() ?? 8, next);
    const rect = viewport.getBoundingClientRect();
    const px = cx - rect.left - rect.width / 2;
    const bottom = parseFloat(getComputedStyle(viewport).paddingBottom) || 0;
    const py = cy - rect.top - (rect.height - bottom) / 2;
    x = px - ((px - x) * next) / scale;
    y = py - ((py - y) * next) / scale;
    scale = next;
    paint();
  };
  reset.onclick = () => {
    if (!controls && document.activeElement === reset)
      viewport
        .closest<HTMLElement>(".image-view")
        ?.focus({ preventScroll: true });
    scale = 1;
    x = y = 0;
    paint();
  };
  if (controls) {
    const stepZoom = (factor: number) => {
      const rect = viewport.getBoundingClientRect();
      zoom(
        scale * factor,
        rect.left + rect.width / 2,
        rect.top + rect.height / 2,
      );
    };
    controls.zoomIn.onclick = () => stepZoom(2);
    controls.zoomOut.onclick = () => stepZoom(0.5);
    viewport.addEventListener("keydown", (event) => {
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey)
        return;
      if (panZoomedImage(viewport, event.key)) event.preventDefault();
    });
  }
  panners.set(viewport, (dx, dy) => {
    x += dx;
    y += dy;
    paint();
  });
  viewport.addEventListener(
    "wheel",
    (event) => {
      event.preventDefault();
      const delta = wheelPixels(event, viewport);
      const sideways = event.shiftKey || Math.abs(delta.x) > Math.abs(delta.y);
      if (sideways && !event.ctrlKey && !event.metaKey) {
        if (scale === 1) return;
        x -= delta.x || delta.y;
        if (delta.x) y -= delta.y;
        paint();
      } else
        zoom(
          scale *
            (controls || event.ctrlKey || event.metaKey
              ? Math.exp(-delta.y * 0.01)
              : 1.2 ** (-delta.y / 100)),
          event.clientX,
          event.clientY,
        );
    },
    { passive: false },
  );
  viewport.addEventListener("dblclick", (event) => {
    if (lastPointerTouch || (event.target as Element).closest("button")) return;
    event.preventDefault();
    zoom(scale === 1 ? 2 : 1, event.clientX, event.clientY);
  });
  viewport.addEventListener("pointerdown", (event) => {
    if ((event.target as Element).closest("button") || event.button !== 0)
      return;
    lastPointerTouch = event.pointerType !== "mouse";
    if (!pointers.size) {
      moved = false;
      pinched = false;
    }
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (pointers.size > 1) {
      pinched = true;
      tap.time = 0;
      for (const id of pointers.keys()) viewport.setPointerCapture(id);
      return;
    }
    const box = (event.target as Element).closest(editableBox);
    (box ?? viewport).setPointerCapture(event.pointerId);
  });
  viewport.addEventListener("pointermove", (event) => {
    const old = pointers.get(event.pointerId);
    if (!old) return;
    const next = { x: event.clientX, y: event.clientY };
    const dx = next.x - old.x,
      dy = next.y - old.y;
    const onBox = (event.target as Element).matches(editableBox);
    if (
      pointers.size === 1 &&
      (onBox || (!moved && event.pointerType !== "mouse")) &&
      Math.hypot(dx, dy) <= SLOP_PX
    )
      return;
    if (onBox) viewport.setPointerCapture(event.pointerId);
    if (Math.hypot(dx, dy) > 1) moved = true;
    if (pointers.size === 2) {
      const other = [...pointers.entries()].find(
        ([id]) => id !== event.pointerId,
      )![1];
      const before = Math.hypot(old.x - other.x, old.y - other.y);
      const after = Math.hypot(next.x - other.x, next.y - other.y);
      if (before)
        zoom(
          (scale * after) / before,
          (old.x + other.x) / 2,
          (old.y + other.y) / 2,
        );
      x += dx / 2;
      y += dy / 2;
      paint();
    } else if (
      scale > 1 &&
      !frame.hasPointerCapture(event.pointerId) &&
      !(event.pointerType === "mouse" && (event.ctrlKey || event.metaKey))
    ) {
      x += dx;
      y += dy;
      paint();
    }
    pointers.set(event.pointerId, next);
  });
  const end = (event: PointerEvent) => {
    if (!pointers.delete(event.pointerId)) return;
    if (
      event.type === "pointerup" &&
      event.pointerType !== "mouse" &&
      !moved &&
      !pinched &&
      !(event.target as Element).matches(editableBox) &&
      !frame.hasPointerCapture(event.pointerId)
    ) {
      // Invariant: Taps are timed by when they happened, so a busy page
      // still sees a quick double tap as one.
      const now = event.timeStamp;
      if (
        now - tap.time < 300 &&
        Math.hypot(event.clientX - tap.x, event.clientY - tap.y) < 24
      ) {
        zoom(scale === 1 ? 2 : 1, event.clientX, event.clientY);
        tap.time = 0;
      } else tap = { time: now, x: event.clientX, y: event.clientY };
    }
  };
  viewport.addEventListener("pointerup", end);
  viewport.addEventListener("pointercancel", end);
  paint();
}
