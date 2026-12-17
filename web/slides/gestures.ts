// Hit targets use screen pixels, not slide coordinates.
import interact from "interactjs";
import { WIDTH } from "../../src/shared/slides.js";
import { selection } from "./geometry.js";
import type { Draft, Box } from "./deck.js";
import type { attachSlides } from "./viewer.js";

export function gestures(
  { root, stage, canvas, pinching }: ReturnType<typeof attachSlides>,
  draft: Draft,
  positionTools: (center: number, top: number) => void,
  commit: () => void,
  select: (event: PointerEvent) => void,
  signal: AbortSignal,
) {
  const frame = document.createElement("div");
  frame.className = "slide-frame";
  for (const edge of ["nw", "n", "ne", "w", "e", "sw", "s", "se"]) {
    const handle = document.createElement("div");
    handle.className = "slide-handle";
    handle.dataset.edge = edge;
    handle.style.left = edge.includes("w")
      ? "0"
      : edge.includes("e")
        ? "100%"
        : "50%";
    handle.style.top = edge.includes("n")
      ? "0"
      : edge.includes("s")
        ? "100%"
        : "50%";
    handle.style.cursor = `${edge}-resize`;
    frame.append(handle);
  }
  const vertical = document.createElement("div"),
    horizontal = document.createElement("div");
  vertical.className = "slide-guide vertical";
  horizontal.className = "slide-guide horizontal";
  root.append(frame);
  stage.append(vertical, horizontal);
  function spacing(across: boolean) {
    const pair = [document.createElement("div"), document.createElement("div")];
    for (const bar of pair)
      bar.className = `slide-guide gap ${across ? "across" : "down"}`;
    stage.append(...pair);
    return (
      gap: { start: number; end: number } | undefined,
      box: Box,
      s: number,
      left: number,
      top: number,
    ) => {
      for (const bar of pair) bar.hidden = !gap;
      if (!gap) return;
      const { x, y, w, h } = box;
      const from = across ? x : y,
        to = from + (across ? w : h);
      pair.forEach((bar, i) => {
        const pos = i ? to : gap.start;
        bar.style.left = `${left + (across ? pos : x + w / 2) * s}px`;
        bar.style.top = `${top + (across ? y + h / 2 : pos) * s}px`;
        bar.style[across ? "width" : "height"] =
          `${(i ? gap.end - to : from - gap.start) * s}px`;
      });
    };
  }
  const across = spacing(true),
    down = spacing(false);
  const scale = () => canvas.getBoundingClientRect().width / WIDTH;
  function position(box: Box) {
    const area = root.getBoundingClientRect(),
      rect = canvas.getBoundingClientRect();
    const factor = scale();
    const x = rect.left - area.left + box.x * factor,
      y = rect.top - area.top + box.y * factor;
    const w = box.w * factor,
      h = box.h * factor;
    const size = frame.firstElementChild!.getBoundingClientRect().width;
    const width = Math.max(w, 2 * size),
      height = Math.max(h, 2 * size);
    const left = Math.max(
      size / 2,
      Math.min(area.width - width - size / 2, x + (w - width) / 2),
    );
    const top = y + (h - height) / 2;
    Object.assign(frame.style, {
      left: `${left}px`,
      top: `${top}px`,
      width: `${width}px`,
      height: `${height}px`,
    });
    positionTools(x + w / 2, top - size / 2);
  }
  function update() {
    frame.hidden = !draft.ids.length || !!canvas.querySelector(".doc-editing");
    for (const item of canvas.querySelectorAll<HTMLElement>(".slide-element"))
      item.classList.toggle(
        "selected",
        draft.ids.includes(draft.slide.elements[Number(item.dataset.index)].id),
      );
    if (draft.ids.length) position(selection(draft.slide, draft.ids).frame);
  }
  const observer = new ResizeObserver(update);
  observer.observe(stage, { box: "border-box" });
  observer.observe(root, { box: "border-box" });
  let edge = "",
    radius = 5;
  let change: ReturnType<ReturnType<typeof selection>["transform"]> | undefined;
  let start: ReturnType<typeof selection> | undefined;
  let original = draft.slide;
  let press: PointerEvent;
  let previous = draft.ids;
  root.addEventListener(
    "pointerdown",
    (event) => {
      if (!event.isPrimary) return;
      press = event;
      edge = (event.target as HTMLElement).dataset.edge ?? "";
      radius = event.pointerType === "touch" ? 9 : 5;
      if (edge) stage.focus({ preventScroll: true });
    },
    { signal },
  );
  const drag = interact(root)
    .draggable({
      allowFrom: ".slide-element, .slide-handle",
      ignoreFrom: ".doc-editing, .presenting, .slide-strip",
      listeners: {
        start() {
          if (pinching()) return;
          previous = draft.ids;
          if (!edge && press.pointerType === "touch") select(press);
          if (!draft.ids.length) return;
          original = draft.slide;
          start = selection(original, draft.ids);
          root.classList.add("dragging");
        },
        move(event) {
          if (pinching() || !start || original !== draft.slide) return;
          const s = scale();
          change = start.transform(
            (event.clientX - event.clientX0) / s,
            (event.clientY - event.clientY0) / s,
            {
              edge,
              threshold: event.altKey ? 0 : radius / s,
              shift: event.shiftKey,
            },
          );
          change.elements.forEach((item, i) => {
            if (!draft.ids.includes(item.id)) return;
            const el = canvas.children[i] as HTMLElement;
            Object.assign(el.style, {
              left: `${item.x}px`,
              top: `${item.y}px`,
              width: `${item.w}px`,
              height: `${item.h}px`,
            });
          });
          position(change.rect);
          const rect = canvas.getBoundingClientRect(),
            bounds = stage.getBoundingClientRect(),
            left = rect.left - bounds.left,
            top = rect.top - bounds.top;
          across(change.xGap, change.rect, s, left, top);
          down(change.yGap, change.rect, s, left, top);
          vertical.hidden = change.vertical === undefined;
          horizontal.hidden = change.horizontal === undefined;
          if (!vertical.hidden)
            vertical.style.left = `${left + change.vertical! * s}px`;
          if (!horizontal.hidden)
            horizontal.style.top = `${top + change.horizontal! * s}px`;
        },
        end() {
          root.classList.remove("dragging");
          if (start && original === draft.slide && pinching()) {
            draft.ids = previous;
            commit();
          } else if (change && original === draft.slide) {
            draft.elements(change.elements);
            commit();
          }
          start = change = undefined;
        },
      },
    })
    .styleCursor(false);
  signal.addEventListener(
    "abort",
    () => {
      observer.disconnect();
      drag.unset();
    },
    { once: true },
  );
  return update;
}
