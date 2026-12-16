// All deltas and guides are in the same authoring coordinates as slides.json.
import { WIDTH, HEIGHT, type Slide } from "../../src/shared/slides.js";
import { placed } from "./canvas.js";
import type { Box } from "./deck.js";

function bounds(boxes: Box[]): Box {
  const x = Math.min(...boxes.map((b) => b.x)),
    y = Math.min(...boxes.map((b) => b.y));
  return {
    x,
    y,
    w: Math.max(...boxes.map((b) => b.x + b.w)) - x,
    h: Math.max(...boxes.map((b) => b.y + b.h)) - y,
  };
}
const clamp = (n: number, low: number, high: number) =>
  Math.max(low, Math.min(high, n));
function stops(pos: number, size: number) {
  return [pos, pos + size / 2, pos + size];
}
function snap(
  delta: number,
  moving: number[],
  fixed: number[],
  threshold: number,
  nudge: boolean,
  spacing?: { start: number; end: number },
) {
  if (nudge && !delta) return { shift: 0 };
  const eligible = (shift: number) =>
    !nudge || (Number.isInteger(shift) && shift * delta > 0);
  let guide: number | undefined,
    shift = delta;
  for (const from of moving)
    for (const to of fixed) {
      const distance = Math.abs(from + delta - to);
      if (distance < threshold && eligible(to - from)) {
        guide = to;
        shift = to - from;
        threshold = distance;
      }
    }
  if (spacing) {
    const offset = Math.round(
      (spacing.start + spacing.end - moving[0] - moving[2]) / 2,
    );
    if (guide !== undefined && offset === shift)
      return { shift, guide, spacing };
    if (Math.abs(offset - delta) < threshold && eligible(offset))
      return { shift: offset, spacing };
  }
  return { shift, guide };
}

// Only measure neighbours crossed by the moving frame's midline.
function gap(
  boxes: Box[],
  x: number,
  y: number,
  w: number,
  h: number,
  vertical: boolean,
) {
  const mid = y + h / 2;
  let start = -Infinity,
    end = Infinity;
  for (const b of boxes) {
    const near = vertical ? b.y : b.x,
      far = near + (vertical ? b.h : b.w);
    const cross = vertical ? b.x : b.y;
    if (mid < cross || mid > cross + (vertical ? b.w : b.h)) continue;
    if (far <= x) start = Math.max(start, far);
    else if (near >= x + w) end = Math.min(end, near);
    else return;
  }
  return Number.isFinite(end - start) && end - start > w + 1
    ? { start, end }
    : undefined;
}
export function selection(slide: Slide, ids: string[]) {
  const boxes = slide.elements.map((_, i) => placed(slide, i));
  const active = boxes.filter((_, i) => ids.includes(slide.elements[i].id));
  const frame = bounds(active);
  const neighbours = boxes.filter((b) => !active.includes(b));
  const others = [{ x: 0, y: 0, w: WIDTH, h: HEIGHT }, ...neighbours];
  const fixedX = others.flatMap((b) => stops(b.x, b.w));
  const fixedY = others.flatMap((b) => stops(b.y, b.h));
  const image = slide.elements.some(
    (e) => e.type === "image" && ids.includes(e.id),
  );
  function transform(
    dx: number,
    dy: number,
    { edge = "", threshold = 0, shift = false, nudge = false } = {},
  ) {
    let { x, y, w, h } = frame;
    const left = edge.includes("w"),
      top = edge.includes("n");
    const horizontal = left || edge.includes("e"),
      vertical = top || edge.includes("s");
    const xs = snap(
      dx,
      edge ? (horizontal ? [left ? x : x + w] : []) : stops(x, w),
      fixedX,
      threshold,
      nudge,
      !edge && threshold
        ? gap(neighbours, x + dx, y + dy, w, h, false)
        : undefined,
    );
    const ys = snap(
      dy,
      edge ? (vertical ? [top ? y : y + h] : []) : stops(y, h),
      fixedY,
      threshold,
      nudge,
      !edge && threshold
        ? gap(neighbours, y + dy, x + dx, h, w, true)
        : undefined,
    );
    if (!edge) {
      x = clamp(x + xs.shift, 0, Math.max(x, WIDTH - w));
      y = clamp(y + ys.shift, 0, Math.max(y, HEIGHT - h));
    } else {
      if (horizontal) w += left ? -xs.shift : xs.shift;
      if (vertical) h += top ? -ys.shift : ys.shift;
      const maxW = left ? x + frame.w : WIDTH - x,
        maxH = top ? y + frame.h : HEIGHT - y;
      if (image !== shift) {
        const sx = w / frame.w,
          sy = h / frame.h;
        const factor = clamp(
          Math.abs(sx - 1) > Math.abs(sy - 1) ? sx : sy,
          Math.max(1 / frame.w, 1 / frame.h),
          Math.min(maxW / frame.w, maxH / frame.h),
        );
        w = frame.w * factor;
        h = frame.h * factor;
      } else {
        w = clamp(w, 1, maxW);
        h = clamp(h, 1, maxH);
      }
      if (left) x += frame.w - w;
      if (top) y += frame.h - h;
    }
    const next = boxes.map((b) =>
      active.includes(b)
        ? {
            x: clamp(Math.round(x + ((b.x - frame.x) * w) / frame.w), 0, WIDTH),
            y: clamp(
              Math.round(y + ((b.y - frame.y) * h) / frame.h),
              0,
              HEIGHT,
            ),
            w: clamp(Math.round((b.w * w) / frame.w), 1, WIDTH),
            h: clamp(Math.round((b.h * h) / frame.h), 1, HEIGHT),
          }
        : b,
    );
    const rect = bounds(next.filter((_, i) => active.includes(boxes[i])));
    const elements = slide.elements.map((e, i) =>
      next[i] === boxes[i] ? e : { ...e, ...next[i] },
    );
    return {
      elements,
      rect,
      xGap: xs.spacing,
      yGap: ys.spacing,
      vertical:
        xs.guide !== undefined && stops(rect.x, rect.w).includes(xs.guide)
          ? xs.guide
          : undefined,
      horizontal:
        ys.guide !== undefined && stops(rect.y, rect.h).includes(ys.guide)
          ? ys.guide
          : undefined,
    };
  }
  return { frame, transform };
}
