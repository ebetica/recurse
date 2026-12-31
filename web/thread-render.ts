// Thread rendering templates: per-turn activity groups, response footers,
// and message bubbles.
import { enrich } from "./thread-render/reply-html.js";
import { html, nothing, type TemplateResult } from "lit";
import { point } from "../src/shared/extension_points/index.js";
import { SERVER_COMPACTION_MARKER } from "../src/shared/server_compaction_marker.js";
import { keyed } from "lit/directives/keyed.js";
import { resendText } from "./composer/index.js";
import { errorNoteT, refusedNoteT } from "./thread-render/refused.js";
import { unsafeHTML } from "lit/directives/unsafe-html.js";
import { state } from "./state.js";
import { agentLinkUrl } from "./deep-link.js";
import { summaryWithoutRunningCommands } from "./thread-render/turn-summary.js";
import {
  activityCardItems,
  blockSections,
  completedShells,
  expandedTurnGroups,
  foldedReports,
  shellCompletionCount,
  turnGroups,
  type TurnGroupItem,
} from "./thread-render/turn-groups.js";
import {
  anchoredPaint,
  paint,
  namedBubble,
  revealChunk,
  forPlugins,
  personMessage,
  userBubble,
  userBubbleParts,
} from "./thread-render/index.js";
import {
  shouldToggleToolRow,
  toolDetailPanel,
  toolDetailStore,
  toolOpenTimingText,
  toolReviewFailureText,
  toolRowOpen,
} from "./tool_details.js";
import {
  agentAttachmentLayout,
  agentAttachmentView,
} from "./agent-attachments.js";
import { enlargeFileImage, openPathImage, showFileInPane } from "./files.js";
import {
  activityHasUsage,
  activityUsageLabel,
  boundaryUsage,
} from "./thread-render/activity-usage.js";
import {
  ATTACHMENT_DOWNLOAD_ICON,
  ATTACHMENT_FILE_ICON,
  COLLAPSE_ALL_ICON,
  DISCLOSURE_ICON,
  EXPAND_ALL_ICON,
  EYE_ICON,
  HIDE_ICON,
  MESSAGE_ICON,
  TOKENS_ICON,
} from "./icons.js";
import { copyButtonT } from "./conversation/copy-button/index.js";
import { messageCopyScope } from "./conversation/copy.js";
import { openActivityUsageModal, openTurnPromptModal } from "./prompt.js";
import {
  boundaryDisplayedReply,
  boundaryIsLive,
  boundaryOutcomeLabel,
  compactedHeadLabel,
  type ActivityBoundary,
  type ActivityMarker,
  type ActivitySlice,
} from "./thread-render/activity-boundary.js";
import {
  activityBodyText,
  agentMessageHeader,
  isAgentActivityMessage,
  isInternalNoticeOnly,
  isNoticeOnlyAssistant,
  isPlatformInterruption,
  isTurnReply,
  userBodyText,
  toolExpansion,
  codemodeCallBlockReason,
  codemodeHeaderLabel,
  codemodeCallName,
  codemodeCallStatus,
  toolHeader,
  toolRowKey,
  toolSeriesDisclosure,
  toolSeriesSummary,
} from "./thread-render/turn-view.js";
import {
  pendingActionNote,
  threadMarkerText,
} from "./thread-render/thread-markers.js";
import { jumpToCompactionPoint } from "./conversation/navigation.js";
import {
  messageDisclosures,
  messageDisclosureIdentity,
} from "./conversation/message-disclosure.js";
import type {
  AgentAttachment,
  Conversation,
  Message,
  MessageEntry,
  ToolEntry,
} from "./types.js";

import { thinkingT, toolThinkingEntry } from "./conversation/thinking.js";
import {
  activityGroupOpen,
  toggleActivityGroup,
  syncBlockExpanded,
  toggleBlockExpandAll,
  expandedToolSeries,
  toggleToolSeries,
  toolSeriesKey,
} from "./conversation/disclosure.js";
import { renderedLogGeneration } from "./row-thread-state.js";
import {
  liveRevealChunks,
  liveRevealEntry,
  liveRevealFast,
  rowThreads,
} from "./row-thread-state/index.js";

/** The one disclosure caret; app.css turns it down while its toggle is open. */
const disclosureCaret = html`<span class="disclosure-caret" aria-hidden="true"
  >${unsafeHTML(DISCLOSURE_ICON)}</span
>`;
function enrichedFor(m: Pick<Message, "content">): string {
  return enrich(m.content, state.currentConv?.github_repo_url ?? null, true);
}

// A durable point where context changed. It is system activity inside the
// response disclosure; compacted context loads only when that group opens.
function disclosureId(
  kind: string,
  cid: string,
  identity: string | number,
): string {
  return `${kind}-${cid}-${identity}`.replace(/[^a-zA-Z0-9_-]/g, "-");
}

function messageToggle(cid: string, identity: string) {
  return (event?: Event) => {
    messageDisclosures.toggle(cid, identity);
    if (state.currentConv)
      anchoredPaint(
        state.currentConv,
        (event?.currentTarget as HTMLElement | null) ?? null,
      );
  };
}

function foldedMessageHeaderT({
  lead,
  sub,
  open,
  bodyId,
  toggle,
  preview,
}: {
  lead: string;
  sub: string;
  open: boolean;
  bodyId: string;
  toggle: (event?: Event) => void;
  preview?: string;
}): TemplateResult {
  return html`<button
    class="agent-message-row"
    type="button"
    @click=${toggle}
    aria-expanded=${open ? "true" : "false"}
    aria-controls=${bodyId}
  >
    ${disclosureCaret}
    <span class="lead">${lead}</span><span class="sub">${sub}</span>
    ${preview
      ? html`<span class="agent-message-preview">${preview}</span>`
      : nothing}
  </button>`;
}

