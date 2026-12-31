// Side frames warm after focused reads; hash switches retain drafts.
// Closing parks them inert or drops them without moveBefore.
// Visible frames suspend theme CSS; customCss=off follows frame URLs.
// Deletes restore on failure. Editors keep native keys; panes use their owner.
import { html, nothing, render } from "lit";
import { repeat } from "lit/directives/repeat.js";
import { unsafeHTML } from "lit/directives/unsafe-html.js";
import { agentLinkUrl, parseConversationId } from "recurse/api";
import {
  BACK_ICON,
  CHEVRON_DOWN_ICON,
  DELETE_ICON,
  NEW_ICON,
  PEN_ICON,
  PROMOTE_ICON,
  SIDE_ICON,
  paneItem,
  scrollPane,
} from "recurse/ui";
import type { Pane, PluginWeb } from "recurse/plugin";
import { bubbleSide, syncSideBubble, startBubble } from "./web-bubble.js";

type PaneContext = Parameters<NonNullable<Pane["render"]>>[1];
type PaneNavigation = Parameters<NonNullable<Pane["navigate"]>>[1];
let page: PluginWeb;
let pane: ReturnType<PluginWeb["pane"]>;
const selected = () => page.agent()?.id ?? "";
const backendFor = (agent: string) =>
  page.remote(parseConversationId(agent).label);
const syncPanes = () => pane.refresh();
// Parent id -> the side conversation its pane shows.
const chosen = new Map<string, string>();
// Created side id -> parent, until the tree lists it.
const pending = new Map<string, string>();
// Deleted here: a tree read already in flight may still list them.
const deleted = new Set<string>();
// Renamed here: shown until the tree lists the new title.
const titles = new Map<string, string>();
// Promotion requested here: shown until the tree reports it.
const promoting = new Set<string>();
// The side conversation whose name is being edited.
let renaming: string | null = null;
let busy = false;
let notice = "";
// The page's one embedded app, in the pane body or parked while closed.
let frame: HTMLIFrameElement | null = null;
let browsing = false;
let filter = "";
let shownContext: PaneContext | null = null;
const coarsePointer = matchMedia("(pointer: coarse)");
// Without moveBefore, moving reloads frames: never park/warm; boot on open.
const canPark = "moveBefore" in Element.prototype;

const frameUrl = (id: string) =>
  `/?embed=1${new URLSearchParams(location.search).get("customCss") === "off" ? "&customCss=off" : ""}#agent=${encodeURIComponent(id)}`;

function parking(): HTMLElement {
  let lot = document.getElementById("side-frame-parking");
  if (!lot) {
    lot = document.createElement("div");
    lot.id = "side-frame-parking";
    lot.hidden = true;
    lot.inert = true;
    document.body.append(lot);
  }
  return lot;
}

/** Show side conversation {id} in the page's frame, moved into {target}. */
function placeFrame(target: HTMLElement, id: string, title?: string): void {
  const move = (
    target as { moveBefore?: (node: Node, child: Node | null) => void }
  ).moveBefore;
  if (frame && frame.parentElement !== target && !move) {
    frame.remove();
    frame = null;
  }
  if (!frame) {
    frame = document.createElement("iframe");
    frame.className = "side-frame";
    frame.dataset.themeProtected = "embedded-side";
    frame.src = frameUrl(id);
  } else if (frame.dataset.side !== id)
    // Invariant: Only the hash changes, so the embedded app switches
    // conversations without reloading or adding a Back entry.
    frame.contentWindow?.location.replace(frameUrl(id));
  frame.dataset.side = id;
  if (title !== undefined) frame.title = `Side conversation: ${title}`;
  if (frame.parentElement === target) return;
  if (frame.isConnected && move) move.call(target, frame, null);
  else target.append(frame);
  frame.contentWindow?.dispatchEvent(new Event("recurse:embedded-visibility"));
}

/** Park a closing frame, or drop it if parking would reload. */
function parkFrame(el: HTMLElement): void {
  if (!frame || !el.contains(frame)) return;
  if (canPark) return placeFrame(parking(), frame.dataset.side!);
  frame.remove();
  frame = null;
}

