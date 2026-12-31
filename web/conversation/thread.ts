// Owns thread assembly, paint state, change keys and saved reading viewports.
// Focused reads render the thread after updating chrome; other callers repaint.
// Holds keep rows or bottom; unrecorded offsets release them.
// Phone thread drags blur the field; scrolling/composer gestures do not.
import { selectionMoving } from "../navigation/index.js";
import { can } from "../access.js";
import { setRemovableReply } from "../thread-render/index.js";
import { removeBlockedPrompt } from "./remove-blocked-prompt.js";
import { outboxBubbles } from "../composer/outbox.js";
import { showModelResponse } from "../model-response.js";
import { activeDescendantCount } from "../active-agents.js";
import {
  boundaryHasHiddenActivity,
  boundaryIsLive,
  planVEyePress,
} from "../thread-render/activity-boundary.js";
import { turnGroupBlocks } from "../thread-render/turn-groups.js";
import {
  activityBoundaryKey,
  backfillOldestBoundary,
  expandedActivityBoundaries,
  revealActivityBoundary,
  revealRowMessage,
} from "./disclosure.js";
import { $, msgsEl, questionDockEl, scrollEl } from "../dom.js";
import { modelStep } from "../model-step/index.js";
import { phoneNavigation } from "../phone-nav.js";
import {
  BOTTOM_FOLLOW_THRESHOLD_PX,
  cancelThreadBottom,
  captureViewport,
  followThreadBottom,
  recordThreadScroll,
  shouldFollowConversationBottom,
  threadJumping,
  threadScrolledByReader,
  updateScrollBtn,
  withScrollAnchor,
  writeThreadScroll,
  type SavedViewport,
  type ScrollAnchorRow,
} from "../thread-scroll/index.js";
import { renderMermaidIn } from "../mermaid.js";
import { renderMathIn } from "../math.js";
import {
  RETRY_QUEUED_MESSAGE_LABEL,
  acceptedOptimisticEntries,
  canRemovePendingMessage,
  hasSendablePending,
  isDeliveryReceipt,
  isFailedPending,
  optPending,
  pendingMessageActions,
  pendingMessageDismissButton,
  pendingMessageRemoveButton,
  recordOptimisticPending,
  sendFailureCopy,
  visibleOptimisticEntries,
  type OptimisticEntry,
} from "../pending-queue/index.js";
import {
  fillViewport,
  loadOlderRows,
  loaded,
  reconcile,
  renderedLogGeneration,
  rowReadFailure,
  rowReadStatus,
  rowThreadOlder,
} from "../row-thread-state.js";
import { prepareLiveReveal, rowThreads } from "../row-thread-state/index.js";
import {
  activeShells,
  agentSurfaceAgent,
  closeAgentSurface,
  closeShellSurface,
  paintAgentSurface,
  paintShellSurface,
  shellSurfaceAgent,
  shellSurfaceOpen,
} from "./shell-surface.js";
import { contextUsageKey } from "../context/tokens.js";
import { conversationPainted } from "../show-timing.js";
import { state } from "../state.js";
import type * as ThreadRender from "../thread-render.js";
import { announce } from "../sidebar/index.js";
import {
  highlightCodeIn,
  forgetReplyToggles,
  rememberReplyToggle,
  restoreReplyToggles,
  openBlockViewer,
  namedBubble,
  personMessage,
  showQuestions,
} from "../thread-render/index.js";
import {
  clearStatusBar,
  queuedStatusBarT,
  renderStatusBar,
  shellUnavailableT,
  waitingStatusBarT,
  runningStatusBarT,
} from "./status-bar.js";
import { promptBanner } from "../prompt/banner.js";
import { copyText, toolDetailStore } from "../tool_details.js";
import type { Conversation, Message } from "../types.js";
import { type TemplateResult, html, nothing, render } from "lit";
import { repeat } from "lit/directives/repeat.js";
import { beginCopyFeedback, copyFeedbackIsCurrent } from "./copy.js";
import { CHECK_ICON, COPY_ERROR_ICON, COPY_ICON } from "../icons.js";

type ThreadTemplates = Pick<
  typeof ThreadRender,
  "activityBoundaryT" | "activityMessageT" | "pendingActionT"
>;
let activityBoundaryT: ThreadTemplates["activityBoundaryT"];
let activityMessageT: ThreadTemplates["activityMessageT"];
let pendingActionT: ThreadTemplates["pendingActionT"];
let commentOutbox: (
  recipient: string,
  pending: Message[],
  turns: typeof loaded,
) => TemplateResult[];

export function configureThreadTemplates(
  templates: ThreadTemplates,
  renderCommentOutbox: typeof commentOutbox,
): void {
  ({ activityBoundaryT, activityMessageT, pendingActionT } = templates);
  commentOutbox = renderCommentOutbox;
}

const pausedImages = new WeakMap<
  HTMLImageElement,
  { owner: string; src: string }
>();

