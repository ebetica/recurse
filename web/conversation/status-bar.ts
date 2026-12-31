// Composer status and temporary live reasoning above the message box.
import { html, nothing, render, type TemplateResult } from "lit";
import { activeAgentSummary, activeDescendantCount } from "../active-agents.js";
import { inputEl, statusBarEl, statusDetailsEl } from "../dom.js";
import { rowThreads } from "../row-thread-state/index.js";
import { state } from "../state.js";
import { thinkingStore } from "./thinking.js";
import {
  shellSummary,
  shouldShowShellUnavailable,
} from "../thread-render/background-shells.js";
import {
  holdStatusBarTitle,
  statusBarState,
  thinkingSummaryBody,
  type LiveActivityRow,
  type StatusBarTitleState,
} from "../thread-render/tool_activity.js";
import type { Conversation } from "../types.js";
import { thinkingElapsedT } from "./live-elapsed.js";
import { activeShells, agentChipT, shellChipT } from "./shell-surface.js";
import { paint } from "../thread-render/index.js";

let expandedFor: string | undefined;

function statusKey(conv: Conversation) {
  return JSON.stringify([
    conv.id,
    conv.message_log_generation,
    conv.active_run_start,
    conv.status === "running" || conv.status === "interrupting",
  ]);
}

function toggleStatus() {
  const conv = state.currentConv;
  if (!conv) {
    expandedFor = undefined;
    return;
  }
  expandedFor = expandedFor ? undefined : statusKey(conv);
  if (expandedFor) thinkingStore.openCurrentThought();
  paint(conv);
}

window.addEventListener(
  "click",
  (event) => {
    if (
      expandedFor &&
      !event
        .composedPath()
        .includes(statusBarEl.querySelector(".status-bar-label")!)
    )
      toggleStatus();
  },
  true,
);
window.addEventListener(
  "keydown",
  (event) => {
    if (expandedFor && event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      toggleStatus();
    }
  },
  true,
);

function statusBarBoxT(
  conv: Conversation,
  mood: string,
  word: string,
  title = word,
  head: TemplateResult = html`${title}`,
  text = "",
) {
  const key = statusKey(conv);
  const expanded = expandedFor === key;
  const { shellCount } = activeShells(conv);
  const shellLabel = shellSummary(shellCount);
  const agentLabel = activeAgentSummary(
    activeDescendantCount(state.nodes, conv.id),
  );
  return {
    key,
    row: html`<div
      class="working status-bar${mood === "is-overlay" ? " stopping" : ""}"
      role="group"
      aria-label=${title}
    >
      <div class="status-bar-box ${mood}" role="group">
        <button
          class="status-bar-label status-bar-thinking-copy"
          type="button"
          title=${title}
          aria-expanded=${String(expanded)}
          aria-controls="status-details"
          @mousedown=${(event: MouseEvent) => {
            if (document.activeElement === inputEl) event.preventDefault();
          }}
          @click=${toggleStatus}
        >
          <span class="status-bar-thinking-title">${word}</span>
        </button>
        ${shellChipT(conv, shellLabel, paint)}${agentChipT(
          conv,
          agentLabel,
          paint,
        )}
      </div>
    </div>`,
    details: expanded
      ? html`<div class="working status-details">
          <div class="status-bar-head">${head}</div>
          ${text
            ? html`<div
                class="status-bar-thinking-summary"
                tabindex="0"
                role="region"
                aria-label="Status bar thinking"
                .textContent=${text}
              ></div>`
            : nothing}
        </div>`
      : nothing,
  };
}

const titleStates = new Map<string, StatusBarTitleState>();
const TITLE_STATE_LIMIT = 128;
let lastThought:
  | {
      cid: string;
      generation: number | undefined;
      run: Conversation["active_run_start"];
      row: LiveActivityRow;
    }
  | undefined;

function statusBarFor(conv: Conversation) {
  const thread = rowThreads.get(conv.id);
  const latest = thread?.latestThinking;
  const sameRun = latest?.run_start === (conv.active_run_start ?? null);
  const held =
    lastThought?.cid === conv.id &&
    lastThought.generation === conv.message_log_generation &&
    lastThought.run === conv.active_run_start
      ? lastThought.row
      : null;
  const row = sameRun
    ? latest.recovering && held?.thinking_title
      ? held
      : latest.row
    : null;
  return statusBarState(
    thread?.rows ?? [],
    conv.provider_starting == null,
    latest ? row : undefined,
    conv.active_run_start,
  );
}

