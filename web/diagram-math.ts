// Only measured KaTeX labels enter foreignObject, after SVG sanitization.
import type { MathResolver } from "pele/lazy";
import { SVG_NAMESPACE } from "./icons.js";
import { loadKatex, renderMath } from "./math.js";

export async function renderWithMath(
  draw: (math?: MathResolver) => Promise<DocumentFragment>,
): Promise<DocumentFragment> {
  const katex = await loadKatex().catch(() => null);
  if (!katex) return draw();
  const stage = document.createElement("div");
  stage.style.cssText = "position:fixed;top:0;left:0;visibility:hidden";
  document.body.append(stage);
  const indices = new Map<string, number>();
  const labels: { element: HTMLElement; length: number }[] = [];
  const limit = 4_000_000;
  let remaining = limit;
  const measure: MathResolver = (tex, size) => {
    const key = `${size}:${tex}`;
    let index = indices.get(key);
    if (index === undefined) {
      const html = renderMath(katex, tex, true, `$$${tex}$$`, "mathml");
      remaining -= html.length;
      if (remaining < 0) throw Error("Diagram math exceeds the preview limit.");
      const element = document.createElement("span");
      element.style.cssText = `display:flex;width:max-content;white-space:nowrap;line-height:normal;font-size:${size}px`;
      element.innerHTML = html;
      if (!element.querySelector("math")) return null;
      stage.append(element);
      index = labels.push({ element, length: html.length }) - 1;
      indices.set(key, index);
    }
    const { width, height } = labels[index]!.element.getBoundingClientRect();
    const slot = document.createElementNS(SVG_NAMESPACE, "g");
    slot.dataset.formula = String(index);
    return {
      svg: slot.outerHTML,
      width: Math.ceil(width),
      height: Math.ceil(height),
    };
  };
  try {
    const diagram = await draw(measure);
    remaining = limit;
    for (const slot of diagram.querySelectorAll(
      "svg.pele-math > g[data-formula]",
    )) {
      const label = labels[Number(slot.getAttribute("data-formula"))]!;
      remaining -= label.length;
      if (remaining < 0) throw Error("Diagram math exceeds the preview limit.");
      const box = document.createElementNS(SVG_NAMESPACE, "foreignObject");
      box.setAttribute("width", "100%");
      box.setAttribute("height", "100%");
      box.append(label.element.cloneNode(true));
      slot.replaceWith(box);
    }
    return diagram;
  } finally {
    stage.remove();
  }
}
