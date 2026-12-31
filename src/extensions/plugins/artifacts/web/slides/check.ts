// Browser half of the slide check (src/extensions/plugins/artifacts/artifacts/slide_check.ts): draw a sheet
// of slides with the viewer's renderer and measure the text that is visible.
import {
  HEIGHT,
  WIDTH,
  type Slide,
  type SlideCheckPage,
  type SlideProblem,
} from "../../protocol";
import { typeset } from "./text.js";
import { drawSlide, placed } from "./canvas.js";

type Rect = { left: number; top: number; right: number; bottom: number };
type Point = readonly [x: number, y: number];

/** Less than this is rounding, or a hairline nobody sees. */
const TOLERANCE = 2;
const PICTURE_SCALE = 0.6;

const pen = document.createElement("canvas").getContext("2d")!;

/** The ink of every word, relative to its unrotated element. */
function inkOf(box: HTMLElement): Rect[] {
  const origin = box.getBoundingClientRect();
  const range = document.createRange();
  const walker = document.createTreeWalker(box, NodeFilter.SHOW_TEXT);
  const ink: Rect[] = [];
  while (walker.nextNode()) {
    const node = walker.currentNode as Text;
    const parent = node.parentElement!;
    if (parent.closest(".katex-mathml")) continue;
    const style = getComputedStyle(parent);
    pen.font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
    for (const { 0: word, index } of node.data.matchAll(/\S+/g)) {
      range.setStart(node, index);
      range.setEnd(node, index + word.length);
      const text = pen.measureText(word);
      for (const line of range.getClientRects()) {
        const baseline = line.top - origin.top + text.fontBoundingBoxAscent;
        if (line.width)
          ink.push({
            left: line.left - origin.left,
            right: line.right - origin.left,
            top: baseline - text.actualBoundingBoxAscent,
            bottom: baseline + text.actualBoundingBoxDescent,
          });
      }
    }
  }
  return ink;
}

/** What the element's box leaves visible, as corners on the slide. */
function onSlide(slide: Slide, index: number, rects: Rect[]): Point[][] {
  const { x, y, w, h } = placed(slide, index);
  const angle = (slide.elements[index].r * Math.PI) / 180;
  const corner = (px: number, py: number): Point => [
    x + w / 2 + (px - w / 2) * Math.cos(angle) - (py - h / 2) * Math.sin(angle),
    y + h / 2 + (px - w / 2) * Math.sin(angle) + (py - h / 2) * Math.cos(angle),
  ];
  return rects.flatMap((rect) => {
    const left = Math.max(0, rect.left);
    const top = Math.max(0, rect.top);
    const right = Math.min(w, rect.right);
    const bottom = Math.min(h, rect.bottom);
    if (left >= right || top >= bottom) return [];
    return [
      [
        corner(left, top),
        corner(right, top),
        corner(right, bottom),
        corner(left, bottom),
      ],
    ];
  });
}

/** How far two rectangles reach into each other; 0 when they are apart. */
function overlap(a: Point[], b: Point[]): number {
  let depth = Infinity;
  for (const [from, to] of [
    [a[0], a[1]],
    [a[1], a[2]],
    [b[0], b[1]],
    [b[1], b[2]],
  ]) {
    const length = Math.hypot(to[0] - from[0], to[1] - from[1]);
    const along = (points: Point[]) =>
      points.map(
        ([x, y]) =>
          (x * (to[0] - from[0]) + y * (to[1] - from[1])) / (length || 1),
      );
    const [p, q] = [along(a), along(b)];
    depth = Math.min(
      depth,
      Math.min(Math.max(...p), Math.max(...q)) -
        Math.max(Math.min(...p), Math.min(...q)),
    );
    if (depth <= 0) return 0;
  }
  return depth;
}

function pastEdge(shapes: Point[][]): string | undefined {
  let [distance, edge] = [TOLERANCE, ""];
  for (const [x, y] of shapes.flat())
    for (const [past, name] of [
      [-x, "left"],
      [x - WIDTH, "right"],
      [-y, "top"],
      [y - HEIGHT, "bottom"],
    ] as const)
      if (past > distance) [distance, edge] = [past, name];
  return edge
    ? `${Math.ceil(distance)} px past the ${edge} edge of the ${WIDTH}x${HEIGHT} slide`
    : undefined;
}

