// Keep formatting inside the active pane without changing document layout.
import { TextSelection } from "prosemirror-state";
import type { EditorView } from "prosemirror-view";

export function selectionBar(
  root: HTMLElement,
  bar: HTMLElement,
  form: HTMLFormElement,
  menu: HTMLElement,
  getView: () => EditorView,
  signal: AbortSignal,
) {
  const phone = matchMedia(
    "(max-width: 700px), (pointer: coarse) and (max-height: 500px) and (orientation: landscape)",
  );
  const pane = root.closest<HTMLElement>(".pane-body") ?? root;
  let locked = false;
  let dragging = false;
  let dismissed = false;
  let frame = 0;
  let reveal = false;
  let requested = false;
  const controls = () => [
    ...bar.querySelectorAll<HTMLElement>(
      ".doc-format :is(button,select):enabled",
    ),
  ];
  function position() {
    frame = 0;
    const scrollCaret = reveal;
    reveal = false;
    if (signal.aborted || !root.isConnected || locked) return;
    const view = getView();
    const { selection } = view.state;
    const focused = view.hasFocus() || bar.contains(document.activeElement);
    const show =
      focused &&
      !dragging &&
      (!dismissed || !form.hidden) &&
      (requested ||
        !form.hidden ||
        !menu.hidden ||
        (selection instanceof TextSelection && !selection.empty));
    bar.hidden = !phone.matches && !show;
    if (bar.hidden) return;
    const viewport = window.visualViewport;
    const bottom = viewport
      ? viewport.height + viewport.offsetTop
      : innerHeight;
    const actions = pane
      .querySelector(".doc-review-actions:has(.doc-edit-controls)")
      ?.getBoundingClientRect();
    const edge = Math.min(bottom, actions?.top ?? Infinity);
    if (phone.matches) {
      if (pane.closest(".pane-col.fullscreen")) return;
      bar.style.setProperty(
        "--keyboard",
        `${Math.max(0, innerHeight - bottom)}px`,
      );
      if (
        scrollCaret &&
        view.hasFocus() &&
        selection.empty &&
        bar.offsetHeight
      ) {
        const caret = view.coordsAtPos(selection.head);
        const delta =
          caret.bottom + 12 - Math.min(edge, bar.getBoundingClientRect().top);
        if (delta > 0) {
          let scroll: HTMLElement | null = root;
          while (
            scroll &&
            !/(auto|scroll)/.test(getComputedStyle(scroll).overflowY)
          )
            scroll = scroll.parentElement;
          (scroll ?? document.scrollingElement)?.scrollBy(0, delta);
        }
      }
      return;
    }
    const area = root.getBoundingClientRect();
    const bounds = pane.getBoundingClientRect();
    const header = pane
      .querySelector("[data-document-header]")
      ?.getBoundingClientRect();
    const top = Math.max(0, bounds.top, header?.bottom ?? 0) + 4;
    const limit = Math.min(edge, bounds.bottom) - 4;
    const first = view.coordsAtPos(selection.from);
    const last = view.coordsAtPos(selection.to, -1);
    if (last.bottom < top || first.top > limit) {
      bar.hidden = true;
      return;
    }
    const table = view
      .domAtPos(selection.from)
      .node.parentElement?.closest("table")
      ?.getBoundingClientRect();
    const gap = bar.offsetHeight + 8;
    const outsideTable =
      table && (table.top - gap >= top || table.bottom + gap <= limit);
    const above = (outsideTable ? table.top : first.top) - gap;
    const below = (outsideTable ? table.bottom : last.bottom) + 8;
    const y = above >= top ? above : Math.min(below, limit - bar.offsetHeight);
    const x = (first.left + last.right - bar.offsetWidth) / 2;
    bar.style.setProperty(
      "--bar-x",
      `${Math.max(0, Math.min(x - area.left, area.width - bar.offsetWidth))}px`,
    );
    bar.style.setProperty("--bar-y", `${Math.max(top, y) - area.top}px`);
    bar.classList.toggle("below", above < top);
  }
  function queue() {
    if (!frame) frame = requestAnimationFrame(position);
  }
  const adjust = () => {
    reveal = true;
    queue();
  };
  const observer = new ResizeObserver(queue);
  observer.observe(root, { box: "border-box" });
  signal.addEventListener("abort", () => {
    observer.disconnect();
    cancelAnimationFrame(frame);
  });
  window.addEventListener("scroll", queue, { capture: true, signal });
  window.visualViewport?.addEventListener(
    "resize",
    () => {
      if (window.visualViewport!.height < innerHeight) adjust();
      else queue();
    },
    { signal },
  );
  window.visualViewport?.addEventListener("scroll", queue, { signal });
  phone.addEventListener("change", queue, { signal });
  root.addEventListener("focusin", queue, { signal });
  root.addEventListener(
    "focusout",
    (event) => {
      if (!bar.contains(event.relatedTarget as Node | null)) {
        form.hidden = menu.hidden = true;
        requested = false;
      }
      queue();
    },
    { signal },
  );
  root.addEventListener(
    "pointerdown",
    (e) => {
      if (bar.contains(e.target as Node)) return;
      dragging = true;
      dismissed = requested = false;
      form.hidden = menu.hidden = true;
      queue();
    },
    { signal },
  );
  function up(event: PointerEvent) {
    if (!dragging) return;
    dragging = false;
    if (event.type === "pointercancel") reveal = false;
    queue();
  }
  document.addEventListener("pointerup", up, { signal, capture: true });
  document.addEventListener("pointercancel", up, { signal, capture: true });
  function focusItem(item: HTMLElement | undefined) {
    if (!item) return;
    const strip = item.closest<HTMLElement>(".doc-format, [role=menu]")!;
    for (const control of strip.querySelectorAll<HTMLElement>("button, select"))
      control.tabIndex = control === item ? 0 : -1;
    item.focus({ preventScroll: true });
    const area = strip.getBoundingClientRect();
    const rect = item.getBoundingClientRect();
    strip.scrollBy(
      Math.min(0, rect.left - area.left) + Math.max(0, rect.right - area.right),
      Math.min(0, rect.top - area.top) + Math.max(0, rect.bottom - area.bottom),
    );
  }
  root.addEventListener(
    "keydown",
    (event) => {
      if (
        locked ||
        event.isComposing ||
        ![
          "Escape",
          "F10",
          "ArrowLeft",
          "ArrowRight",
          "ArrowUp",
          "ArrowDown",
          "Enter",
        ].includes(event.key)
      )
        return;
      const view = getView();
      const target = event.target as HTMLElement;
      const inBar = bar.contains(target);
      const items = !menu.hidden
        ? [...menu.querySelectorAll("button")]
        : controls();
      const at = items.indexOf(target);
      if (
        event.key === "Escape" &&
        !bar.hidden &&
        (inBar || view.hasFocus()) &&
        (!phone.matches || inBar || !menu.hidden || !form.hidden)
      ) {
        dismissed = true;
        requested = false;
        form.hidden = menu.hidden = true;
        view.focus();
        queue();
      } else if (event.key === "F10" && event.altKey && view.hasFocus()) {
        dismissed = false;
        requested = true;
        position();
        focusItem(items[0]);
      } else if (
        at >= 0 &&
        (menu.hidden
          ? ["ArrowLeft", "ArrowRight"]
          : ["ArrowUp", "ArrowDown"]
        ).includes(event.key)
      ) {
        const next =
          items[
            (at + (/Left|Up/.test(event.key) ? -1 : 1) + items.length) %
              items.length
          ]!;
        focusItem(next);
      } else if (
        !menu.hidden &&
        view.hasFocus() &&
        (event.key === "ArrowDown" || event.key === "Enter")
      ) {
        if (event.key === "Enter") items[0]?.click();
        else focusItem(items[0]);
      } else return;
      event.preventDefault();
      event.stopPropagation();
    },
    { signal, capture: true },
  );
  return (disabled: boolean, changed: boolean) => {
    locked = disabled;
    if (locked) bar.hidden = true;
    if (changed) {
      dismissed = false;
      requested = false;
      adjust();
    } else queue();
  };
}