function shellNoticeLabel(entry: MessageEntry): string {
  return entry.content.replace(
    /^(Background shell finished) · (`.*`) · (.+)$/u,
    "$1 · $3 · $2",
  );
}

function shellNoticeOutputT(entry: MessageEntry) {
  return entry.detail
    ? html`<div class="tool-payload"><pre>${entry.detail}</pre></div>`
    : nothing;
}

function shellCompletionT(notice: ActivityMarker): TemplateResult {
  const entry = notice.turn.system!;
  return html`<div
    class="shell-completion"
    role="note"
    data-message-offset=${entry.offset}
  >
    <div>${shellNoticeLabel(entry)}</div>
    ${shellNoticeOutputT(entry)}
  </div>`;
}

// Text hooks sent to the model ahead of an input, exactly as stored.
function hookContextT(conv: Conversation, entry: MessageEntry): TemplateResult {
  const identity = `hook-context:${renderedLogGeneration}:${entry.offset}`;
  const bodyId = disclosureId("hook-context", conv.id, entry.offset);
  const expanded = messageDisclosures.isOpen(conv.id, identity);
  const label = `${expanded ? "Hide" : "Show"} text ${entry.content.replace(/^Added/u, "added")}`;
  return html`<div
    class="turn-series hook-context"
    role="note"
    data-message-offset=${entry.offset}
  >
    <button
      class="turn-series-toggle"
      type="button"
      title=${label}
      aria-label=${label}
      aria-expanded=${expanded ? "true" : "false"}
      aria-controls=${bodyId}
      @click=${messageToggle(conv.id, identity)}
    >
      <span>${entry.content}</span>
    </button>
    ${expanded
      ? html`<div class="tool-payload" id=${bodyId}>
          <pre>${entry.detail}</pre>
        </div>`
      : nothing}
  </div>`;
}

function markerT(conv: Conversation, entry: MessageEntry): TemplateResult {
  if (entry.marker === "hook-context") return hookContextT(conv, entry);
  if (entry.marker === "shell-notice") {
    const identity = `shell-notice:${renderedLogGeneration}:${entry.offset}`;
    const bodyId = disclosureId("shell-notice", conv.id, entry.offset);
    const expanded = messageDisclosures.isOpen(conv.id, identity);
    const toggle = messageToggle(conv.id, identity);
    const summary = shellNoticeLabel(entry);
    const label = `${expanded ? "Hide" : "Show"} details: ${summary}`;
    return html`<div
      class="turn-series shell-notice"
      role="note"
      data-message-offset=${entry.offset}
    >
      <button
        class="turn-series-toggle"
        type="button"
        title=${label}
        aria-label=${label}
        aria-expanded=${expanded ? "true" : "false"}
        aria-controls=${bodyId}
        @click=${toggle}
      >
        ${disclosureCaret}
        <span>${summary}</span>
      </button>
      ${expanded && entry.detail
        ? html`<div class="turn-series-body" id=${bodyId}>
            ${shellNoticeOutputT(entry)}
          </div>`
        : nothing}
    </div>`;
  }
  const serverCompacted =
    entry.marker === "compact" && entry.content === SERVER_COMPACTION_MARKER;
  if (entry.marker !== "compact" || serverCompacted) {
    return html`<div
      class="thread-marker ${serverCompacted ? "compacted-activity" : ""}"
      role="note"
      data-row-id=${serverCompacted ? entry.id : nothing}
      data-message-offset=${entry.offset}
    >
      <span>
        ${threadMarkerText(entry)}${entry.id &&
        entry.marker === "compaction-notice" &&
        entry.content.startsWith("Context compacted")
          ? html` ·
              <button
                class="compaction-jump-link"
                type="button"
                @click=${() => void jumpToCompactionPoint(conv.id, entry.id!)}
              >
                Jump to first kept message
              </button>`
          : nothing}
      </span>
    </div>`;
  }
  const summary = entry.content;
  // Invariant: The marker's summary has its own disclosure. Opening it never
  // changes any of the surrounding turn's independently controlled activity
  // groups.
  const summaryId = disclosureId(
    "compacted-summary",
    conv.id,
    entry.id || entry.offset,
  );
  const identity = `compact:${renderedLogGeneration}:${messageDisclosureIdentity(entry)}`;
  const summaryOpen = messageDisclosures.isOpen(conv.id, identity);
  const label = compactedHeadLabel(summaryOpen);
  return html`<div
    class="compacted-activity"
    role="note"
    data-row-id=${entry.id ?? nothing}
    data-message-offset=${entry.offset}
  >
    <div class="thread-marker">
      <button
        class="compacted-head"
        type="button"
        title=${label}
        aria-label=${label}
        aria-expanded=${summaryOpen ? "true" : "false"}
        aria-controls=${summaryId}
        @click=${messageToggle(conv.id, identity)}
      >
        ${disclosureCaret}
        <span class="compacted-label"
          >${entry.detail || "Context compacted"}</span
        >
      </button>
    </div>
    ${summaryOpen
      ? html`<div class="disclosure-body" id=${summaryId}>
          ${summary
            ? html`<div class="disclosure-body-head">
                  <span>Conversation summary</span>
                  ${copyButtonT(summary || "", "compacted summary")}
                </div>
                <div class="content">${unsafeHTML(enrich(summary))}</div>`
            : html`<p class="prompt-msg">
                This summary is no longer available.
              </p>`}
        </div>`
      : nothing}
  </div>`;
}

// The same line for something that has NOT happened yet: a compaction or clear
// requested while a turn is running only takes effect once that turn ends.
export function pendingActionT(
  conv: Conversation,
): TemplateResult | typeof nothing {
  const note = pendingActionNote(conv);
  if (!note) return nothing;
  return html`<div class="thread-marker pending" role="status">
    <span>${note}</span>
  </div>`;
}

