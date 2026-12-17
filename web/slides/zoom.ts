// Keep the slide under the pinch midpoint without scaling the presentation controls.
import { HEIGHT, WIDTH } from "../../src/shared/slides.js";

export function slideZoom(stage: HTMLElement, canvas: HTMLElement) {
  const touches = new Map<number, PointerEvent>();
  let scale = 1,
    x = 0,
    y = 0;
  function paint({ width, height }: DOMRectReadOnly) {
    const factor = Math.min(width / WIDTH, height / HEIGHT) * scale;
    const limitX = Math.max(0, (WIDTH * factor - width) / 2);
    const limitY = Math.max(0, (HEIGHT * factor - height) / 2);
    x = Math.max(-limitX, Math.min(limitX, x));
    y = Math.max(-limitY, Math.min(limitY, y));
    canvas.style.transform = `translate(${x}px, ${y}px) translate(-50%, -50%) scale(${factor})`;
  }
  function reset(rect: DOMRectReadOnly = stage.getBoundingClientRect()) {
    touches.clear();
    scale = 1;
    x = y = 0;
    paint(rect);
  }
  function move(event: PointerEvent) {
    const old = touches.get(event.pointerId);
    if (!old) return;
    touches.set(event.pointerId, event);
    if (touches.size === 1 && scale === 1) return;
    const rect = stage.getBoundingClientRect();
    const dx = event.clientX - old.clientX,
      dy = event.clientY - old.clientY;
    if (touches.size === 2) {
      const [a, b] = touches.values();
      const other = a === event ? b : a;
      const distance = (p: PointerEvent) =>
        Math.hypot(p.clientX - other.clientX, p.clientY - other.clientY);
      const before = distance(old);
      if (!before) return;
      const requested = (scale * distance(event)) / before;
      const next = requested < 1 + 1e-10 ? 1 : Math.min(8, requested);
      const cx = (old.clientX + other.clientX - rect.width) / 2 - rect.left;
      const cy = (old.clientY + other.clientY - rect.height) / 2 - rect.top;
      const ratio = next / scale;
      x = cx + dx / 2 + (x - cx) * ratio;
      y = cy + dy / 2 + (y - cy) * ratio;
      scale = next;
    } else if (touches.size === 1) {
      x += dx;
      y += dy;
    } else return;
    paint(rect);
  }
  return { reset, move, touches, zoomed: () => scale > 1 };
}