selectionMoving.on(() => {
  const owner = state.selectedId;
  if (!owner) return;
  const pending = Array.from(
    msgsEl.querySelectorAll<HTMLImageElement>("img[src]"),
  )
    .filter((image) => !image.complete)
    .map((image) => ({ image, src: image.getAttribute("src")! }));
  queueMicrotask(() => {
    if (state.selectedId === owner) return;
    for (const { image, src } of pending) {
      if (image.getAttribute("src") !== src || image.complete) continue;
      if (image.isConnected && toolDetailConversation !== owner) continue;
      pausedImages.set(image, { owner, src });
      image.removeAttribute("src");
    }
  });
});

msgsEl.addEventListener("dragstart", (event) => {
  if (event.target instanceof HTMLImageElement) event.preventDefault();
});

msgsEl.addEventListener("click", async (e) => {
  const target = e.target as HTMLElement;
  rememberReplyToggle(target);
  const expand = target.closest<HTMLButtonElement>(".block-expand-btn");
  if (expand) return openBlockViewer(expand);
  const btn = target.closest<HTMLButtonElement>(".copy-btn");
  if (!btn) return;
  const code =
    btn.closest<HTMLElement>(".mermaid-host")?.dataset.mermaidSource ??
    btn.closest(".code-wrap")?.querySelector("pre")?.innerText;
  const scope =
    btn.closest<HTMLElement>("[data-copy-scope]")?.dataset.copyScope;
  if (code === undefined || !scope) return;
  const attempt = beginCopyFeedback(btn, scope);
  const show = (icon: string, label: string, copied = false) => {
    btn.innerHTML = icon;
    btn.setAttribute("aria-label", label);
    btn.title = label;
    btn.classList.toggle("copied", copied);
  };
  show(COPY_ICON, "Copy code");
  const copied = await copyText(code);
  const currentScope = () =>
    btn.closest<HTMLElement>("[data-copy-scope]")?.dataset.copyScope;
  if (!copyFeedbackIsCurrent(attempt, btn.isConnected, currentScope())) return;
  if (copied) show(CHECK_ICON, "Code copied", true);
  else show(COPY_ERROR_ICON, "Couldn't copy code");
  setTimeout(() => {
    if (!copyFeedbackIsCurrent(attempt, btn.isConnected, currentScope()))
      return;
    show(COPY_ICON, "Copy code");
  }, 1200);
});

// v tracks durable boundary keys, untoggling only eyes it opened.
let vEyeActive = false;
const vEyeOpened = new Set<string>();

// An anchored press records its own paint as part of the press.
let pressing = false;
// The viewport model's thread was saved and awaits the next thread's paint.
let left = false;
let disclosureHold: {
  conversation: string;
  anchor: ScrollAnchorRow;
  correct: () => void;
} | null = null;

// Anchors repaints on surviving keyed boundary rows or the clicked control.
// Folding above the viewport must never move the reader's screen position.
export function anchoredPaint(
  conv: Conversation,
  anchor: ScrollAnchorRow | null = null,
): void {
  releaseBottomFollow();
  pressing = !!anchor;
  const rows = [...msgsEl.querySelectorAll<HTMLElement>(":scope > *")];
  const correct = withScrollAnchor(
    scrollEl,
    rows,
    () => {
      paint(conv);
      if (anchor) releaseBottomFollow();
    },
    writeThreadScroll,
    anchor,
  );
  if (pressing) modelStep("ViewportHolds", "Press", "thread");
  pressing = false;
  if (anchor && correct)
    disclosureHold = { conversation: conv.id, anchor, correct };
}

export function toggleLatestTurnEye(): void {
  const conv = state.currentConv;
  if (!conv || conv.id !== state.selectedId || msgsEl.hasAttribute("inert"))
    return;
  // Invariant: Untoggling v closes only eyes that v opened, never manual opens.
  const cid = conv.id;
  const byKey = new Map(
    turnGroupBlocks(loaded, conv.parent ?? null)
      .flatMap((block) => [block, ...(block.wakeTurns ?? [])])
      .filter(boundaryHasHiddenActivity)
      .map((block) => [activityBoundaryKey(cid, block), block] as const),
  );
  const press = planVEyePress(
    [...byKey].map(([key]) => ({
      key,
      open: expandedActivityBoundaries.has(key),
    })),
    vEyeActive,
    [...vEyeOpened],
  );
  if (!press.length) {
    if (vEyeActive) {
      vEyeOpened.clear();
      vEyeActive = false;
    }
    return;
  }
  if (!vEyeActive) {
    vEyeOpened.clear();
    for (const key of press) {
      const block = byKey.get(key);
      if (!block) continue;
      vEyeOpened.add(key);
      revealActivityBoundary(cid, block);
    }
    vEyeActive = true;
    // Invariant: Opening the oldest response pulls its older page like clicking
    // its own eye would; other presses are already fully loaded by definition.
    const oldest = turnGroupBlocks(loaded, conv.parent ?? null).at(0);
    if (oldest && vEyeOpened.has(activityBoundaryKey(cid, oldest)))
      void backfillOldestBoundary(cid, oldest.key);
    anchoredPaint(conv);
    return;
  }
  for (const key of press) expandedActivityBoundaries.delete(key);
  vEyeOpened.clear();
  vEyeActive = false;
  anchoredPaint(conv);
}