// User inputs remain plain bubbles. A turn-internal delivery line that
// lost its provenance (backend reminder, lifecycle notice) is stripped here
// so it never reaches a bubble; notice-only rows never arrive — they fold as
// activity through isAgentActivityMessage above.
function userEntryT(
  conv: Conversation,
  entry: MessageEntry,
): TemplateResult | typeof nothing {
  if (isAgentActivityMessage(entry)) return activityMessageT(conv, entry);
  const bubble = personMessage(
    { id: entry.id, content: userBodyText(entry) },
    conv.id,
  );
  return html`<div
    class="msg user"
    data-theme="user-message"
    data-message-offset=${entry.offset}
    data-row-id=${entry.id ?? nothing}
  >
    ${namedBubble(entry.from_name, bubble)}
  </div>`;
}

// Folded batches and individual deliveries share the same sender and disclosure.
export function activityMessageT(
  conv: Conversation,
  input: MessageEntry | MessageEntry[],
  alwaysVisible = false,
  inspectable = true,
  waitingControl?: TemplateResult | typeof nothing,
): TemplateResult | typeof nothing {
  const batch = Array.isArray(input);
  const entries = batch ? input : [input];
  const entry = entries.at(-1)!;
  const platform = isPlatformInterruption(entry);
  const sender = platform ? null : agentMessageHeader(entry, conv, state.nodes);
  const body = activityBodyText(
    batch ? (entries.findLast(isTurnReply) ?? entry) : entry,
  );
  if (!body && !platform && !sender) return nothing;
  const waiting = waitingControl !== undefined;
  const kind = batch ? "report" : waiting ? "pending-agent" : "agent";
  const identity = `${kind}:${renderedLogGeneration}:${messageDisclosureIdentity(entries[0]!)}`;
  const collapsible =
    !alwaysVisible &&
    !entry.error &&
    (platform ||
      sender ||
      isInternalNoticeOnly(entry) ||
      entry.origin === "agent");
  const open = !collapsible || messageDisclosures.isOpen(conv.id, identity);
  const bodyId = disclosureId("agent-message", conv.id, identity);
  const toggle = messageToggle(conv.id, identity);
  const preview = userBubbleParts(body).text.trim().split("\n", 1)[0];
  const lead = platform ? "Platform message" : "Agent activity";
  const sub = waiting
    ? "Waiting…"
    : platform
      ? "system activity"
      : "agent activity";
  const count = entries.length > 1 ? `${entries.length} messages` : "message";
  const header = sender
    ? html`
        <span class="report-sender" title=${sender.relationship}>
          ${unsafeHTML(MESSAGE_ICON)}
          ${sender.available
            ? html`<a
                href=${agentLinkUrl(location.href, sender.senderId, false)}
                >${sender.senderName}</a
              >`
            : html`<span>${sender.senderName}</span>`}
          ${sender.relationship === "removed agent"
            ? html`<small> (removed)</small>`
            : sender.relationship === "App"
              ? html`<small> (App)</small>`
              : nothing}
        </span>
        ${collapsible
          ? html`<button
              class="agent-message-row"
              type="button"
              aria-controls=${bodyId}
              aria-expanded=${open}
              aria-label=${`${open ? "Hide" : "Show"} ${count} from ${sender.senderName}${waiting ? ", waiting" : ""}: ${preview || "View message"}`}
              @click=${toggle}
            >
              <span>${open ? `Hide ${count}` : preview || "View message"}</span>
              ${waiting
                ? html`<small>Waiting…</small>`
                : !open && batch && entries.length > 1
                  ? html`<small>${count}</small>`
                  : nothing}
            </button>`
          : nothing}
      `
    : collapsible
      ? foldedMessageHeaderT({ lead, sub, open, bodyId, toggle, preview })
      : html`<div class="agent-message-inline-head">
          <span class="lead">${lead}</span><span class="sub">${sub}</span>
        </div>`;
  return html`<section
    class="agent-message inline${sender
      ? " worker-report"
      : platform
        ? " platform-interruption"
        : ""}"
    data-message-offset=${batch ? nothing : entry.offset}
    data-row-id=${batch ? nothing : (entry.id ?? nothing)}
  >
    ${header}${waitingControl ?? nothing}
    ${open
      ? html`<div class="report-history" id=${bodyId}>
          ${entries.toReversed().map((message) => {
            const text = activityBodyText(message);
            return text
              ? html`<div class="agent-message-body">
                  <div class="agent-message-content">${userBubble(text)}</div>
                  ${inspectable
                    ? html`<button
                        class="agent-message-inspect"
                        type="button"
                        title="Show message details"
                        aria-label="Show message details"
                        @click=${() =>
                          openTurnPromptModal(conv.id, message.offset)}
                      >
                        ${unsafeHTML(EYE_ICON)}
                      </button>`
                    : nothing}
                </div>`
              : nothing;
          })}
        </div>`
      : userBubble(body, true)}
  </section>`;
}

function activityUserBatchT(
  conv: Conversation,
  entries: MessageEntry[],
  expanded = false,
): TemplateResult {
  return html`${entries.map(
    (entry) =>
      html`${isAgentActivityMessage(entry)
        ? activityMessageT(
            conv,
            entry,
            !expanded && Boolean(conv.parent && entry.from === conv.parent),
            !expanded,
          )
        : userEntryT(conv, entry)}${(entry.hook_context ?? []).map((hook) =>
        hookContextT(conv, hook),
      )}`,
  )}`;
}

const downloadIcon = unsafeHTML(ATTACHMENT_DOWNLOAD_ICON);
const fileIcon = unsafeHTML(ATTACHMENT_FILE_ICON);

function stopAttachmentPreview(event: Event): void {
  event.stopPropagation();
}