function cutOff(box: HTMLElement, ink: Rect[], w: number, h: number) {
  const origin = box.getBoundingClientRect();
  const blocks = Array.from(box.children, (b) => b.getBoundingClientRect());
  const most = (values: number[]) => values.reduce((a, b) => Math.max(a, b), 0);
  const right = most(ink.map((rect) => rect.right));
  const bottom = most(ink.map((rect) => rect.bottom));
  const width = most([right, ...blocks.map((b) => b.right - origin.left)]);
  const height = most([bottom, ...blocks.map((b) => b.bottom - origin.top)]);
  const problems: string[] = [];
  if (right > w + TOLERANCE)
    problems.push(
      `text is cut off: it needs ${Math.ceil(width)} px, its box is ${w} px wide`,
    );
  if (bottom > h + TOLERANCE)
    problems.push(
      `text is cut off: it needs ${Math.ceil(height)} px, its box is ${h} px high`,
    );
  return problems;
}

/** The part of its box that `object-fit` fills with the picture. */
function pictureRect(image: HTMLImageElement, w: number, h: number): Rect {
  const { naturalWidth: nw, naturalHeight: nh } = image;
  const scale = Math.min(w / nw, h / nh);
  const whole = image.style.objectFit === "cover" || !nw || !nh;
  const dx = whole ? 0 : (w - nw * scale) / 2;
  const dy = whole ? 0 : (h - nh * scale) / 2;
  return { left: dx, top: dy, right: w - dx, bottom: h - dy };
}

async function measure(canvas: HTMLElement, slide: Slide) {
  const problems: Omit<SlideProblem, "slide">[] = [];
  const texts: { id: string; shapes: Point[][] }[] = [];
  for (const [index, element] of slide.elements.entries()) {
    const report = (message: string) =>
      problems.push({ elements: [element.id], message });
    const box = canvas.children[index] as HTMLElement;
    const { w, h } = placed(slide, index);
    if (element.type === "text") {
      const { transform } = box.style;
      box.style.transform = "none";
      const ink = inkOf(box);
      cutOff(box, ink, w, h).forEach(report);
      box.style.transform = transform;
      const shapes = onSlide(slide, index, ink);
      texts.push({ id: element.id, shapes });
      const past = pastEdge(shapes);
      if (past) report(`text runs ${past}`);
    } else if (element.type === "image") {
      const image = box.querySelector("img")!;
      const loaded = await image.decode().then(
        () => true,
        () => false,
      );
      if (!loaded) {
        report(`the image ${element.src} did not load`);
        continue;
      }
      const past = pastEdge(onSlide(slide, index, [pictureRect(image, w, h)]));
      if (past) report(`the image runs ${past}`);
    }
  }
  for (const [index, { id, shapes }] of texts.entries()) {
    let depth = 0;
    const others = texts.slice(index + 1).filter((other) => {
      const most = shapes.reduce(
        (deepest, a) =>
          other.shapes.reduce((m, b) => Math.max(m, overlap(a, b)), deepest),
        0,
      );
      depth = Math.max(depth, most);
      return most > TOLERANCE;
    });
    if (others.length)
      problems.push({
        elements: [id, ...others.map((other) => other.id)],
        message: `texts are drawn over each other, by up to ${Math.ceil(depth)} px`,
      });
  }
  return problems;
}

const page: SlideCheckPage = {
  async drawSheet(slides, colors) {
    document.body.style.background = "var(--page)";
    document.body.innerHTML = `<main class="slide-viewer artifact-doc" style="display:grid;grid-template-columns:auto auto;flex:none;align-self:start;margin:0;box-sizing:border-box;padding:var(--space-3);gap:var(--space-3) var(--space-5);width:1568px"></main>`;
    const sheet = document.querySelector("main")!;
    for (const [name, color] of Object.entries(colors))
      sheet.style.setProperty(`--slide-${name}`, color);
    const problems: SlideProblem[] = [];
    for (const { number, slide } of slides) {
      const cell = document.createElement("div");
      cell.innerHTML = `<div style="color:var(--media-backdrop);font-weight:600;white-space:nowrap;overflow:hidden"></div><div class="slide-stage" style="width:${WIDTH * PICTURE_SCALE}px;max-height:none"><div class="slide-canvas" style="left:0;top:0;transform-origin:0 0"></div></div>`;
      cell.firstElementChild!.textContent = `Slide ${number} · ${slide.id}`;
      sheet.append(cell);
      const canvas = cell.querySelector<HTMLElement>(".slide-canvas")!;
      drawSlide(
        canvas,
        slide,
        (path) =>
          `/images/${path.split("/").map(encodeURIComponent).join("/")}`,
      );
      await typeset(canvas);
      // Layout starts the math fonts loading.
      canvas.getBoundingClientRect();
      await document.fonts.ready;
      for (const problem of await measure(canvas, slide))
        problems.push({ slide: number, ...problem });
      canvas.style.transform = `scale(${PICTURE_SCALE})`;
    }
    return problems;
  },
};
Object.assign(window, page);