// Repaints tree-derived subagent counts only when the count changes.
let lastAgentChipKey = "";
window.addEventListener("recurse:tree-authoritative", () => {
  const conv = state.currentConv;
  if (!conv || conv.id !== state.selectedId) return;
  const key = `${conv.id}:${activeDescendantCount(state.nodes, conv.id)}`;
  if (key === lastAgentChipKey) return;
  lastAgentChipKey = key;
  state.openConvHash = convHash(conv);
  paint(conv);
});

let toolDetailConversation: string | null = null;
// Follows the bottom across repaints until the reader gestures.
let bottomFollowConversation: string | null = null;
const scrollToBottom = followThreadBottom;
// Where the reader left each thread (null: at the bottom), bounded like rows.
const savedViewports = new Map<string, SavedViewport | null>();
const MAX_SAVED_VIEWPORTS = 100;
type ViewportHold = SavedViewport & { conversation: string; revealed: boolean };
// Holds a returning reader's row in place until they scroll or jump.
let viewportHold: ViewportHold | null = null;
let heldRowSearch: SavedViewport | null = null;
type SendPin = {
  conversation: string;
  row: string | null;
  frozenTop: number | null;
  held: boolean;
};
// Follows the reply's bottom only until the user's send reaches the top.
let sendPin: SendPin | null = null;
export function releaseBottomFollow(): void {
  disclosureHold = null;
  bottomFollowConversation = null;
  viewportHold = null;
  if (sendPin) sendPin.held = false;
  cancelThreadBottom();
}
/** Keeps repaints following a jump instead of holding it mid-scroll. */
export function followLatestReply(): void {
  disclosureHold = null;
  viewportHold = null;
  if (sendPin) sendPin.held = false;
  bottomFollowConversation = toolDetailConversation;
}
const rowElement = (row: string) =>
  msgsEl.querySelector<HTMLElement>(`[data-row-id="${CSS.escape(row)}"]`);
// User messages after the row: stored ones, then queued copies.
function sendsAfter(row: HTMLElement | null): [HTMLElement[], HTMLElement[]] {
  const after = [...msgsEl.querySelectorAll<HTMLElement>(".msg.user")].filter(
    (bubble) =>
      !row ||
      row.compareDocumentPosition(bubble) & Node.DOCUMENT_POSITION_FOLLOWING,
  );
  return [
    after.filter((bubble) => bubble.dataset.rowId),
    after.filter((bubble) => !bubble.dataset.rowId),
  ];
}
export function prepareUserSendScroll(recipient: string | null): void {
  const conv = state.currentConv;
  if (recipient && conv?.id === recipient) {
    if (["running", "interrupting"].includes(conv.status))
      holdQueuedSend(recipient);
    else pinUserSend(recipient);
  }
}

/**
 * Follows a send to the viewport top without scrolling past it: the newest
 * user message after the last stored row at send time, until a queued send.
 */
export function pinUserSend(conversation: string): void {
  disclosureHold = null;
  bottomFollowConversation = null;
  viewportHold = null;
  cancelThreadBottom();
  const last =
    conversation === toolDetailConversation
      ? [...msgsEl.querySelectorAll<HTMLElement>("[data-row-id]")].at(-1)
      : undefined;
  sendPin = {
    conversation,
    row: last?.dataset.rowId ?? null,
    frozenTop: null,
    held: true,
  };
  applySendPin();
  modelStep("ViewportHolds", "Send", "thread");
}
/**
 * A send queued behind a running turn keeps the reader's view: their topmost
 * row is held in place, as on returning to a thread, until they scroll.
 */
function holdQueuedSend(conversation: string): void {
  if (conversation !== toolDetailConversation) return;
  modelStep("ViewportHolds", "QueuedSend", "thread");
  if (threadScrolledByReader()) releaseBottomFollow();
  disclosureHold = null;
  // Invariant: Writing the current offset ends a running smooth jump.
  writeThreadScroll(scrollEl.scrollTop);
  const pin = sendPin;
  // Invariant: A queued send freezes the current view, even before the first
  // send reaches the top or its stored row arrives.
  if (pin?.conversation === conversation && pin.held) {
    pin.frozenTop = scrollEl.scrollTop;
    return;
  }
  const top = scrollEl.getBoundingClientRect().top;
  const rows = [...msgsEl.querySelectorAll<HTMLElement>("[data-row-id]")];
  const row =
    rows.find((element) => element.getBoundingClientRect().bottom > top) ??
    rows.at(-1);
  if (!row?.dataset.rowId) return;
  bottomFollowConversation = null;
  cancelThreadBottom();
  viewportHold = {
    conversation,
    row: row.dataset.rowId,
    offset: row.getBoundingClientRect().top - top,
    revealed: true,
  };
}
/** Only reader input releases a pin, never an offset clamped by a reflow. */
const pinHeld = () =>
  sendPin?.held === true && sendPin.conversation === toolDetailConversation;