function assistantAttachments(
  cid: string,
  items: AgentAttachment[] | undefined,
): TemplateResult | typeof nothing {
  if (!items?.length) return nothing;
  const layout = agentAttachmentLayout(items);
  return html`<div
    class=${`agent-attachments ${layout}`}
    aria-label="Attached files"
  >
    ${items.map((item) => {
      const view = agentAttachmentView(cid, item);
      if (view.kind === "unavailable") {
        return html`<div class="agent-attachment unavailable" role="status">
          <span class="agent-attachment-name">${view.name}</span>
          ${view.size
            ? html`<span class="agent-attachment-size">${view.size}</span>`
            : nothing}
          <span class="agent-attachment-state">${view.state}</span>
        </div>`;
      }
      if (view.kind === "path" && view.previewHref) {
        const { id, path, name } = view;
        return html`<div class="agent-attachment-item image">
          <button
            class="agent-attachment-preview"
            type="button"
            title=${path}
            aria-label=${`Open ${name}`}
            @click=${() => openPathImage(cid, path, name, id)}
          >
            <img
              src=${view.previewHref}
              alt=${name}
              loading="lazy"
              decoding="async"
            /><span class="image-filename" title=${name}>${name}</span>
          </button>
        </div>`;
      }
      if (view.kind === "path") {
        return html`<div class="agent-attachment-item file">
          <a
            class="agent-attachment"
            href=${view.href}
            data-file-path=${view.path}
            data-file-environment=${view.machine}
            data-file-owner=${cid}
            title=${view.path}
            aria-label=${`Open ${view.name}`}
          >
            ${fileIcon}<span class="agent-attachment-name">${view.name}</span>
          </a>
        </div>`;
      }
      if (view.kind === "image") {
        return html`<div class="agent-attachment-item image">
          <button
            class="agent-attachment-preview"
            type="button"
            aria-label=${view.previewLabel}
            @click=${() => enlargeFileImage(cid, view.id)}
          >
            <img
              src=${view.previewHref}
              alt=${view.alt}
              loading="lazy"
              decoding="async"
            />
            <span class="image-filename" title=${view.alt}>${view.alt}</span>
          </button>
          <a
            class="agent-attachment-download-icon"
            href=${view.href}
            download=${view.downloadName}
            data-bytes=${item.size ?? ""}
            aria-label=${view.downloadLabel}
            @click=${stopAttachmentPreview}
          >
            ${downloadIcon}
          </a>
        </div>`;
      }
      return html`<div class="agent-attachment-item file">
        <button
          class="agent-attachment"
          type="button"
          title=${view.name}
          aria-label=${`Open ${view.name} in Files`}
          @click=${() => showFileInPane(cid, view.id)}
        >
          ${fileIcon}
          <span class="agent-attachment-name">${view.name}</span>
          ${view.size
            ? html`<span class="agent-attachment-size">${view.size}</span>`
            : nothing}
        </button>
        <a
          class="agent-attachment-file-download"
          href=${view.href}
          download=${view.downloadName}
          data-bytes=${item.size ?? ""}
          title="Download"
          aria-label=${view.downloadLabel}
          >${downloadIcon}</a
        >
      </div>`;
    })}
  </div>`;
}

// Renders replies without per-reply controls. Usage and stop outcomes live
// exactly once on the response footer, never duplicated across replies.
function assistantT(
  conv: Conversation,
  entry: MessageEntry,
  attachments: AgentAttachment[] | undefined = entry.attachments,
  expanded = false,
  footer: TemplateResult | typeof nothing = nothing,
): TemplateResult {
  if (isNoticeOnlyAssistant(entry)) return noticesT(conv, entry, expanded);
  const full =
    typeof entry.error_detail === "string" && entry.error_detail.trim()
      ? entry.error_detail.trim()
      : typeof entry.error === "string"
        ? entry.error
        : "";
  const copyScope = messageCopyScope(
    conv.id,
    renderedLogGeneration,
    entry.offset,
    `${entry.id || ""}\0${entry.content}`,
  );
  return html`<div
      class="msg assistant"
      data-theme="assistant-message"
      data-copy-scope=${copyScope}
      data-message-offset=${entry.offset}
      data-row-id=${entry.id ?? nothing}
      data-reply-key=${`${renderedLogGeneration}:${entry.thinking_key ?? entry.id ?? entry.offset}`}
    >
      <div class="content">
        ${point("message.reply", (message) =>
          entry === liveRevealEntry && message.content === entry.content
            ? liveRevealChunks.map(
                (chunk, index) =>
                  html`<div
                    class=${liveRevealFast &&
                    index === liveRevealChunks.length - 1
                      ? "reveal-chunk fast"
                      : "reveal-chunk"}
                    ${revealChunk(chunk, conv.github_repo_url ?? null)}
                  ></div>`,
              )
            : keyed(copyScope, unsafeHTML(enrichedFor(message))),
        )(forPlugins(entry), conv.id)}
      </div>
      ${assistantAttachments(conv.id, attachments)}
      ${entry.refused_text !== undefined
        ? refusedNoteT(entry, full, resendText)
        : entry.error
          ? errorNoteT(entry, full)
          : nothing}
      ${point("message.footer", () => footer)(forPlugins(entry), conv.id)}
    </div>
    ${entry.notices?.length ? noticesT(conv, entry, expanded) : nothing}`;
}

// A notice is platform activity, not the agent's own words, so it reads exactly
// like a platform interruption — one folded line that opens on demand — whether
// or not the reply it arrived beside had anything to say.
function noticesT(
  conv: Conversation,
  entry: MessageEntry,
  expanded = false,
): TemplateResult {
  const identity = `notice:${renderedLogGeneration}:${entry.offset}`;
  const bodyId = disclosureId("notices", conv.id, entry.offset);
  const open = expanded || messageDisclosures.isOpen(conv.id, identity);
  const toggle = messageToggle(conv.id, identity);
  return html` <section
    class="agent-message inline platform-interruption notices-only"
    data-theme-protected="safety-notice"
    role="status"
    data-message-offset=${entry.offset}
  >
    ${expanded
      ? html`<div class="agent-message-inline-head">
          <span class="lead">Platform message</span
          ><span class="sub">system activity</span>
        </div>`
      : foldedMessageHeaderT({
          lead: "Platform message",
          sub: "system activity",
          open,
          bodyId,
          toggle,
        })}
    ${open
      ? html`<div class="agent-message-body" id=${bodyId}>
          <div class="agent-message-content">
            ${entry.notices!.map((notice) => html`<div>${notice}</div>`)}
          </div>
        </div>`
      : nothing}
  </section>`;
}

