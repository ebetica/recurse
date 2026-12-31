// A presentation moves the same focused stage into a modal viewport, even without Fullscreen API support.
import { parseDeck, type SlideColors } from "../../protocol";
import { deckThemes, type ThemeSource } from "./themes.js";
import { drawSlide } from "./canvas.js";
import { slidesOwnKey, stages, type Editing } from "./keys.js";
import { navigation } from "./navigation.js";
import { slideZoom } from "./zoom.js";

export function mountSlides(
  body: HTMLElement,
  source: string,
  imageUrl: (path: string) => string,
  signal: AbortSignal,
  sourceThemes: ThemeSource,
  colors?: SlideColors,
) {
  // A legacy Artifact could publish arbitrary JSON under this filename.
  let deck: ReturnType<typeof parseDeck>;
  try {
    deck = parseDeck(source);
  } catch {
    return false;
  }
  attachSlides(body, deck, imageUrl, signal, sourceThemes, colors);
  return true;
}
export function attachSlides(
  body: HTMLElement,
  deck: ReturnType<typeof parseDeck>,
  imageUrl: (path: string) => string,
  signal: AbortSignal,
  sourceThemes: ThemeSource,
  colors?: SlideColors,
  editing?: Editing,
) {
  const root = document.createElement("div");
  root.className = "slide-viewer";
  root.innerHTML = `<div class="slide-stage" tabindex="0" role="group" aria-label="Slide">
    <div class="slide-canvas"></div>
    <div class="slide-overlay"><span role="status"></span><button type="button" class="btn" title="Exit presentation (Escape)">Exit</button></div>
  </div><dialog class="slide-presentation" aria-label="Presentation"></dialog>`;
  const stage = root.querySelector<HTMLElement>(".slide-stage")!;
  const canvas = root.querySelector<HTMLElement>(".slide-canvas")!;
  const dialog = root.querySelector("dialog")!;
  const exit = stage.querySelector("button")!;
  const counter = stage.querySelector("span")!;
  const nav = navigation((delta) => show(current + delta));
  const { present } = nav;
  const work = document.createElement("div");
  if (editing) {
    work.className = "slide-work";
    root.prepend(work);
    work.append(stage);
  }
  root.append(nav.bar);
  window.addEventListener(
    "keydown",
    (event) => {
      if (
        event.target instanceof Element &&
        root.contains(event.target) &&
        slidesOwnKey(event, editing)
      )
        event.stopPropagation();
    },
    { capture: true, signal },
  );
  const themes = deckThemes(root, signal, sourceThemes);
  themes.apply(deck.theme, colors);
  const zoom = slideZoom(stage, canvas);
  let current = -1;
  function show(index: number) {
    if (index === current || index < 0 || index >= deck.slides.length) return;
    editing?.leave(index);
    update(deck, index);
  }
  function update(next: typeof deck, index: number) {
    if (dialog.open && index !== current) zoom.reset();
    deck = next;
    current = index;
    themes.apply(deck.theme);
    drawSlide(canvas, deck.slides[index], imageUrl);
    counter.textContent = nav.update(index, deck.slides.length);
  }
  const observer = new ResizeObserver(([entry]) =>
    zoom.reset(entry.contentRect),
  );
  observer.observe(stage, { box: "content-box" });
  let timer: number | undefined;
  function moving() {
    stage.classList.remove("idle");
    clearTimeout(timer);
    if (dialog.open)
      timer = window.setTimeout(() => stage.classList.add("idle"), 2200);
  }
  function close() {
    if (!dialog.open) return;
    if (document.fullscreenElement === stage)
      void document.exitFullscreen().catch(() => {});
    zoom.reset();
    dialog.close();
    if (editing) work.append(stage);
    else root.insertBefore(stage, nav.bar);
    stage.classList.remove("presenting");
    moving();
    if (!signal.aborted) present.focus();
  }
  present.onclick = () => {
    editing?.leave(current);
    dialog.append(stage);
    stage.classList.add("presenting");
    dialog.showModal();
    stage.focus();
    moving();
    if (document.fullscreenEnabled)
      void stage.requestFullscreen().catch(() => {});
  };
  stage.onfullscreenchange = () => {
    if (document.fullscreenElement !== stage) close();
  };
  dialog.oncancel = (event) => {
    event.preventDefault();
    close();
  };
  exit.onclick = close;
  stages.set(stage, (command) => {
    if (command === "exit") close();
    else
      show(
        {
          first: 0,
          last: deck.slides.length - 1,
          previous: current - 1,
          next: current + 1,
        }[command],
      );
  });
  stage.onpointermove = (event) => {
    moving();
    zoom.move(event);
  };
  stage.addEventListener("focusin", moving, { signal });
  let start: PointerEvent | null = null;
  let pinching = false;
  window.addEventListener(
    "pointerdown",
    (event) => {
      pinching = event.pointerType === "touch" && !event.isPrimary;
      if (pinching) start = null;
    },
    { capture: true, signal },
  );
  stage.onpointerdown = (event) => {
    if (event.target !== stage || event.button !== 0) return;
    if (dialog.open && event.pointerType === "touch")
      zoom.touches.set(event.pointerId, event);
    if (!event.isPrimary) return;
    moving();
    stage.focus();
    if (!zoom.zoomed()) start = event;
    stage.setPointerCapture(event.pointerId);
  };
  stage.onpointerup = (event) => {
    zoom.touches.delete(event.pointerId);
    if (!start || start.pointerId !== event.pointerId) return;
    const dx = event.clientX - start.clientX,
      dy = event.clientY - start.clientY;
    start = null;
    if (
      event.pointerType === "touch" &&
      Math.abs(dx) > 40 &&
      Math.abs(dx) > Math.abs(dy)
    )
      show(current + (dx < 0 ? 1 : -1));
    else if (dialog.open && Math.hypot(dx, dy) < 12) show(current + 1);
  };
  stage.onpointercancel = (event) => {
    zoom.touches.delete(event.pointerId);
    start = null;
  };
  signal.addEventListener(
    "abort",
    () => {
      close();
      observer.disconnect();
      stages.delete(stage);
    },
    { once: true },
  );
  update(deck, 0);
  body.append(root);
  return {
    root,
    stage,
    canvas,
    update,
    present,
    show,
    themes,
    pinching: () => pinching,
  };
}