// Spec: Follow the natural bottom until the start of the sent message reaches
// the viewport top, then hold there. Short replies never add scrollable space.
function applySendPin(): void {
  const pin = sendPin;
  if (!pin || !pinHeld()) return;
  if (pin.frozenTop !== null) {
    writeThreadScroll(pin.frozenTop);
    return;
  }
  const row = pin.row ? rowElement(pin.row) : null;
  const [stored, queued] = sendsAfter(row);
  const sent = stored.at(-1) ?? queued.at(-1);
  // Invariant: Until the sent message shows, or while the row it follows is
  // folded away, nothing moves.
  if (!sent || (pin.row && !row)) return;
  const top =
    scrollEl.scrollTop +
    sent.getBoundingClientRect().top -
    scrollEl.getBoundingClientRect().top;
  writeThreadScroll(
    Math.max(0, Math.min(top, scrollEl.scrollHeight - scrollEl.clientHeight)),
  );
}
export function saveThreadViewport(): void {
  const id = toolDetailConversation;
  if (!id || left || !scrollEl.clientHeight) return;
  if (threadScrolledByReader()) releaseBottomFollow();
  const saved =
    viewportHold?.conversation === id
      ? { row: viewportHold.row, offset: viewportHold.offset }
      : bottomFollowConversation === id
        ? null
        : captureViewport(scrollEl, [
            ...msgsEl.querySelectorAll<HTMLElement>("[data-row-id]"),
          ]);
  savedViewports.delete(id);
  savedViewports.set(id, saved);
  modelStep("ViewportHolds", "Leave", "thread");
  left = true;
  for (const oldest of savedViewports.keys()) {
    if (savedViewports.size <= MAX_SAVED_VIEWPORTS) break;
    savedViewports.delete(oldest);
  }
}
function heldRowLoaded(cid: string, row: string): boolean {
  return !!rowThreads.get(cid)?.rows.some((held) => `row:${held.id}` === row);
}
// Folds are per visit, so a saved row inside a fold that closed is revealed
// once. Only a row that still has no element (inside a compacted range) is
// replaced by the nearest rendered row after it, then before it.
function heldRowElement(hold: ViewportHold): HTMLElement | null {
  const exact = msgsEl.querySelector<HTMLElement>(
    `[data-row-id="${CSS.escape(hold.row)}"]`,
  );
  if (exact) return exact;
  const conv = state.currentConv;
  if (!hold.revealed && conv?.id === hold.conversation) {
    hold.revealed = true;
    if (revealRowMessage(hold.conversation, hold.row)) {
      paint(conv);
      return null;
    }
  }
  const rows = rowThreads.get(hold.conversation)?.rows ?? [];
  const index = rows.findIndex((held) => `row:${held.id}` === hold.row);
  if (index < 0) return null;
  const rendered = new Map(
    [...msgsEl.querySelectorAll<HTMLElement>("[data-row-id]")].map(
      (element) => [element.dataset.rowId, element],
    ),
  );
  for (const held of [
    ...rows.slice(index + 1),
    ...rows.slice(0, index).reverse(),
  ]) {
    const element = rendered.get(`row:${held.id}`);
    if (element) return element;
  }
  return null;
}
function applyViewportHold(): void {
  const hold = viewportHold;
  if (!hold || toolDetailConversation !== hold.conversation) return;
  // Invariant: Before /view answers there are no rows to look through yet.
  if (!rowThreads.has(hold.conversation)) return;
  if (!heldRowLoaded(hold.conversation, hold.row)) void pageToHeldRow(hold);
  else {
    const target = heldRowElement(hold);
    if (target && viewportHold === hold)
      writeThreadScroll(
        scrollEl.scrollTop +
          target.getBoundingClientRect().top -
          scrollEl.getBoundingClientRect().top -
          hold.offset,
      );
  }
}
// Pages older history until the held row is loaded. Only exhausted history
// (the row no longer exists) falls back to the bottom; a failed page keeps
// the hold for the next paint to retry.
async function pageToHeldRow(hold: ViewportHold) {
  if (heldRowSearch === hold) return;
  heldRowSearch = hold;
  const cid = hold.conversation;
  const count = () => rowThreads.get(cid)?.rows.length ?? 0;
  try {
    let held = count();
    while (
      viewportHold === hold &&
      cid === state.selectedId &&
      state.currentConv?.id === cid &&
      !heldRowLoaded(cid, hold.row) &&
      rowThreadOlder.get(cid) !== false
    ) {
      await loadOlderRows(state.currentConv, false);
      if (count() <= held) break;
      held = count();
    }
  } finally {
    heldRowSearch = null;
  }
  if (viewportHold !== hold) return;
  if (heldRowLoaded(cid, hold.row)) return applyViewportHold();
  if (rowThreadOlder.get(cid) !== false) return;
  viewportHold = null;
  bottomFollowConversation = cid;
  scrollToBottom();
}
let keyboardDrag: {
  id: number;
  x: number;
  y: number;
  field: HTMLElement;
} | null = null;
scrollEl.addEventListener(
  "touchstart",
  (event) => {
    keyboardDrag = null;
    const field = document.activeElement;
    if (
      !phoneNavigation() ||
      event.touches.length !== 1 ||
      !(field instanceof HTMLElement) ||
      !field.closest("#main") ||
      !(field.matches("input, textarea") || field.isContentEditable) ||
      (event.target instanceof Element &&
        event.target.closest("input, textarea, [contenteditable]"))
    )
      return;
    const touch = event.touches[0];
    keyboardDrag = {
      id: touch.identifier,
      x: touch.clientX,
      y: touch.clientY,
      field,
    };
  },
  { passive: true },
);
scrollEl.addEventListener(
  "touchmove",
  (event) => {
    const drag = keyboardDrag;
    if (!drag) return;
    const touch = [...event.touches].find(
      (touch) => touch.identifier === drag.id,
    );
    if (!touch || event.touches.length !== 1) {
      keyboardDrag = null;
      return;
    }
    const dy = Math.abs(touch.clientY - drag.y);
    if (dy < 10 || dy <= Math.abs(touch.clientX - drag.x)) return;
    keyboardDrag = null;
    if (phoneNavigation() && document.activeElement === drag.field)
      drag.field.blur();
  },
  { passive: true },
);
for (const event of ["touchend", "touchcancel"])
  scrollEl.addEventListener(event, () => (keyboardDrag = null), {
    passive: true,
  });