// Opens tools onto lazy payloads or bounded stored whole commands. A row with
// neither remains noninteractive: no control or empty pane.
function toolRowT(
  conv: Conversation,
  entry: ToolEntry,
  modelTimeMs?: number,
): TemplateResult {
  const view = toolHeader(entry);
  const open = toolRowOpen(conv.id, entry);
  const repaint = () => {
    if (state.currentConv) paint(state.currentConv);
  };
  const block =
    rowThreads.get(conv.id)?.rows.find((row) => row.id === entry.call_id) ??
    null;
  const expansion = toolExpansion({ ...entry, artifact_id: undefined }, block);
  const openTiming = toolOpenTimingText(entry.timing, modelTimeMs);
  const scriptLabel =
    entry.name === "codemode"
      ? codemodeHeaderLabel(expansion.calls ?? [])
      : null;
  if (scriptLabel) {
    view.label = scriptLabel;
    view.detail = "";
  }
  const inlineKey = `${conv.id}:${toolRowKey(entry)}`;
  const hasInline = Boolean(
    expansion.args ||
    expansion.ranArgs ||
    expansion.hookEnv ||
    expansion.output ||
    expansion.calls,
  );
  const expanded = entry.artifact_id
    ? open
    : toolDetailStore.isInlineOpen(inlineKey);
  const detail =
    open && entry.artifact_id
      ? toolReviewFailureText(
          toolDetailStore.get(conv.id, entry.artifact_id)?.artifact,
        )
      : "";
  const inlineNote = ["read", "edit", "write"].includes(entry.stat?.kind || "");
  const expandable = hasInline || Boolean(entry.artifact_id);
  const toggle = () => {
    if (entry.artifact_id)
      toolDetailStore.toggle(conv.id, entry.artifact_id, repaint);
    else if (hasInline) toolDetailStore.toggleInline(inlineKey, repaint);
  };
  // Invariant: Selecting the revealed command must not collapse it: only an
  // unselected click outside a control toggles.
  const activate = (event: MouseEvent) => {
    const selection = window.getSelection()?.toString() || "";
    const target = event.target as Element | null;
    if (shouldToggleToolRow(selection, Boolean(target?.closest("a,button"))))
      toggle();
  };
  const keyActivate = (event: KeyboardEvent) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      toggle();
    }
  };
  if (view.truncated) {
    return html`<div
      class="turn-tool truncated"
      role="note"
      data-message-offset=${entry.offset}
    >
      ${view.note}
    </div>`;
  }
  return html`<div
    class="turn-tool${view.stale ? " stale" : ""}"
    data-message-offset=${entry.offset}
  >
    <div
      class="turn-tool-head"
      role=${expandable ? "button" : nothing}
      tabindex=${expandable ? "0" : nothing}
      aria-expanded=${expandable ? (expanded ? "true" : "false") : nothing}
      @click=${activate}
      @keydown=${keyActivate}
    >
      <span class="turn-tool-dot" aria-hidden="true"></span>
      <span class="turn-tool-name">${view.label}</span>
      ${view.detail
        ? html`<span
            class="turn-tool-detail"
            title=${view.detailTitle ?? view.detail}
            aria-label=${view.detailTitle ?? view.detail}
            >${view.detail}</span
          >`
        : nothing}
      ${inlineNote && view.note
        ? html`<span class="turn-tool-stat">${view.note}</span>`
        : nothing}
    </div>
    ${!inlineNote && view.note
      ? html`<div class="turn-tool-note">${view.note}</div>`
      : nothing}
    ${entry.artifact_id && !hasInline
      ? toolDetailPanel(conv.id, entry, repaint, modelTimeMs)
      : nothing}
    ${expanded && hasInline
      ? html`<div
          class="tool-detail-body"
          role="region"
          aria-label="Full tool detail"
        >
          ${openTiming
            ? html`<div
                class="tool-detail-timing"
                role="note"
                title=${openTiming}
                aria-label=${openTiming}
              >
                ${openTiming}
              </div>`
            : nothing}
          ${expansion.args
            ? html`<section
                class="tool-payload"
                aria-label=${entry.input_full
                  ? "Full command"
                  : "Full arguments"}
              >
                <pre>${expansion.args}</pre>
              </section>`
            : nothing}
          ${expansion.ranArgs
            ? html`<section
                class="tool-payload"
                aria-label="Ran as changed by a hook"
              >
                <div class="tool-ran-label">Ran as changed by a hook</div>
                <pre>${expansion.ranArgs}</pre>
              </section>`
            : nothing}
          ${expansion.hookEnv
            ? html`<section
                class="tool-payload"
                aria-label="Environment changed by a hook"
              >
                <div class="tool-ran-label">Environment changed by a hook</div>
                <pre>${expansion.hookEnv}</pre>
              </section>`
            : nothing}
          ${expansion.calls
            ? html`<ol
                class="tool-calls codemode-calls"
                aria-label="Nested calls"
              >
                ${expansion.calls.map((call) => {
                  if (call.omitted)
                    return html`<li class="tool-call">
                      <div class="tc-call-head tool-note">
                        ${call.omitted} more calls not shown
                      </div>
                    </li>`;
                  const blocked = codemodeCallBlockReason(call);
                  const note = blocked ?? call.error;
                  return html`<li
                    class="tool-call${blocked !== null ? " blocked" : ""}"
                    data-theme-protected=${blocked !== null
                      ? "safety-denial"
                      : nothing}
                  >
                    <div class="tc-call-head">
                      <span class="tc-name"
                        >${codemodeCallName(call.name)}</span
                      >
                      <span class="tc-input">${call.args}</span>
                      <span class="turn-tool-stat"
                        >${codemodeCallStatus(call)}</span
                      >
                    </div>
                    ${note
                      ? html`<div class="tc-call-note">${note}</div>`
                      : nothing}
                  </li>`;
                })}
              </ol>`
            : nothing}
          ${expansion.output || detail
            ? html`<section class="tool-payload" aria-label="Output">
                <pre>
${[expansion.output, detail].filter(Boolean).join("\n")}</pre
                >
                ${expansion.outputTruncated
                  ? html`<div class="tool-note">
                      Output truncated to the served bound.
                    </div>`
                  : nothing}
              </section>`
            : nothing}
        </div>`
      : nothing}
  </div>`;
}

