// The header button and list of other people with a chat open. The connection
// check carries both ways: this tab's open chat out, everyone else's back. A
// failure here never reaches that check, the chat or the agent list.
import { html, nothing, render } from "lit";
import { repeat } from "lit/directives/repeat.js";
import type { PersonHere } from "../src/shared/presence.js";
import { $ } from "./dom.js";
import { visibleFocusable } from "./focus_trap.js";
import { navigate } from "./navigation/index.js";
import { phoneListEntry } from "./phone-nav.js";
import { DRAFT, embedded, embeddedFrameHidden, state } from "./state.js";

const FACES = 3;
const button = $<HTMLButtonElement>("#people-here");
const list = $<HTMLElement>("#people-here-list");
const tab = [...crypto.getRandomValues(new Uint8Array(8))]
  .map((byte) => byte.toString(16).padStart(2, "0"))
  .join("");
let people: PersonHere[] = [];
/** The painted rows' keys, in order. */
let shown: string[] = [];

interface Row {
  key: string;
  person: PersonHere;
  agent: string;
}

/** One row per person and agent; two alike people get their own keys. */
function rowsOf(ordered: PersonHere[]): Row[] {
  const alike = new Map<string, number>();
  return ordered.flatMap((person) =>
    person.agents.map((agent) => {
      const same = JSON.stringify([person.name, !!person.guest, agent]);
      const nth = alike.get(same) ?? 0;
      alike.set(same, nth + 1);
      return { key: `${nth} ${same}`, person, agent };
    }),
  );
}

/** While the list is open its rows stay in place and arrivals go last. */
function inPlace(rows: Row[]): Row[] {
  const at = new Map(shown.map((key, index) => [key, index]));
  const place = (row: Row) => at.get(row.key) ?? shown.length;
  return [...rows].sort((a, b) => place(a) - place(b));
}

/** What this tab reports: its id, then the agent whose chat is on screen. */
export function viewingNow(): string | null {
  if (embedded) return null;
  const agent = state.selectedId;
  const shown =
    agent &&
    agent !== DRAFT &&
    !document.hidden &&
    !embeddedFrameHidden() &&
    !phoneListEntry();
  return shown ? `${tab} ${agent}` : tab;
}

const count = (n: number) => `${n} ${n === 1 ? "person" : "people"}`;
const inThisAgent = (person: PersonHere) =>
  !!state.selectedId && person.agents.includes(state.selectedId);
const label = (person: PersonHere) =>
  person.guest ? `${person.name} (guest)` : person.name;

function face(person: PersonHere) {
  const [first] = new Intl.Segmenter().segment(person.name);
  return html`<span
    class="person-face ${inThisAgent(person) ? "here" : ""}"
    aria-hidden="true"
    >${first?.segment.toUpperCase()}</span
  >`;
}

function open(agent: string): void {
  list?.hidePopover();
  navigate({ kind: "open", agent });
}

function paint(): void {
  if (!button || !list) return;
  if (!people.length && button.hidden) return;
  button.hidden = !people.length;
  const isOpen = list.matches(":popover-open");
  if (!people.length) {
    if (isOpen) list.hidePopover();
    shown = [];
    render(nothing, button);
    render(nothing, list);
    return;
  }
  const ordered = [
    ...people.filter(inThisAgent),
    ...people.filter((person) => !inThisAgent(person)),
  ];
  const here = people.filter(inThisAgent).length;
  const text = `Show who's here: ${count(people.length)}, ${here || "none"} in this agent`;
  button.title = text;
  button.setAttribute("aria-label", text);
  render(
    html`<span class="people-faces" aria-hidden="true"
        >${ordered.slice(0, FACES).map(face)}${ordered.length > FACES
          ? html`<span class="people-more">+${ordered.length - FACES}</span>`
          : nothing}</span
      ><span class="people-one" aria-hidden="true"
        >${ordered.length === 1
          ? face(ordered[0])
          : html`<span class="person-face ${here ? "here" : ""}"
              >${ordered.length}</span
            >`}</span
      >`,
    button,
  );
  const rows = isOpen ? inPlace(rowsOf(ordered)) : rowsOf(ordered);
  shown = rows.map((row) => row.key);
  const focused = visibleFocusable(list).indexOf(
    document.activeElement as HTMLElement,
  );
  render(
    html`<div class="menu-label" role="presentation">Who's here</div>
      ${repeat(
        rows,
        (row) => row.key,
        ({ person, agent }) =>
          html`<button
            class="menu-item"
            type="button"
            role="menuitem"
            @click=${() => open(agent)}
          >
            ${face(person)}<span class="person-where"
              ><span>${label(person)}</span
              ><span class="person-agent"
                >${agent === state.selectedId
                  ? "In this agent"
                  : state.nodes[agent]?.title || "Another agent"}</span
              ></span
            >
          </button>`,
      )}`,
    list,
  );
  if (focused >= 0 && !list.contains(document.activeElement)) {
    const items = visibleFocusable(list);
    items[Math.min(focused, items.length - 1)]?.focus();
  }
}

/** Repaints for the open agent; `next` is the latest list from the server. */
export function showPeopleHere(next: PersonHere[] = people): void {
  people = next;
  try {
    paint();
  } catch (error) {
    reportError(error);
  }
}

list?.addEventListener("beforetoggle", (event) => {
  if ((event as ToggleEvent).newState !== "open" || !button) return;
  showPeopleHere();
  const { bottom, right } = button.getBoundingClientRect();
  list.style.top = `${bottom}px`;
  list.style.right = `${Math.max(8, innerWidth - right)}px`;
});
list?.addEventListener("toggle", (event) => {
  const isOpen = (event as ToggleEvent).newState === "open";
  button?.setAttribute("aria-expanded", String(isOpen));
  if (isOpen) visibleFocusable(list)[0]?.focus();
});
list?.addEventListener("keydown", (event) => {
  const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
  if (!step) return;
  event.preventDefault();
  const items = visibleFocusable(list);
  const index = items.indexOf(document.activeElement as HTMLElement);
  items[(index + step + items.length) % items.length]?.focus();
});