/** Preboot the parent's shown side conversation frame. */
function warmFrame(parent: string): Promise<void> | void {
  const id = shownSide(parent);
  if (!canPark || !id || frame) return;
  placeFrame(parking(), id);
  const booting = frame!;
  return new Promise((resolve) =>
    booting.addEventListener("load", () => resolve(), { once: true }),
  );
}

function sidesOf(parent: string) {
  const sides = page
    .sideChats()
    .filter(
      (side) =>
        side.side_of === parent &&
        side.status !== "deleting" &&
        !deleted.has(side.id),
    );
  for (const side of sides) {
    pending.delete(side.id);
    if (titles.get(side.id) === side.title) titles.delete(side.id);
    if (side.promoting || side.promotion_error) promoting.delete(side.id);
  }
  return sides;
}

function shownSide(parent: string): string | null {
  const sides = sidesOf(parent);
  const id = chosen.get(parent) ?? bubbleSide(parent);
  if (id && (pending.get(id) === parent || sides.some((s) => s.id === id)))
    return id;
  return sides[0]?.id ?? null;
}

/** Show side conversation {id} of {parent}, opening the pane. */
function showSide(parent: string, id: string): void {
  if (!page.sideChats().some((side) => side.id === id)) pending.set(id, parent);
  chosen.set(parent, id);
  browsing = false;
  notice = "";
  pane.open();
  syncPanes();
}

async function act(work: () => Promise<string>): Promise<void> {
  busy = true;
  notice = "";
  syncPanes();
  try {
    notice = await work();
  } catch {
    notice = "The server could not be reached.";
  } finally {
    busy = false;
    syncPanes();
    void page.refreshAgents();
  }
}

async function ask(parent: string, question?: string): Promise<string> {
  const { signal } = page;
  const r = await backendFor(parent).call(
    "POST /api/conversations/{cid}/side",
    { params: { cid: parseConversationId(parent).cid }, body: { question } },
    { availability: "core", timeoutMs: 60_000 },
  );
  if (!r.ok) {
    const problem = await r.json().catch(() => null);
    if (problem && "detail" in problem && typeof problem.detail === "string")
      return problem.detail;
    return question ? "/btw failed" : "Could not start a side conversation.";
  }
  const { id } = await r.json();
  if (signal.aborted)
    return "Side chats was turned off. Your question may already be there.";
  if (selected() === parent) showSide(parent, id);
  return "";
}

function create(parent: string): Promise<void> {
  return act(() =>
    ask(parent).catch(
      () => "Side conversation status unknown; check the list.",
    ),
  );
}

function remove(parent: string, id: string): Promise<void> {
  const wasPending = pending.get(id);
  const wasChosen = chosen.get(parent);
  deleted.add(id);
  pending.delete(id);
  if (wasChosen === id) chosen.delete(parent);
  return act(async () => {
    let removed = false;
    try {
      const r = await backendFor(id).call(
        "DELETE /api/conversations/{cid}",
        { params: { cid: parseConversationId(id).cid } },
        { timeoutMs: 30_000 },
      );
      removed = r.ok;
      return r.ok ? "" : "Could not delete this side conversation.";
    } finally {
      if (!removed) {
        deleted.delete(id);
        if (wasPending) pending.set(id, wasPending);
        if (wasChosen) chosen.set(parent, wasChosen);
        if (selected() === parent) pane.open();
      }
    }
  });
}

function promote(id: string): Promise<void> {
  return act(async () => {
    const r = await backendFor(id).call(
      "POST /api/conversations/{cid}/promote",
      { params: { cid: parseConversationId(id).cid }, body: {} },
      { timeoutMs: 30_000 },
    );
    if (r.ok) {
      promoting.add(id);
      return "";
    }
    const detail = ((await r.json().catch(() => ({}))) as { detail?: unknown })
      .detail;
    return typeof detail === "string"
      ? `Could not promote: ${detail}.`
      : "Could not promote this side conversation.";
  });
}