function toolRowsT(conv: Conversation, slice: ActivitySlice): TemplateResult {
  return html`${slice.segment.tools.map(
    (entry) =>
      html`${thinkingT(conv, toolThinkingEntry(slice, entry))}${point(
        "message.tool",
        (tool) => toolRowT(conv, tool as ToolEntry, entry.model_time_ms),
      )(entry, conv.id)}`,
  )}`;
}

function seriesIsOpen(
  conv: Conversation,
  boundary: ActivityBoundary,
  slice: ActivitySlice,
  seriesId: string | number = slice.segmentIndex,
): boolean {
  const summary = toolSeriesSummary(slice.segment);
  if (!summary) return false;
  return expandedToolSeries.has(
    toolSeriesKey(conv.id, boundary, slice.turn.turn_id, seriesId),
  );
}

function closedSeriesThinkingT(
  conv: Conversation,
  slice: ActivitySlice,
): TemplateResult | typeof nothing {
  const tool =
    slice.segment.tools.findLast(
      (entry) => entry.offset >= 0 && entry.thinking?.trim(),
    ) ??
    slice.segment.tools.findLast(
      (entry) => entry.offset >= 0 && entry.has_thinking,
    );
  return tool ? thinkingT(conv, toolThinkingEntry(slice, tool)) : nothing;
}

function toolSeriesT(
  conv: Conversation,
  boundary: ActivityBoundary,
  {
    slice,
    noticesBefore = [],
    noticesAfter = [],
  }: Extract<TurnGroupItem, { kind: "tools" }>,
  runningOwner?: ActivitySlice | null,
): TemplateResult | typeof nothing {
  const commands = toolSeriesSummary(slice.segment);
  if (!commands) return nothing;
  const completions = [...noticesBefore, ...noticesAfter].reduce(
    (total, notice) => total + completedShells(notice),
    0,
  );
  const summary = completions
    ? `${commands}, ${shellCompletionCount(completions)}`
    : commands;
  const seriesId = slice.segmentIndex;
  if (
    !slice.segment.tools.length &&
    slice.turn.open &&
    slice.segmentIndex === slice.turn.segments.length - 1
  )
    return nothing;
  if (!slice.segment.tools.length)
    return html` <div class="turn-series-summary" role="note">
      <span>${summary} · details unavailable</span>
    </div>`;
  // Invariant: A running series updates its summary in place and carries
  // text only; the status bar shows the turn's state.
  const key = toolSeriesKey(conv.id, boundary, slice.turn.turn_id, seriesId);
  const disclosure = toolSeriesDisclosure(summary, expandedToolSeries.has(key));
  const { open, ariaLabel: label } = disclosure;
  const visibleLabel =
    runningOwner !== undefined && runningOwner !== slice
      ? summaryWithoutRunningCommands(disclosure.visibleLabel)
      : disclosure.visibleLabel;
  const ariaLabel = visibleLabel
    ? label
    : open
      ? "Hide command details"
      : "Show command details";
  const bodyId = disclosureId(
    "tool-series",
    conv.id,
    `${renderedLogGeneration}-${boundary.key}-${slice.turn.turn_id}-${seriesId}`,
  );
  // Invariant: The toggle and rows render while streaming exactly as when
  // settled — only the footer summary text stays hidden — so in-flight calls
  // stay expandable and inspectable in the transcript.
  return html`<div class="turn-series">
    <button
      class="turn-series-toggle"
      type="button"
      title=${label}
      aria-label=${ariaLabel}
      aria-expanded=${open ? "true" : "false"}
      aria-controls=${bodyId}
      @click=${(event: Event) =>
        toggleToolSeries(
          conv.id,
          boundary,
          slice,
          seriesId,
          event.currentTarget as HTMLElement,
        )}
    >
      ${disclosureCaret}
      <span>${visibleLabel || "Command details"}</span>
    </button>
    ${open
      ? html`<div class="turn-series-body" id=${bodyId}>
          ${noticesBefore.map(shellCompletionT)}${toolRowsT(
            conv,
            slice,
          )}${noticesAfter.map(shellCompletionT)}
        </div>`
      : nothing}
  </div>`;
}

/** Reuse sanitized reply images while keeping activity prose folded. */
function foldedReplyImagesT(items: readonly TurnGroupItem[]): TemplateResult {
  return html`${items.map((item): TemplateResult | typeof nothing => {
    if (item.kind === "group") return foldedReplyImagesT(item.items);
    if (item.kind === "turn")
      return foldedReplyImagesT(
        turnGroups(item.boundary, null, true).filter(
          (part) =>
            part.kind !== "assistant" || part.entry !== item.visibleReply,
        ),
      );
    if (item.kind !== "assistant") return nothing;
    const template = document.createElement("template");
    template.innerHTML = enrichedFor(item.entry);
    const images = [...template.content.querySelectorAll("img")];
    return images.length
      ? html`<div class="msg assistant" data-theme="assistant-message">
          <div class="content">
            ${images.map((image) =>
              unsafeHTML((image.closest(".thread-image") ?? image).outerHTML),
            )}
          </div>
        </div>`
      : nothing;
  })}`;
}