for (const event of [
  "pointerdown",
  "touchmove",
  "wheel",
  "keydown",
  "recurse:reader-scroll",
])
  scrollEl.addEventListener(
    event,
    () => {
      if (event !== "recurse:reader-scroll")
        modelStep("ViewportHolds", "ReaderScroll", "thread");
      releaseBottomFollow();
    },
    { passive: true },
  );
scrollEl.addEventListener(
  "scroll",
  () => {
    // Invariant: Scroll events report the current offset, so one queued by
    // the previous thread reads the held offset and keeps the hold.
    if (threadScrolledByReader()) releaseBottomFollow();
  },
  { passive: true },
);

let bottomFollowResize: ResizeObserver | undefined;
if (typeof ResizeObserver !== "undefined") {
  const controls = $("#conv-controls");
  let controlsHeight = 0;
  bottomFollowResize = new ResizeObserver((entries) => {
    // Invariant: Scroll events precede layout in a frame, so an unrecorded
    // offset seen here is the layout's clamp.
    recordThreadScroll();
    const height = controls?.offsetHeight ?? 0;
    const controlsResized = height !== controlsHeight;
    controlsHeight = height;
    // Desktop controls can wrap in a narrow Chat window without a thread reflow.
    if (
      !phoneNavigation() &&
      controlsResized &&
      entries.every(({ target }) => target === scrollEl)
    )
      return;
    applySendPin();
    if (pinHeld()) return;
    if (disclosureHold) {
      // Invariant: Delayed window layout cannot move a pressed control; reader
      // input, scrolls, sends and conversation changes release its anchor.
      if (
        disclosureHold.conversation === state.selectedId &&
        disclosureHold.anchor.isConnected
      ) {
        if (scrollEl.clientHeight) disclosureHold.correct();
        return;
      }
      disclosureHold = null;
    }
    const id = bottomFollowConversation ?? viewportHold?.conversation ?? null;
    if (id === null || id !== state.selectedId || toolDetailConversation !== id)
      return;
    if (viewportHold) applyViewportHold();
    else scrollToBottom();
  });
  bottomFollowResize.observe(msgsEl, { box: "content-box" });
  bottomFollowResize.observe(scrollEl, { box: "content-box" });
  new ResizeObserver(([entry]) => {
    questionDockEl.style.maxHeight = `${entry!.contentRect.height * 0.4}px`;
  }).observe($("#main")!, { box: "content-box" });
}

