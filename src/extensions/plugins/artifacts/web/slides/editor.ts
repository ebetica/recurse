// Only the user's current deck loads the interaction and rich-text editors.
import { serializeDeck as serialize, type SlideColors } from "../../protocol";
import type { mountEditor as mount } from "recurse/document-view";
import type { ThemeSource } from "./themes.js";
import { staticText } from "./text.js";
import { Draft } from "./deck.js";
import { choose } from "./choices.js";
import { selection } from "./geometry.js";
import { gestures } from "./gestures.js";
import { tools, type SlideHost } from "./tools.js";
import { attachSlides } from "./viewer.js";

export function editSlides(
  mountEditor: typeof mount,
  body: HTMLElement,
  source: string,
  imageUrl: (path: string) => string,
  signal: AbortSignal,
  change: (source: string) => void,
  save: () => void,
  host: SlideHost,
  sourceThemes: ThemeSource,
  colors?: SlideColors,
) {
  const problem = document.createElement("div");
  problem.setAttribute("role", "alert");
  body.prepend(problem);
  const draft = new Draft(
    source,
    (message) => {
      problem.textContent = message;
    },
    change,
    host.fits,
  );
  let text: AbortController | undefined;
  const viewer = attachSlides(
    body,
    draft.deck,
    imageUrl,
    signal,
    sourceThemes,
    colors,
    {
      key,
      leave(index) {
        stopText();
        draft.ids = [];
        refresh();
        draft.index = index;
        ui.update(false);
      },
    },
  );
  const { root, stage, canvas } = viewer;
  root.classList.add("slide-editor");
  stage.setAttribute(
    "aria-description",
    "Tab through elements. Arrows snap nearby; Shift and arrows move by 10. Alt and arrows resize. Hold Alt while dragging to bypass snapping. Enter edits text.",
  );
  const ui = tools(viewer, draft, command, host, imageUrl, signal);
  const refresh = gestures(viewer, draft, ui.position, commit, select, signal);
  function display() {
    ui.update(!!text);
    refresh();
  }
  function redraw() {
    viewer.update(draft.deck, draft.index);
    display();
  }
  function commit() {
    redraw();
    stage.focus({ preventScroll: true });
  }
  function stopText() {
    if (!text) return;
    text.abort();
    text = undefined;
    delete root.dataset.localKeys;
    ui.inlineTools.replaceChildren();
    viewer.update(draft.deck, draft.index);
  }
  function edit() {
    const item = draft.selected[0];
    if (text || draft.ids.length !== 1 || item?.type !== "text") return;
    const index = draft.slide.elements.indexOf(item);
    const box = canvas.children[index] as HTMLElement;
    text = new AbortController();
    root.dataset.localKeys = "";
    let group = false;
    const editor = mountEditor(
      box,
      {
        signal: text.signal,
        previewBlock: staticText,
        inlineTools: ui.inlineTools,
      },
      item.text,
      (value) => {
        const elements = draft.slide.elements.slice();
        elements[index] = { ...item, text: value };
        if (!draft.elements(elements, draft.ids, group)) return false;
        group = true;
        ui.update(true);
        return true;
      },
      save,
    );
    display();
    return editor;
  }
  function command(action: string) {
    if (action === "save") return save();
    if (action.startsWith("format:")) {
      edit()?.formatText(action.slice(7));
      return;
    }
    stopText();
    if (action === "theme" || action === "image" || action === "replace") {
      display();
      return choose(root, draft, action, imageUrl, command, viewer.themes);
    }
    const before = draft.deck;
    const [field, ...parts] = action.split(":");
    const value = parts.join(":");
    if (field === "image") draft.insertImage(value);
    else if (field === "replace" || field === "fit") {
      draft.elements(
        draft.slide.elements.map((item) =>
          item.type === "image" && draft.ids.includes(item.id)
            ? field === "replace"
              ? { ...item, src: value }
              : { ...item, fit: value === "cover" ? "cover" : "contain" }
            : item,
        ),
      );
    } else if (field === "theme")
      draft.update(draft.deck.slides, draft.index, draft.ids, false, value);
    else if (value) {
      draft.elements(
        draft.slide.elements.map((item) =>
          item.type === "text" && draft.ids.includes(item.id)
            ? {
                ...item,
                style: {
                  ...item.style,
                  [field]: field === "size" ? Number(value) : value,
                },
              }
            : item,
        ),
      );
    } else
      switch (action) {
        case "done":
          break;
        case "undo":
        case "redo":
          draft.restore(action === "redo");
          break;
        case "text":
        case "rect":
        case "ellipse":
        case "line":
        case "arrow":
          draft.insert(action);
          break;
        case "duplicate":
        case "delete":
        case "forward":
        case "backward":
          draft.arrange(action);
          break;
        default:
          draft.slideAction(
            action === "copy"
              ? "duplicate"
              : action === "remove"
                ? "delete"
                : action,
          );
      }
    if (before !== draft.deck) commit();
    else {
      display();
      stage.focus({ preventScroll: true });
    }
    if (action === "text" && before !== draft.deck) edit();
  }
  const formatting: Record<string, string> = {
    b: "strong",
    i: "em",
    u: "underline",
    k: "link",
  };
  function key(event: KeyboardEvent) {
    if (
      event.isComposing ||
      event.defaultPrevented ||
      (event.altKey && !event.key.startsWith("Arrow"))
    )
      return false;
    const target = event.target as Element;
    const mod = event.metaKey || event.ctrlKey;
    const name = event.key.toLowerCase();
    if (text) {
      if (name === "escape" && !target.matches("input,textarea")) {
        event.preventDefault();
        command("done");
      }
      return true;
    }
    if (root.classList.contains("dragging")) {
      event.stopPropagation();
      return true;
    }
    if (target === stage && name === "tab" && draft.slide.elements.length) {
      const items = draft.slide.elements;
      const current = items.findIndex((item) => draft.ids.includes(item.id));
      const next =
        current < 0
          ? event.shiftKey
            ? items.length - 1
            : 0
          : current + (event.shiftKey ? -1 : 1);
      draft.ids = items[next] ? [items[next].id] : [];
      display();
      if (!draft.ids.length) return false;
    } else if (mod && name === "s") save();
    else if (mod && name === "z") command(event.shiftKey ? "redo" : "undo");
    else if (!draft.ids.length || target !== stage) return false;
    else if (mod && name === "d") command("duplicate");
    else if (
      mod &&
      Object.hasOwn(formatting, name) &&
      draft.selected.length === 1 &&
      draft.selected[0].type === "text"
    )
      command("format:" + formatting[name]);
    else if (mod) return false;
    else if (name === "enter") edit();
    else if (name === "escape") {
      draft.ids = [];
      display();
    } else if (name === "delete" || name === "backspace") command("delete");
    else if (name.startsWith("arrow")) {
      const step = event.shiftKey ? 10 : 1;
      const dx =
        name === "arrowleft" ? -step : name === "arrowright" ? step : 0;
      const dy = name === "arrowup" ? -step : name === "arrowdown" ? step : 0;
      draft.elements(
        selection(draft.slide, draft.ids).transform(dx, dy, {
          edge: event.altKey ? (dx ? "e" : "s") : "",
          threshold: event.altKey || event.shiftKey ? 0 : 4,
          nudge: true,
        }).elements,
      );
      commit();
    } else return false;
    event.preventDefault();
    return true;
  }
  // Unhandled clicks transfer keyboard focus to the dock.
  root.addEventListener(
    "click",
    (event) => {
      if ((event.target as Element).closest(".slide-stage, .slide-handle"))
        event.stopPropagation();
    },
    { signal },
  );
  function select(event: MouseEvent) {
    if (event.button !== 0 || stage.classList.contains("presenting")) return;
    const target = event.target as Element;
    if (target.closest(".doc-editing")) return;
    const box = target.closest<HTMLElement>(".slide-element");
    stopText();
    if (!box) draft.ids = [];
    else {
      const id = draft.slide.elements[Number(box.dataset.index)].id;
      if (!draft.ids.includes(id))
        draft.ids = event.shiftKey ? [...draft.ids, id] : [id];
    }
    stage.focus({ preventScroll: true });
    display();
  }
  let touch = false;
  stage.addEventListener(
    "pointerdown",
    (event) => {
      if (!event.isPrimary) return;
      touch = event.pointerType === "touch";
      if (!touch) select(event);
    },
    { signal },
  );
  // Chromium can omit the click on a tap just after a fast drag.
  stage.addEventListener(
    "pointerup",
    (event) => {
      if (
        event.pointerType === "touch" &&
        event.isPrimary &&
        !viewer.pinching() &&
        !root.classList.contains("dragging") &&
        (event.target as Element).closest(".slide-element.selected") &&
        stage.dataset.tapped === draft.ids[0] &&
        edit()
      )
        stage.addEventListener(
          "touchend",
          (end) => {
            if (end.cancelable) end.preventDefault();
          },
          { once: true, passive: false, signal },
        );
    },
    { signal },
  );
  stage.addEventListener(
    "click",
    (event) => {
      if (viewer.pinching()) return;
      if (touch) select(event);
      stage.dataset.tapped = draft.ids[0] ?? "";
    },
    { signal },
  );
  stage.addEventListener(
    "dblclick",
    (event) => {
      if ((event.target as Element).closest(".slide-element")) edit();
    },
    { signal },
  );
  root.addEventListener(
    "focusout",
    (event) => {
      if (!root.contains(event.relatedTarget as Node)) save();
    },
    { signal },
  );
  window.addEventListener("blur", save, { signal });
  signal.addEventListener("abort", () => text?.abort(), { once: true });
  display();
  return (next: string, palette?: SlideColors) => {
    const incoming = new Draft(next, draft.problem, change, host.fits);
    const deck = incoming.deck;
    if (palette) viewer.themes.apply(deck.theme, palette);
    if (serialize(deck) === serialize(draft.deck)) {
      for (const image of root.querySelectorAll("img"))
        image.src = imageUrl(image.alt);
      return;
    }
    root.querySelector<HTMLDialogElement>(".slide-choices")?.close();
    stopText();
    const index = deck.slides.findIndex((s) => s.id === draft.slide.id);
    Object.assign(draft, incoming, {
      index: Math.max(0, index),
    });
    redraw();
  };
}