function rename(id: string, title: string): Promise<void> {
  return act(async () => {
    const r = await backendFor(id).call(
      "POST /api/conversations/{cid}/rename",
      { params: { cid: parseConversationId(id).cid }, body: { title } },
      { timeoutMs: 30_000 },
    );
    if (!r.ok) return "Could not rename this side conversation.";
    titles.set(id, (await r.json()).title);
    return "";
  });
}

function selectSide(el: HTMLElement, ctx: PaneContext, id: string): void {
  if (busy || renaming) return;
  chosen.set(ctx.agentId, id);
  browsing = false;
  syncPanes();
  el.focus({ preventScroll: true });
}

function browse(el: HTMLElement, ctx: PaneContext, search = false): void {
  if (coarsePointer.matches || busy || renaming) return;
  browsing = true;
  paint(el, ctx);
  [...el.querySelectorAll<HTMLElement>(".side-list-item")]
    .find((item) => item.dataset.side === shownSide(ctx.agentId))
    ?.focus({ preventScroll: true });
  paneItem(el, ".side-list-item", "open");
  if (search) el.querySelector<HTMLInputElement>(".side-filter")?.focus();
}

function navigate(el: HTMLElement, command: PaneNavigation): boolean {
  const ctx = shownContext;
  if (coarsePointer.matches || !ctx) return false;
  if (command === "back" || command === "filter") {
    browse(el, ctx, command === "filter");
    return true;
  }
  const listing = browsing;
  if (command === "copy") {
    const id = listing
      ? paneItem(el, ".side-list-item", "open")?.dataset.side
      : shownSide(ctx.agentId);
    const focus = document.activeElement;
    if (id)
      void page.copyText(agentLinkUrl(location.href, id, false)).then((ok) => {
        if (selected() !== ctx.agentId) return;
        notice = ok ? "Link copied." : "Could not copy link.";
        syncPanes();
        if (
          focus instanceof HTMLElement &&
          focus.isConnected &&
          document.activeElement === document.body
        )
          focus.focus({ preventScroll: true });
      });
  } else if (
    listing &&
    [
      "next",
      "previous",
      "top",
      "bottom",
      "next-section",
      "previous-section",
      "open",
    ].includes(command)
  ) {
    const item = paneItem(el, ".side-list-item", command);
    if (command === "open") item?.click();
  } else if (command === "next-section" || command === "previous-section") {
    const sides = sidesOf(ctx.agentId);
    const index = sides.findIndex((side) => side.id === shownSide(ctx.agentId));
    const side =
      sides[
        Math.max(
          0,
          Math.min(
            sides.length - 1,
            index + (command === "next-section" ? 1 : -1),
          ),
        )
      ];
    if (side) selectSide(el, ctx, side.id);
  } else {
    const scroll = listing
      ? el
      : frame?.contentDocument?.getElementById("scroll");
    if (scroll) scrollPane(scroll, command);
  }
  return true;
}