function pendingBubble(conv: Conversation, m: Message): TemplateResult {
  const { cancel, retry } = pendingMessageActions(conv, m);
  // Guests can't retry or remove messages (web/access.ts).
  const owner = can("operate");
  const btn =
    owner && canRemovePendingMessage(m)
      ? pendingMessageRemoveButton(cancel)
      : nothing;
  const bubble = namedBubble(m.from_name, personMessage(m, conv.id));
  const failed = isFailedPending(m);
  // Invariant: Failed sends retain Retry under the same id and Dismiss, never
  // auto-resend. The cancellation × belongs only to queued rows.
  const detail = sendFailureCopy(
    typeof m.error === "string" && m.error.trim() ? m.error.trim() : null,
  );
  const full =
    typeof m.error_detail === "string" && m.error_detail.trim()
      ? m.error_detail.trim()
      : detail;
  const retryBtn = html`<button
    class="btn sm pending-retry"
    type="button"
    title=${RETRY_QUEUED_MESSAGE_LABEL}
    aria-label=${RETRY_QUEUED_MESSAGE_LABEL}
    @click=${retry}
  >
    Retry
  </button>`;
  const failure = html`<div class="pending-failure" role="alert">
    <span class="pending-failure-text" title=${full}>${detail}</span>
    ${owner ? retryBtn : nothing}${owner && canRemovePendingMessage(m)
      ? pendingMessageDismissButton(cancel)
      : nothing}
  </div>`;
  const activity =
    Boolean(m.from) ||
    ["agent", "platform"].includes(m.origin ?? m.source ?? "");
  if (failed && !activity)
    return html`<div class="msg user pending failed">${bubble}${failure}</div>`;
  if (!activity)
    return html`<div class="msg user pending">${btn}${bubble}</div>`;

  return html`<div class="msg pending agent">
    ${activityMessageT(
      conv,
      { ...m, kind: "user", offset: 0 },
      false,
      false,
      btn,
    )}
    ${failed ? failure : nothing}
  </div>`;
}

// A faded queued bubble for a not-yet-echoed send. Current servers return the
// durable inbox id with the enqueue response, so this can use pendingBubble's
// remove control immediately; the id-less fallback supports an older server
// during a rolling frontend/backend replacement.
function optimisticBubble(
  conv: Conversation,
  o: OptimisticEntry,
): TemplateResult {
  return o.id
    ? pendingBubble(conv, { role: "user", content: o.content, id: o.id })
    : html`<div class="msg user pending">
        <div class="bubble">${personMessage(o, conv.id)}</div>
      </div>`;
}

// A delivered bubble for an accepted send awaiting its committed row.
function acceptedBubble(
  conv: Conversation,
  o: OptimisticEntry,
): TemplateResult {
  return html`<div class="msg user">
    <div class="bubble">${personMessage(o, conv.id)}</div>
  </div>`;
}

// Keys loaded turns and pending bubbles by identity to preserve their DOM.
// Working turns remain visible before turn_start; cancelling a pending item
// cannot transfer its hidden DOM node to a queued sibling. The status bar is
// built after the thread renders: it reads which thinking the thread shows.
function threadTemplate(
  conv: Conversation,
): [TemplateResult, ReturnType<typeof runningStatusBarT> | null] {
  const running = conv.status === "running" || conv.status === "interrupting";
  // Invariant: A conversation the server is deleting has no Pi history to read
  // back: its session is already retired, so say what is happening instead of
  // crying unavailable while retrying a read that can never succeed.
  const piHistoryNotice =
    conv.status === "deleting"
      ? html`<div class="history-unavailable deleting" role="status">
          Deleting this conversation…
        </div>`
      : rowReadStatus.get(conv.id) === "unavailable"
        ? html`<div class="history-unavailable" role="alert">
            ${rowReadFailure.get(conv.id)?.message ??
            "Conversation history is unavailable. Retrying…"}
          </div>`
        : nothing;
  const blocks = turnGroupBlocks(loaded, conv.parent ?? null);
  const lastTurn = loaded.at(-1);
  const session = rowThreads.get(conv.id)?.sessionKey;
  const failed =
    !running && can("operate") && session && lastTurn?.status === "error"
      ? lastTurn.segments.findLast((segment) => segment.assistant)?.assistant
      : undefined;
  setRemovableReply(failed?.prompt_blocked ? failed : null, (reply) =>
    removeBlockedPrompt(conv.id, session!, reply),
  );
  const pending = (conv.pending || []).filter(
    (message) => !isDeliveryReceipt(message),
  );
  // Invariant: An accepted send whose committed row is not read back yet
  // belongs before the live turn it started or steered, not after that turn's
  // tool rows.
  const accepted = acceptedOptimisticEntries(optPending(conv.id));
  const last = blocks.length - 1;
  const liveBlock =
    last >= 0 && boundaryIsLive(blocks[last]) ? blocks[last] : undefined;
  const acceptedBefore = liveBlock ? last : -1;
  const acceptedT = repeat(
    accepted,
    (o) => "acc:" + o.seq,
    (o) => acceptedBubble(conv, o),
  );
  // Invariant: An admitted send with no live run yet (cold start, head-of-line
  // queue, post-restart redrive) must not look dead: the queued status bar shows
  // from admission, where the running status bar only starts at dispatch. Failure
  // rows keep their own retry UI and never count.
  const queued =
    hasSendablePending(pending) ||
    visibleOptimisticEntries(optPending(conv.id)).length > 0;
  const currentTurnOpen = loaded.some((turn) => turn.open);
  // Invariant: Inbox steers wait for a request boundary, not run end.
  // The run remains authoritative even between rendered response rows.
  const hookRunning = Boolean(conv.running_hooks?.length);
  const runningStatusBar =
    hookRunning || (running && (liveBlock || !currentTurnOpen))
      ? runningStatusBarT(conv)
      : null;
  if (!runningStatusBar) clearStatusBar();
  const statusBar =
    running || hookRunning
      ? runningStatusBar
      : queued
        ? queuedStatusBarT(conv)
        : activeShells(conv).shellCount > 0 ||
            activeDescendantCount(state.nodes, conv.id) > 0
          ? waitingStatusBarT(conv)
          : null;
  const thread = html` ${promptBanner(conv, paint)} ${piHistoryNotice}
  ${repeat(
    blocks,
    (block) => `${renderedLogGeneration}:${block.key}`,
    (block, index) =>
      html`${index === acceptedBefore ? acceptedT : nothing}
      ${activityBoundaryT(conv, block, { current: index === last })}`,
  )}
  ${acceptedBefore < 0 ? acceptedT : nothing}
  ${running ? nothing : shellUnavailableT(conv)} ${pendingActionT(conv)}
  ${commentOutbox(conv.id, pending, loaded)}
  ${outboxBubbles(conv.id, pending, "before files")}
  ${repeat(
    pending,
    (m, i) => m.id ?? i,
    (m) => pendingBubble(conv, m),
  )}
  ${repeat(
    visibleOptimisticEntries(optPending(conv.id)),
    (o) => "opt:" + o.seq,
    (o) => optimisticBubble(conv, o),
  )}
  ${outboxBubbles(conv.id, pending, "from files")}`;
  return [thread, statusBar];
}

