// Draw just the visible slide at authoring resolution. Never attach Markdown URLs or controls.
import {
  HEIGHT,
  WIDTH,
  withinSlideTableBudget,
  type Slide,
} from "../../src/shared/slides.js";
import { SVG_NAMESPACE } from "../icons.js";
import { MATH_PLACEHOLDER_ATTR } from "../../src/shared/markdown/index.js";
import { renderMathIn } from "../math.js";
import { renderMarkdown } from "../markdown-fragment.js";
import { lexDoc } from "../document-lexer.js";

const heading = [80, 56, 1120, 110];
const slots = {
  title: [
    [80, 240, 1120, 144],
    [80, 400, 1120, 180],
  ],
  section: [
    [80, 300, 1120, 140],
    [80, 460, 1120, 180],
  ],
  "title-body": [heading, [80, 184, 1120, 480]],
  "two-column": [heading, [80, 184, 536, 480], [664, 184, 536, 480]],
  "image-right": [heading, [80, 184, 430, 480], [550, 184, 650, 480]],
  blank: [[0, 0, WIDTH, HEIGHT]],
};
export function paint(value: string) {
  const colors: Record<string, string> = {
    text: "var(--slide-text)",
    muted: "var(--slide-muted)",
    surface: "var(--slide-surface)",
    background: "var(--slide-background)",
    accent: "var(--slide-accent)",
  };
  return colors[value] ?? value;
}
function shape(
  element: Extract<Slide["elements"][number], { type: "shape" }>,
  w: number,
  h: number,
) {
  const svg = document.createElementNS(SVG_NAMESPACE, "svg");
  svg.setAttribute("viewBox", `0 0 ${w} ${h}`);
  const line = element.shape === "line" || element.shape === "arrow";
  const mark = document.createElementNS(
    SVG_NAMESPACE,
    line ? "path" : element.shape,
  );
  if (line) {
    const tip = Math.min(24, w / 2, h / 2);
    const arrow =
      element.shape === "arrow"
        ? `m ${-tip} ${-tip} l ${tip} ${tip} l ${-tip} ${tip}`
        : "";
    mark.setAttribute("d", `M0 ${h / 2} H${w} ${arrow}`);
  } else if (element.shape === "ellipse") {
    for (const key of ["cx", "cy", "rx", "ry"]) mark.setAttribute(key, "50%");
  } else {
    mark.setAttribute("width", "100%");
    mark.setAttribute("height", "100%");
  }
  mark.setAttribute("fill", line ? "none" : paint(element.fill ?? "accent"));
  const stroke =
    element.stroke ?? (line ? (element.fill ?? "accent") : undefined);
  if (stroke) {
    mark.setAttribute("stroke", paint(stroke));
    mark.setAttribute("stroke-width", "5");
  }
  svg.append(mark);
  return svg;
}
export function staticText(text: string, token?: import("marked").Token) {
  if (!withinSlideTableBudget(text)) return document.createTextNode(text);
  const { model, fragment } = renderMarkdown(text, lexDoc, token);
  for (const node of fragment.querySelectorAll("*")) {
    if (model && node.hasAttribute(MATH_PLACEHOLDER_ATTR)) continue;
    if (
      !node.matches(
        "p,br,hr,strong,b,i,em,u,del,s,sub,sup,h1,h2,h3,h4,h5,h6,blockquote,pre,code,ol,ul,li,table,thead,tbody,tr,td,th",
      )
    )
      node.replaceWith(...node.childNodes);
    else
      for (const attribute of Array.from(node.attributes))
        node.removeAttributeNode(attribute);
  }
  if (model) for (const block of fragment.children) renderMathIn(block);
  return fragment;
}
export function placed(slide: Slide, index: number) {
  const e = slide.elements[index];
  const slot = slots[slide.layout ?? "blank"][index] ?? slots.blank[0];
  return {
    x: e.x ?? slot[0],
    y: e.y ?? slot[1],
    w: e.w ?? slot[2],
    h: e.h ?? slot[3],
  };
}
export function drawSlide(
  canvas: HTMLElement,
  slide: Slide,
  imageUrl: (path: string) => string,
) {
  canvas.replaceChildren();
  slide.elements.forEach((e, index) => {
    const { x, y, w, h } = placed(slide, index);
    const box = document.createElement("div");
    box.className = "slide-element";
    box.dataset.index = String(index);
    Object.assign(box.style, {
      left: `${x}px`,
      top: `${y}px`,
      width: `${w}px`,
      height: `${h}px`,
      transform: `rotate(${e.r}deg)`,
    });
    if (e.type === "text") {
      Object.assign(box.style, {
        fontSize: `${e.style.size}px`,
        textAlign: e.style.align,
        color: paint(e.style.color ?? "text"),
      });
      box.append(staticText(e.text));
    } else if (e.type === "image") {
      const image = document.createElement("img");
      image.alt = e.src;
      image.src = imageUrl(e.src);
      image.style.objectFit = e.fit;
      box.append(image);
    } else box.append(shape(e, w, h));
    canvas.append(box);
  });
}