function paint(el: HTMLElement, ctx: PaneContext): void {
  const parent = ctx.agentId;
  if (shownContext?.agentId !== parent) {
    browsing = false;
    filter = "";
  }
  shownContext = ctx;
  const listing = browsing && !coarsePointer.matches;
  const wasListing = el.classList.contains("side-browsing");
  el.classList.toggle("side-browsing", listing);
  const sides = sidesOf(parent);
  const id = shownSide(parent);
  const title = (sid: string) =>
    titles.get(sid) ||
    sides.find((side) => side.id === sid)?.title ||
    "New side conversation";
  const options = sides.some((side) => side.id === id) || !id ? [] : [id];
  const shown = sides.find((side) => side.id === id);
  const promotingShown =
    !!id && (promoting.has(id) || shown?.promoting === true);
  const idle =
    !!shown && shown.status !== "running" && !shown.queued && !promotingShown;
  if (renaming !== id) renaming = null;
  const finishRename = (input: HTMLInputElement, commit: boolean) => {
    if (renaming === null) return;
    const value = input.value.trim();
    renaming = null;
    if (commit && id && value && value !== title(id)) void rename(id, value);
    else syncPanes();
  };
  const picker = renaming
    ? html`<input
        class="text-field side-rename"
        aria-label="Side conversation name"
        maxlength="200"
        .value=${title(renaming)}
        @keydown=${(event: KeyboardEvent) => {
          if (event.key !== "Enter" || event.isComposing) return;
          event.preventDefault();
          finishRename(event.target as HTMLInputElement, true);
        }}
        @blur=${(event: FocusEvent) =>
          finishRename(event.target as HTMLInputElement, false)}
      />`
    : html`<label class="sr-only" for="side-picker">Side conversation</label>
        <span class="side-picker-box"
          ><select
            id="side-picker"
            class="side-picker"
            ?disabled=${busy || sides.length + options.length < 2}
            @change=${(event: Event) => {
              chosen.set(parent, (event.target as HTMLSelectElement).value);
              syncPanes();
            }}
          >
            ${[...options, ...sides.map((side) => side.id)].map(
              (sid) =>
                html`<option value=${sid} .selected=${sid === id}>
                  ${title(sid)}
                </option>`,
            )}</select
          ><span class="side-picker-chevron" aria-hidden="true"
            >${unsafeHTML(CHEVRON_DOWN_ICON)}</span
          ></span
        >`;
  ctx.controls(
    listing
      ? nothing
      : html`<button
            type="button"
            class="icon-btn side-browse-btn"
            title="All side conversations"
            aria-label="All side conversations"
            ?disabled=${busy || !!renaming}
            @click=${() => browse(el, ctx)}
          >
            ${unsafeHTML(BACK_ICON)}</button
          >${picker}
          <button
            type="button"
            class="icon-btn side-rename-btn"
            title="Rename side conversation"
            aria-label="Rename side conversation"
            ?disabled=${busy || !id || !!renaming}
            @click=${() => {
              renaming = id;
              syncPanes();
              el.closest(".pane-col")
                ?.querySelector<HTMLInputElement>(".side-rename")
                ?.select();
            }}
          >
            ${unsafeHTML(PEN_ICON)}
          </button>
          <button
            type="button"
            class="icon-btn side-new"
            title="New side conversation"
            aria-label="New side conversation"
            ?disabled=${busy}
            @click=${() => void create(parent)}
          >
            ${unsafeHTML(NEW_ICON)}
          </button>
          <button
            type="button"
            class="icon-btn side-promote"
            title="Promote to subagent"
            aria-label="Promote to subagent"
            ?disabled=${busy || !idle}
            @click=${() => id && void promote(id)}
          >
            ${unsafeHTML(PROMOTE_ICON)}
          </button>
          <button
            type="button"
            class="icon-btn side-delete"
            title="Delete side conversation"
            aria-label="Delete side conversation"
            ?disabled=${busy || !id}
            @click=${() => id && void remove(parent, id)}
          >
            ${unsafeHTML(DELETE_ICON)}
          </button>`,
    !listing,
  );
  let status = el.querySelector<HTMLElement>(".side-notice");
  if (!status) {
    status = document.createElement("p");
    status.className = "side-notice";
    status.setAttribute("role", "status");
    el.prepend(status);
  }
  const shownNotice =
    notice ||
    (promotingShown
      ? "Promoting to a subagent…"
      : shown?.promotion_error
        ? `Could not promote: ${shown.promotion_error}.`
        : "");
  status.textContent = shownNotice;
  status.hidden = !shownNotice;
  let list = el.querySelector<HTMLElement>(".side-list");
  if (!list) {
    list = document.createElement("div");
    list.className = "side-list";
    el.append(list);
  }
  const matches = sides.filter((side) =>
    title(side.id).toLowerCase().includes(filter.trim().toLowerCase()),
  );
  render(
    listing
      ? html`<input
            class="text-field side-filter"
            type="search"
            aria-label="Filter side conversations"
            placeholder="Filter side conversations"
            .value=${filter}
            @input=${(event: Event) => {
              filter = (event.target as HTMLInputElement).value;
              paint(el, ctx);
            }}
            @keydown=${(event: KeyboardEvent) => {
              if (event.key === "Enter" && !event.isComposing) {
                event.preventDefault();
                paneItem(el, ".side-list-item", "open")?.click();
              }
            }}
          />${repeat(
            matches,
            (side) => side.id,
            (side) =>
              html`<button
                class="btn side-list-item"
                data-side=${side.id}
                @click=${() => selectSide(el, ctx, side.id)}
              >
                ${title(side.id)}
              </button>`,
          )}${matches.length
            ? nothing
            : html`<p role="status">No side conversations match.</p>`}`
      : nothing,
    list,
  );
  syncSideBubble(parent, id, shown, el.closest<HTMLElement>(".pane-col")!);
  if (id) placeFrame(el, id, title(id));
  if (wasListing !== listing)
    frame?.contentWindow?.dispatchEvent(
      new Event("recurse:embedded-visibility"),
    );
  if (!id) {
    frame?.remove();
    frame = null;
  }
}