// Stop overlays and retry notices retain priority over the latest thought.
export function runningStatusBarT(conv: Conversation) {
  const bar = statusBarFor(conv);
  lastThought = bar.thinkingRow && {
    cid: conv.id,
    generation: conv.message_log_generation,
    run: conv.active_run_start,
    row: bar.thinkingRow,
  };
  const retryNotice = conv.retry_notice;
  const stopping =
    conv.status === "interrupting" || state.stopPostInFlightId === conv.id;
  const overlay = stopping ? "Interrupting this turn…" : null;
  const hook = conv.running_hooks?.[0];
  if (!overlay && !retryNotice && hook) {
    const more = (conv.running_hooks?.length ?? 0) - 1;
    const title = `Running hook: ${hook.label}${more ? ` (+${more})` : ""}`;
    return statusBarBoxT(
      conv,
      "",
      title,
      title,
      html`${title}${thinkingElapsedT(Math.max(0, Date.now() - hook.at), false)}`,
    );
  }
  const thinking = thinkingStore.syncStatusBar(
    conv,
    bar.thinkingRow,
    expandedFor === statusKey(conv),
    (text) => thinkingSummaryBody(text, bar.title),
  );
  const title = overlay ?? retryNotice ?? bar.title;
  const shownTitle = (() => {
    if (
      title === "Waiting" ||
      bar.kind !== "thinking" ||
      overlay ||
      retryNotice
    )
      return title;
    const now = typeof performance === "undefined" ? 0 : performance.now();
    const turnKey = bar.key.split("\0", 1)[0] ?? bar.key;
    const previous = titleStates.get(conv.id);
    if (!previous && titleStates.size >= TITLE_STATE_LIMIT) {
      const oldest = titleStates.keys().next().value;
      if (typeof oldest === "string") titleStates.delete(oldest);
    }
    const held = holdStatusBarTitle(previous, turnKey, bar.title, now);
    titleStates.set(conv.id, held.state);
    return held.state.title;
  })();
  const elapsed =
    !overlay && !retryNotice && bar.thinkingElapsedMs !== undefined
      ? thinkingElapsedT(bar.thinkingElapsedMs, shownTitle !== "Thinking")
      : nothing;
  const mood = overlay
    ? "is-overlay"
    : retryNotice
      ? "is-retrying"
      : bar.kind === "thinking"
        ? "is-thinking"
        : "";
  const word =
    mood === "is-thinking" && !["Thinking", "Waiting"].includes(shownTitle)
      ? bar.thinkingActive === false
        ? "Waiting"
        : "Thinking"
      : shownTitle;
  const head = html`<span class="status-bar-thinking-head"
    >${word === shownTitle ? nothing : `${word} ·\u00a0`}<span
      class="status-bar-thinking-title"
      >${shownTitle}</span
    >${elapsed}</span
  >`;
  return statusBarBoxT(
    conv,
    mood,
    word,
    shownTitle,
    head,
    overlay || retryNotice ? "" : (thinking ?? ""),
  );
}

/** Follow new thinking until the reader scrolls away from the bottom. */
export function renderStatusBar(
  bar: ReturnType<typeof statusBarBoxT> | null,
): void {
  const selector = ".status-bar-thinking-summary";
  const previous = statusDetailsEl.querySelector<HTMLElement>(selector);
  const follow =
    !previous ||
    previous.scrollHeight - previous.clientHeight - previous.scrollTop <= 1;
  const previousText = previous?.textContent;
  if (expandedFor !== bar?.key) expandedFor = undefined;
  render(bar?.row ?? nothing, statusBarEl);
  statusBarEl.hidden = !bar;
  render(bar?.details ?? nothing, statusDetailsEl);
  statusDetailsEl.hidden = !bar || bar.details === nothing;
  const summary = statusDetailsEl.querySelector<HTMLElement>(selector);
  if (
    summary &&
    follow &&
    (summary !== previous || summary.textContent !== previousText)
  )
    summary.scrollTop = summary.scrollHeight;
}

export function clearStatusBar(): void {
  lastThought = undefined;
  thinkingStore.clearStatusBar();
}

// Queued input replaces the status bar; failures keep their own retry UI.
export function queuedStatusBarT(conv: Conversation) {
  return statusBarBoxT(conv, "is-queued", "Queued…");
}

export function waitingStatusBarT(conv: Conversation) {
  return statusBarBoxT(conv, "is-waiting", "Waiting…");
}

// Shell loading failures have a text row in the thread, not a chip.
export function shellUnavailableT(
  conv: Conversation,
): TemplateResult | typeof nothing {
  const { shellView, shellCount } = activeShells(conv);
  if (!shouldShowShellUnavailable(shellView?.status, shellCount))
    return nothing;
  return html`<div class="msg system">
    <div class="notice-note" role="status">
      Background shell details are unavailable.
    </div>
  </div>`;
}