function turnGroupItemsT(
  conv: Conversation,
  boundary: ActivityBoundary,
  items: readonly TurnGroupItem[],
  expanded = false,
  runningOwner?: ActivitySlice | null,
  footerReply: MessageEntry | null = null,
  footer: TemplateResult | typeof nothing = nothing,
): TemplateResult {
  const rows = expanded ? activityCardItems(items) : items;
  return html`${rows.map((item) => {
    switch (item.kind) {
      case "turn":
        if (expanded && item.visibleReply)
          return turnGroupItemsT(
            conv,
            boundary,
            expandedTurnGroups(item.boundary, conv.parent ?? null).filter(
              (part) =>
                part.kind !== "assistant" || part.entry !== item.visibleReply,
            ),
            true,
          );
        return activityBoundaryT(conv, item.boundary, {
          current: false,
          replyOnly: Boolean(item.previewOf),
          insideChunk: true,
          expanded,
          inheritedFooter: item.previewOf ? footer : nothing,
        });
      case "users":
        return activityUserBatchT(conv, item.entries, expanded);
      case "tools":
        return html`${!seriesIsOpen(
          conv,
          boundary,
          item.slice,
          item.slice.segmentIndex,
        )
          ? closedSeriesThinkingT(conv, item.slice)
          : nothing}${toolSeriesT(conv, boundary, item, runningOwner)}`;
      case "thought":
        return thinkingT(conv, item.entry);
      case "assistant":
        return assistantT(
          conv,
          item.entry,
          item.entry.attachments,
          false,
          item.entry === footerReply ? footer : nothing,
        );
      case "attachments":
        return assistantAttachments(conv.id, item.items);
      case "marker":
        return item.turn.system?.marker === "compact"
          ? nothing
          : markerT(conv, item.turn.system!);
      case "group": {
        if (expanded)
          return turnGroupItemsT(
            conv,
            boundary,
            item.items,
            true,
            runningOwner,
          );
        const open = activityGroupOpen(conv.id, boundary, item);
        const body = item.body ?? item.items;
        const runningSlices = body.flatMap((part) =>
          part.kind === "tools" &&
          /\b(?:Running|Preparing)\b/i.test(
            toolSeriesSummary(part.slice.segment),
          )
            ? [part.slice]
            : [],
        );
        const owner =
          open &&
          runningSlices.length === 1 &&
          seriesIsOpen(
            conv,
            boundary,
            runningSlices[0]!,
            runningSlices[0]!.segmentIndex,
          )
            ? runningSlices[0]!
            : null;
        const line = owner
          ? summaryWithoutRunningCommands(item.line)
          : item.line;
        const bodyId = disclosureId(
          "activity-group",
          conv.id,
          `${renderedLogGeneration}-${boundary.key}-${item.key}`,
        );
        const toggle = (event: Event) =>
          toggleActivityGroup(
            conv.id,
            boundary,
            item,
            (event.currentTarget as HTMLElement)
              .closest<HTMLElement>(".activity-group")!
              .querySelector<HTMLElement>(".activity-group-summary") ??
              (event.currentTarget as HTMLElement),
          );
        const hide = html`<button
          class="activity-group-hide"
          type="button"
          @click=${toggle}
          title="Hide activity"
          aria-label="Hide activity"
        >
          ${unsafeHTML(HIDE_ICON)}
        </button>`;
        // Invariant: Visible replies between the turn's hidden items keep their
        // place and width: before the row when closed; open, they separate
        // tinted parts of the body, so the body reads in entry order.
        const shown = item.shown ?? [];
        const split = body.some((part) => shown.includes(part));
        const parts: TemplateResult[] = [];
        let run: TurnGroupItem[] = [];
        let hidePlaced = false;
        const endRun = () => {
          if (run.length)
            parts.push(
              html`<div class="activity-group-part activity-card">
                ${hidePlaced ? nothing : ((hidePlaced = true), hide)}
                ${turnGroupItemsT(conv, boundary, run, true, owner)}
              </div>`,
            );
          run = [];
        };
        for (const part of open && split ? body : []) {
          if (!shown.includes(part)) run.push(part);
          else {
            endRun();
            parts.push(turnGroupItemsT(conv, boundary, [part]));
          }
        }
        endRun();
        const row =
          line || open
            ? html`<div
                class="activity-group${open ? " open" : ""}"
                data-group=${item.key}
              >
                ${open
                  ? html`<div
                      class="activity-group-body ${split
                        ? "split"
                        : "activity-card"}"
                      id=${bodyId}
                    >
                      ${split
                        ? parts
                        : html`${hide}${turnGroupItemsT(
                            conv,
                            boundary,
                            body,
                            true,
                            owner,
                          )}`}
                    </div>`
                  : nothing}
                ${line
                  ? html`<div class="activity-group-summary">
                      <button
                        class="activity-group-toggle"
                        type="button"
                        aria-controls=${bodyId}
                        aria-expanded=${open ? "true" : "false"}
                        @click=${toggle}
                      >
                        <span class="turn-summary"
                          >${line.slice(0, line.lastIndexOf(" ") + 1)}<span
                            class="turn-tail"
                            >${line.slice(line.lastIndexOf(" ") + 1)}</span
                          ></span
                        >
                      </button>
                    </div>`
                  : nothing}
              </div>`
            : nothing;
        const reports = open ? [] : foldedReports(item, conv.parent ?? null);
        // Invariant: One template either way, so the row's buttons keep focus
        // on toggle.
        return html`${open
          ? nothing
          : html`${turnGroupItemsT(conv, boundary, shown)}${reports.length
              ? html`<div class="worker-reports">
                  ${reports.map((entries) =>
                    activityMessageT(conv, entries, false, false),
                  )}
                </div>`
              : nothing}${foldedReplyImagesT(item.items)}`}${row}`;
      }
    }
  })}`;
}