function refreshBubble(parent: string) {
  if (shownContext) return;
  const id = shownSide(parent);
  syncSideBubble(
    parent,
    id,
    page.sideChats().find((side) => side.id === id),
  );
}
export default function start(host: PluginWeb) {
  page = host;
  const { signal } = page;
  pane = page.pane("side");
  startBubble(page, pane);
  if (selected()) refreshBubble(selected());
  signal.addEventListener(
    "abort",
    () => {
      frame?.remove();
      frame = null;
      document.getElementById("side-frame-parking")?.remove();
      shownContext = null;
    },
    { once: true },
  );
  if (page.access().canOperate)
    page.wrap("composer.commands", (next) => () => {
      const parent = selected();
      return [
        ...next(),
        {
          name: "btw",
          description:
            "Ask a read-only side conversation that starts from here · Action",
          alternateSend: {
            label: "Ask in side chat",
            empty: "/btw needs a question",
            disabled: parseConversationId(parent).label
              ? "/btw unavailable"
              : undefined,
          },
          run: (question: string) => ask(parent, question),
        },
      ];
    });
  coarsePointer.addEventListener(
    "change",
    () => {
      browsing = false;
      syncPanes();
    },
    { signal },
  );
  matchMedia("(max-width: 700px)").addEventListener(
    "change",
    () => refreshBubble(selected()),
    { signal },
  );

  // Repaint when a tree read changes the sides, e.g. a promotion's outcome.
  let seenSides = "";
  addEventListener(
    "recurse:tree-authoritative",
    () => {
      const sides = JSON.stringify(
        page
          .sideChats()
          .map((side) => [
            side.id,
            side.status,
            side.queued,
            side.replied_at,
            side.promoting,
            side.promotion_error,
          ]),
      );
      if (sides === seenSides) return;
      seenSides = sides;
      refreshBubble(selected());
      syncPanes();
    },
    { signal },
  );

  const sidePane: Pane = {
    id: "side",
    title: "Side conversations",
    order: 3,
    icon: SIDE_ICON,
    kind: "sidechat",
    find() {
      const parent = selected();
      return sidesOf(parent).map((side) => ({
        key: side.id,
        name: titles.get(side.id) || side.title || "New side conversation",
        open: () => showSide(parent, side.id),
      }));
    },
    available: (ctx) =>
      ctx.listed &&
      (sidesOf(ctx.agentId).length > 0 ||
        [...pending.values()].includes(ctx.agentId)),
    visit(agentId: string) {
      refreshBubble(agentId);
      pane.read(agentId, () => warmFrame(agentId));
    },
    render: paint,
    refresh: paint,
    navigate,
    leave(el: HTMLElement) {
      shownContext = null;
      browsing = false;
      parkFrame(el);
      refreshBubble(selected());
    },
  };
  page.wrap("page.panes", (next) => () => [...next(), sidePane]);
}
