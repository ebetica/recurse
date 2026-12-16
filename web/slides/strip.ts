// Do not render offscreen canvases at full resolution.
import { html, render } from "lit";
import { repeat } from "lit/directives/repeat.js";
import { unsafeHTML } from "lit/directives/unsafe-html.js";
import { NEW_ICON, MORE_ICON } from "../icons.js";
import { drawSlide } from "./canvas.js";
import type { Draft } from "./deck.js";
import { menu } from "./controls.js";

export function filmstrip(
  root: HTMLElement,
  draft: Draft,
  show: (index: number) => void,
  run: (name: string) => void,
  imageUrl: (name: string) => string,
  signal: AbortSignal,
) {
  const strip = document.createElement("div");
  strip.className = "slide-strip";
  root.append(strip);
  const drawn = new WeakMap<Element, Draft["slide"]>();
  const visible = new Set<HTMLElement>();
  function refresh(canvas: HTMLElement) {
    const slide = draft.deck.slides[Number(canvas.dataset.slide)];
    if (!slide || drawn.get(canvas) === slide) return;
    drawn.set(canvas, slide);
    drawSlide(canvas, slide, imageUrl);
  }
  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        const el = entry.target as HTMLElement;
        if (entry.isIntersecting) {
          visible.add(el);
          refresh(el);
        } else visible.delete(el);
      }
    },
    { root: strip, rootMargin: "180px" },
  );
  signal.addEventListener("abort", () => observer.disconnect(), { once: true });
  let current = "";
  return () => {
    const { slides, theme } = draft.deck;
    const full = slides.length >= 200;
    render(
      html`${repeat(
          slides,
          (s) => s.id,
          (_, i) =>
            html`<div
              class=${`slide-thumb ${draft.index === i ? "slide-current" : ""}`}
            >
              <button
                type="button"
                class="slide-preview"
                aria-label=${`Slide ${i + 1}`}
                aria-current=${String(i === draft.index)}
                @click=${() => show(i)}
              >
                <span
                  aria-hidden="true"
                  inert
                  class="slide-canvas"
                  data-palette=${theme}
                  data-slide=${i}
                ></span>
              </button>
              <span class="slide-number">${i + 1}</span>
              ${i === draft.index
                ? menu("Slide actions", unsafeHTML(MORE_ICON), run, [
                    ["copy", "Duplicate slide", full],
                    ["earlier", "Move earlier", !i],
                    ["later", "Move later", i === slides.length - 1],
                    ["remove", "Delete slide", slides.length === 1],
                  ])
                : null}
            </div>`,
        )}
        <button
          type="button"
          class="slide-new"
          ?disabled=${full}
          @click=${() => run("blank")}
        >
          ${unsafeHTML(NEW_ICON)} New slide
        </button>`,
      strip,
    );
    for (const canvas of visible)
      if (strip.contains(canvas)) refresh(canvas);
      else {
        observer.unobserve(canvas);
        visible.delete(canvas);
      }
    for (const canvas of strip.querySelectorAll<HTMLElement>(".slide-canvas"))
      if (!drawn.has(canvas)) observer.observe(canvas);
    const key = draft.slide.id + ":" + draft.index;
    if (current !== key) {
      current = key;
      const tile = strip.querySelector<HTMLElement>(".slide-current")!;
      strip.scrollLeft =
        tile.offsetLeft + (tile.offsetWidth - strip.clientWidth) / 2;
    }
  };
}