export function activityBoundaryT(
  conv: Conversation,
  boundary: ActivityBoundary,
  {
    current,
    replyOnly = false,
    insideChunk = false,
    expanded = false,
    inheritedFooter = nothing,
  }: {
    current: boolean;
    replyOnly?: boolean;
    insideChunk?: boolean;
    expanded?: boolean;
    inheritedFooter?: TemplateResult | typeof nothing;
  },
): TemplateResult {
  const compactionPoint = boundary.items.find(
    (item) => item.kind === "marker" && item.turn.system?.marker === "compact",
  );
  const bodyId = disclosureId(
    "response-activity",
    conv.id,
    `${renderedLogGeneration}-${boundary.key}`,
  );
  const running = boundaryIsLive(boundary);
  const usage = boundaryUsage(boundary);
  const usageLabel = activityUsageLabel(usage);
  const reply = boundaryDisplayedReply(boundary);
  const outcome = boundaryOutcomeLabel(boundary);
  const aggregateUsage = activityHasUsage(usage);
  const aggregateUsageLabel = usageLabel
    ? `View activity token usage: ${usageLabel}`
    : "View activity token usage";
  const projected = replyOnly
    ? reply
      ? [{ kind: "assistant" as const, entry: reply }]
      : []
    : expanded
      ? expandedTurnGroups(boundary, conv.parent ?? null)
      : turnGroups(boundary, conv.parent ?? null);
  // Invariant: Controls follow the latest visible reply, above the status bar.
  // Usage and outcomes appear only when the block settles.
  const sections = blockSections(boundary, conv.parent ?? null);
  const minimized =
    projected.some((item) => item.kind === "group") ||
    sections.series.length + sections.messages.length > 0;
  const showFooter =
    !insideChunk && Boolean(running || outcome || aggregateUsage || minimized);
  const allOpen = showFooter && syncBlockExpanded(conv.id, boundary);
  const expandLabel = allOpen ? "Collapse all" : "Expand all";
  const input = sections.inputs[0];
  const foldedAgentResponse =
    !boundary.failOpen &&
    !boundary.userAnchored &&
    boundary.leadingAgentMessage &&
    boundary.leadingAgentMessage.from !== conv.parent &&
    !isPlatformInterruption(boundary.leadingAgentMessage);
  const footer =
    inheritedFooter !== nothing
      ? inheritedFooter
      : showFooter
        ? html`<div class="turn-foot">
            ${!running && outcome
              ? html`<span
                  class="turn-outcome${outcome === "Failed" ? " error" : ""}"
                  role="status"
                  >${outcome}</span
                >`
              : nothing}
            <div class="turn-foot-actions">
              ${!running && aggregateUsage
                ? html`<button
                    class="turn-tokens activity-usage"
                    type="button"
                    title=${aggregateUsageLabel}
                    aria-label=${aggregateUsageLabel}
                    @click=${() =>
                      openActivityUsageModal(
                        conv.id,
                        usage,
                        conv.model,
                        input === undefined
                          ? undefined
                          : () => openTurnPromptModal(conv.id, input),
                        boundary.slices.flatMap(
                          (slice) =>
                            slice.segment.assistant?.model_responses ?? [],
                        ),
                      )}
                  >
                    ${unsafeHTML(TOKENS_ICON)}
                  </button>`
                : nothing}
              ${running || minimized
                ? html`<button
                    class="turn-expand${allOpen ? " on" : ""}"
                    type="button"
                    title=${expandLabel}
                    aria-label=${expandLabel}
                    aria-expanded=${allOpen ? "true" : "false"}
                    ?disabled=${!minimized}
                    @click=${(event: Event) =>
                      toggleBlockExpandAll(
                        conv.id,
                        boundary,
                        event.currentTarget as HTMLElement,
                      )}
                  >
                    ${unsafeHTML(allOpen ? COLLAPSE_ALL_ICON : EXPAND_ALL_ICON)}
                  </button>`
                : nothing}
            </div>
          </div>`
        : nothing;
  const footerReply = projected.findLast(
    (item) =>
      (item.kind === "assistant" && !isNoticeOnlyAssistant(item.entry)) ||
      (item.kind === "turn" && item.previewOf),
  );
  return html`<section
    class="activity-boundary turn${current
      ? " current"
      : ""}${foldedAgentResponse
      ? " folded-agent-response"
      : ""}${boundary.wakeTurns ? " wake-chunk" : ""}${insideChunk
      ? " chunk-turn"
      : ""}${replyOnly ? " chunk-preview" : ""}${!running &&
    footerReply?.kind === "assistant" &&
    footerReply.entry.refused_text !== undefined
      ? " refused"
      : ""}"
  >
    <div
      class="activity-body${expanded && insideChunk ? " activity-card" : ""}"
      id=${bodyId}
    >
      ${boundary.slices.some((slice) => slice.turn.partial)
        ? html`<div class="turn-note" role="note">
            Earlier parts of this response are not loaded. Scroll up to load
            more.
          </div>`
        : nothing}
      ${turnGroupItemsT(
        conv,
        boundary,
        insideChunk
          ? projected.filter(
              (item) => !(item.kind === "thought" && item.entry.live_thinking),
            )
          : projected,
        expanded,
        undefined,
        footerReply?.kind === "assistant" ? footerReply.entry : null,
        footer,
      )}
      ${!footerReply ? footer : nothing}
    </div>
    ${compactionPoint ? markerT(conv, compactionPoint.turn.system!) : nothing}
  </section>`;
}
