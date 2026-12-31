// One draggable shortcut per phone conversation, following its selected side chat.
import { SIDE_ICON } from "recurse/ui";
import type { PluginWeb } from "recurse/plugin";

let page: PluginWeb;
let pane: ReturnType<PluginWeb["pane"]>;
const phoneNavigation = () => page.history().phone;
export function startBubble(host: PluginWeb, side: typeof pane) {
  page = host;
  pane = side;
  page.signal.addEventListener(
    "abort",
    () => {
      resetDrag();
      bounds.disconnect();
      area.remove();
      bubble = undefined;
    },
    { once: true },
  );
}

interface Bubble {
  side: string;
  seen: number;
  left: boolean;
  height: number;
}

function savedBubble(agent: string): Bubble | undefined {
  if (!phoneNavigation()) return;
  const saved = page.drafts(agent).read() as Bubble | null;
  if (
    saved &&
    typeof saved.side === "string" &&
    typeof saved.left === "boolean" &&
    Number.isFinite(saved.seen) &&
    Number.isFinite(saved.height) &&
    saved.height >= 0 &&
    saved.height <= 1
  )
    return saved;
  return undefined;
}

export function bubbleSide(agent: string) {
  return savedBubble(agent)?.side;
}

function saveBubble(value: Bubble | null) {
  page.drafts(parent).save(value);
}

const main = document.querySelector<HTMLElement>("#main")!;
const area = document.createElement("div");
area.className = "side-bubble-area";
const button = document.createElement("button");
button.className = "side-bubble";
button.innerHTML = SIDE_ICON;
button.setAttribute("aria-controls", "panes");
const remove = document.createElement("button");
remove.className = "btn side-bubble-remove";
remove.textContent = "Remove bubble";
const target = document.createElement("span");
target.className = "side-bubble-target";
target.textContent = "Remove bubble";
target.setAttribute("aria-hidden", "true");
area.append(button, remove, target);
let parent = "";
let expanded = false;
let bubble: Bubble | undefined;

function position() {
  if (!bubble) return;
  area.classList.toggle("left", bubble.left);
  button.style.setProperty("--height", String(bubble.height));
}

const composer = document.querySelector<HTMLElement>("#composer-wrap")!;
const bounds = new ResizeObserver(() => {
  // Below the top gap, the bubble row needs 64px and the card needs 280px.
  area.classList.toggle("short", expanded && area.clientHeight < 64 + 280);
  area.style.setProperty(
    "--composer-top",
    `${composer.getBoundingClientRect().top}px`,
  );
});

export function syncSideBubble(
  agent: string,
  id: string | null,
  side?: ReturnType<PluginWeb["sideChats"]>[number],
  card?: HTMLElement,
) {
  if (page.signal.aborted) return;
  if (agent !== parent || !bubble || !phoneNavigation())
    bubble = savedBubble(agent);
  parent = agent;
  expanded = !!card;
  const reply = side?.replied_at ?? 0;
  if (phoneNavigation() && expanded && id && bubble?.side !== id) {
    bubble = { side: id, seen: reply, left: false, height: 0.25 };
    saveBubble(bubble);
  }
  if (!bubble || bubble.side !== id) {
    resetDrag();
    bounds.disconnect();
    area.remove();
    return;
  }
  const host = card ?? main;
  if (area.parentElement !== host) {
    resetDrag();
    host.prepend(area);
    bounds.disconnect();
    bounds.observe(composer, { box: "border-box" });
    bounds.observe(expanded ? area : main, { box: "border-box" });
  }
  if (expanded && !document.hidden && reply > bubble.seen) {
    bubble.seen = reply;
    saveBubble(bubble);
  }
  const unread = reply > bubble.seen;
  const running = side?.status === "running";
  const label = `${expanded ? "Collapse" : "Expand"} side chat${running ? ", running" : ""}${unread ? ", unread reply" : ""}`;
  button.title = label;
  button.setAttribute("aria-label", label);
  button.setAttribute("aria-expanded", String(expanded));
  button.classList.toggle("running", running);
  button.classList.toggle("unread", unread);
  remove.hidden = !expanded;
  position();
}

function dismiss() {
  bubble = undefined;
  saveBubble(null);
  if (expanded) pane.close();
  area.remove();
  bounds.disconnect();
  document.getElementById("pane-fab")?.focus({ preventScroll: true });
}
remove.onclick = dismiss;
let moved = false;
button.onclick = (event) => {
  if (event.detail && moved) return;
  if (expanded) {
    pane.close();
    button.focus({ preventScroll: true });
  } else pane.open();
};

function resetDrag() {
  button.onpointermove = button.onpointerup = null;
  button.style.left = button.style.top = "";
  area.classList.remove("dragging");
  target.classList.remove("over");
}
button.onlostpointercapture = resetDrag;

function overTarget(event: PointerEvent) {
  const drop = target.getBoundingClientRect();
  return (
    event.clientX >= drop.left &&
    event.clientX <= drop.right &&
    event.clientY >= drop.top &&
    event.clientY <= drop.bottom
  );
}

button.onpointerdown = (start) => {
  if (!start.isPrimary || start.button !== 0 || !bubble) return;
  moved = false;
  const current = bubble;
  const rect = button.getBoundingClientRect();
  button.setPointerCapture(start.pointerId);
  button.onpointermove = (event) => {
    if (event.pointerId !== start.pointerId || current !== bubble) return;
    const dx = event.clientX - start.clientX;
    const dy = event.clientY - start.clientY;
    if (!moved && Math.hypot(dx, dy) < 8) return;
    moved = true;
    area.classList.add("dragging");
    const box = area.getBoundingClientRect();
    const x = Math.max(
      0,
      Math.min(box.width - rect.width, rect.left + dx - box.left),
    );
    const y = Math.max(
      0,
      Math.min(box.height - rect.height, rect.top + dy - box.top),
    );
    button.style.left = `${x}px`;
    button.style.top = `${y}px`;
    target.classList.toggle("over", overTarget(event));
  };
  button.onpointerup = (event) => {
    if (event.pointerId !== start.pointerId || !moved || current !== bubble)
      return;
    const drop = overTarget(event);
    current.left =
      button.offsetLeft < (area.clientWidth - button.offsetWidth) / 2;
    current.height =
      button.offsetTop / Math.max(1, area.clientHeight - button.offsetHeight);
    resetDrag();
    if (drop) return dismiss();
    saveBubble(current);
    position();
    if (expanded) {
      pane.close();
      button.focus({ preventScroll: true });
    }
  };
};