let shownQuestions = { agent: "", ids: new Set<string>() };

/** Tell a screen reader about a question asked while its agent is open. */
function announceQuestions({ id, questions = [] }: Conversation): void {
  const asked = questions.filter((q) => !shownQuestions.ids.has(q.id));
  if (asked.length && shownQuestions.agent === id)
    announce(
      `Waiting for your answer: ${asked.map((q) => q.question).join(" ")}`,
    );
  shownQuestions = { agent: id, ids: new Set(questions.map((q) => q.id)) };
}

export function paint(conv: Conversation): void {
  announceQuestions(conv);
  const thread = rowThreads.get(conv.id);
  showModelResponse(conv.id, thread?.rows ?? [], thread?.sessionKey);
  if (toolDetailConversation && toolDetailConversation !== conv.id) {
    toolDetailStore.closeConversation(toolDetailConversation);
  }
  if (shellSurfaceAgent && shellSurfaceAgent !== conv.id)
    closeShellSurface(false);
  if (agentSurfaceAgent && agentSurfaceAgent !== conv.id)
    closeAgentSurface(false);
  const previousConversation = toolDetailConversation;
  const replacingConversation = left || previousConversation !== conv.id;
  if (!replacingConversation && threadScrolledByReader()) releaseBottomFollow();
  if (replacingConversation) {
    forgetReplyToggles();
    disclosureHold = null;
    saveThreadViewport();
    if (left) modelStep("ViewportHolds", "Return", "thread");
    left = false;
    const saved = savedViewports.get(conv.id);
    viewportHold = saved
      ? { ...saved, conversation: conv.id, revealed: false }
      : null;
    bottomFollowConversation = saved ? null : conv.id;
    // Invariant: A send that opened this conversation (a new agent) keeps
    // its pin; any other pin belongs to the thread being left.
    if (sendPin?.conversation === conv.id && sendPin.held) {
      viewportHold = null;
      bottomFollowConversation = null;
    } else sendPin = null;
    // Invariant: A bottom follow the outgoing thread queued must not land here.
    cancelThreadBottom();
  } else if (
    (bottomFollowConversation ?? conv.id) !== conv.id ||
    (viewportHold?.conversation ?? conv.id) !== conv.id
  ) {
    // Invariant: A draft/empty render clears toolDetailConversation without a
    // thread id; do not carry the old conversation's follow latch into a later
    // visit.
    bottomFollowConversation = null;
    viewportHold = null;
  }
  toolDetailConversation = conv.id;
  prepareLiveReveal(conv, loaded, renderedLogGeneration, thread);
  // Invariant: Mid-jump, neither a captured hold nor being near the bottom
  // may write the offset; either write stops the smooth scroll short.
  const jumping = threadJumping();
  const nearBottom =
    !jumping &&
    scrollEl.scrollHeight - scrollEl.scrollTop - scrollEl.clientHeight <
      BOTTOM_FOLLOW_THRESHOLD_PX;
  if (
    !disclosureHold &&
    !viewportHold &&
    !pinHeld() &&
    !nearBottom &&
    !replacingConversation &&
    bottomFollowConversation === null &&
    !jumping
  ) {
    const saved = captureViewport(scrollEl, [
      ...msgsEl.querySelectorAll<HTMLElement>("[data-row-id]"),
    ]);
    if (saved)
      viewportHold = { ...saved, conversation: conv.id, revealed: true };
  }
  const followBottom =
    !disclosureHold &&
    !viewportHold &&
    !pinHeld() &&
    shouldFollowConversationBottom(
      previousConversation,
      conv.id,
      nearBottom,
      bottomFollowConversation,
    );
  // Invariant: Another paint must not hold above a queued bottom write.
  if (followBottom) bottomFollowConversation = conv.id;
  // Invariant: the thread renders before the status bar, which reads the
  // committed thinking step recorded while building the thread template.
  const [threadT, statusBar] = threadTemplate(conv);
  render(threadT, msgsEl);
  restoreReplyToggles(msgsEl);
  showQuestions(conv.id, conv.questions);
  renderStatusBar(statusBar);
  for (const image of msgsEl.querySelectorAll<HTMLImageElement>("img")) {
    const paused = pausedImages.get(image);
    if (!paused) continue;
    pausedImages.delete(image);
    if (paused.owner === conv.id && !image.hasAttribute("src"))
      image.setAttribute("src", paused.src);
  }
  paintShellSurface(conv);
  paintAgentSurface(conv);
  renderMermaidIn(msgsEl);
  renderMathIn(msgsEl);
  highlightCodeIn(msgsEl);
  recordThreadScroll();
  // A dock switch can hide and restore Chat at the same size within a frame.
  // Start a fresh observation so the visible layout applies this visit's hold.
  if (replacingConversation && !scrollEl.clientHeight && bottomFollowResize) {
    bottomFollowResize.unobserve(msgsEl);
    bottomFollowResize.observe(msgsEl, { box: "content-box" });
  }
  applySendPin();
  if (viewportHold) applyViewportHold();
  else if (followBottom) scrollToBottom();
  updateScrollBtn();
  fillViewport();
  if (!pressing) modelStep("ViewportHolds", "Paint", "thread");
}

// Show a just-sent message, and clear openConvHash so the next read
// re-renders and prunes it against the server view.
export function addOptimisticPending(
  cid: string,
  content: string,
  sinceOffset: number,
  id?: string,
): void {
  recordOptimisticPending(cid, content, sinceOffset, id);
  if (state.currentConv && state.currentConv.id === cid) {
    // Invariant: Rows read before the send response returned may already hold
    // this message; prune against them so it never renders twice.
    reconcile(state.currentConv);
    state.openConvHash = "";
    paint(state.currentConv);
  }
}

export function renderThread(conv: Conversation): void {
  reconcile(conv);
  lastAgentChipKey = `${conv.id}:${activeDescendantCount(state.nodes, conv.id)}`;
  paint(conv);
  conversationPainted(conv.id);
}

// Captures all drawn state: turn identity/open state/summary plus volatile
// draft and pending content/sender, so equal counts cannot mask changes.
export function convHash(conv: Conversation): string {
  // Invariant: Shell elapsed time is visible only in the open details surface;
  // avoid repainting the thread every second while the surface is closed.
  const includeElapsed =
    shellSurfaceOpen() && Boolean(conv.shells?.items.length);
  const shellItems = conv.shells?.items.map((item) =>
    includeElapsed ? item : { ...item, elapsed_seconds: null },
  );
  const cachedContext = (
    state.nodes[conv.id] ?? state.sides.find((node) => node.id === conv.id)
  )?.agent?.context;
  return JSON.stringify([
    conv.thread_generation,
    conv.message_log_generation,
    conv.github_repo_url,
    conv.msg_count,
    rowReadStatus.get(conv.id),
    conv.status,
    conv.active_run,
    conv.running_hooks,
    conv.questions,
    conv.retry_notice,
    ...contextUsageKey(conv),
    cachedContext !== undefined,
    cachedContext,
    rowThreads.get(conv.id)?.instanceId,
    rowThreads.get(conv.id)?.revision,
    conv.pending_actions,
    conv.provider_starting,
    conv.core_reused,
    conv.title,
    conv.muted,
    conv.safety_off,
    conv.safety_off_active,
    conv.safety_unavailable,
    conv.safety_plugin_off,
    conv.shells?.status,
    conv.shells?.agent_title,
    conv.shells?.active_count,
    conv.shells?.background_count,
    conv.shells?.truncated,
    shellItems,
    activeDescendantCount(state.nodes, conv.id),
    state.stopPostInFlightId === conv.id,
    (conv.pending || []).map((m) => [
      m.id,
      m.from,
      m.content,
      m.delivery_state,
      m.uncertain,
      m.error,
    ]),
  ]);
}

// Reset by noteConversationSwitch in chrome.ts: v's toggle-all belongs to the
// conversation it ran in, so a switch starts it over.
export function resetVEye(): void {
  vEyeActive = false;
  vEyeOpened.clear();
}

// Take and clear the tool-detail tracking for renderEmptyAgentList/renderDraft
// in chrome.ts: closing a conversation also closes its detail view.
export function takeToolDetailConversation(): string | null {
  disclosureHold = null;
  const current = toolDetailConversation;
  saveThreadViewport();
  toolDetailConversation = null;
  showQuestions();
  clearStatusBar();
  renderStatusBar(null);
  return current;
}
