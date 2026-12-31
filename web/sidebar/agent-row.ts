// Markup for one agent row: state ring, title, badges and chips, row actions,
// last activity and the draft placeholder. The agent list and the
// active-agent dialog share it; click behaviour is passed in.
import { html, nothing, type TemplateResult } from "lit";
import { point } from "../../src/shared/extension_points/index.js";
import { html as staticHtml, unsafeStatic } from "lit/static-html.js";
import { styleMap } from "lit/directives/style-map.js";
import { unsafeHTML } from "lit/directives/unsafe-html.js";
import { isTakenOver } from "../active-agents.js";
import { environmentRowChip } from "../environments.js";
import {
  presentAgentState,
  queuedDescription,
  QUESTION_DESCRIPTION,
  queuedLabel,
} from "../agent-status.js";
import { parseConversationId } from "../backends/conversation-id/index.js";
import { MESSAGE_ICON, SAFETY_OFF_ICON, TAKEN_OVER_ICON } from "../icons.js";
import { can } from "../access.js";
import { state } from "../state.js";
import type { TreeRelationship } from "../tree_projection.js";
import type { TreeNode } from "../types.js";
import { kidsBadge, relTime } from "../util.js";
import { renderAgentList } from "./focus.js";
import { rowButtons, sectionHeader } from "./sections.js";
import { shownTags } from "./tag-state.js";
import type { TreeEntry } from "./visible-tree.js";

export interface TreeRowHandlers {
  armed: boolean;
  click: (id: string) => void;
  dblclick: (id: string) => void;
  draftClick: () => void;
}
interface DialogRowHandlers {
  open: (event: Event, id: string) => void;
}

const INDENT = 10;
const MAX_VISUAL_DEPTH = 6;
const RELATIONSHIP_DESCRIPTION: Record<TreeRelationship, string> = {
  current: "Current conversation",
  ancestor: "Top-level agent",
  parent: "Parent conversation",
  sibling: "Sibling agent",
  child: "Child agent",
};

const TAKEN_OVER_TAG = html`<span
  class="takeover-tag"
  aria-hidden="true"
  title="Taken over by the user"
  >${unsafeHTML(TAKEN_OVER_ICON)}</span
>`;
const SAFETY_OFF_TAG = html`<span
  class="safety-off-tag"
  data-theme-protected="safety-warning"
  role="img"
  title="DANGEROUSLY SKIPPING PERMISSIONS — per-action safety review off"
  aria-label="Dangerously skipping permissions: per-action safety review off"
  >${unsafeHTML(SAFETY_OFF_ICON)}</span
>`;
// One row: the not-yet-created draft placeholder, or a real agent node.
export function agentRowT(
  e: TreeEntry,
  handlers: TreeRowHandlers | DialogRowHandlers,
): TemplateResult {
  const open = "open" in handlers ? handlers.open : undefined;
  const tree = "open" in handlers ? undefined : handlers;
  if (e.header) return sectionHeader(e.header, renderAgentList);
  const visualDepth = Math.min(e.depth, MAX_VISUAL_DEPTH);
  const indentPx = 8 + visualDepth * INDENT;
  const pad = styleMap(
    visualDepth || e.sectionDepth
      ? {
          paddingInlineStart: `min(calc(${indentPx}px + ${e.sectionDepth ? "var(--space-3)" : "0px"}), 18vw)`,
        }
      : {},
  );
  if (e.draftRow) {
    return html`<div
      class="agent cursor draft-row"
      data-theme="sidebar-row"
      style=${pad}
      role="treeitem"
      aria-label="New agent draft"
      @click=${() => tree?.draftClick()}
    >
      <div class="row1">
        <span
          class="agent-state draft"
          role="img"
          aria-label="Draft agent"
          title="Draft agent"
          ><span class="state-mark" aria-hidden="true"></span
        ></span>
        <span class="title">New agent</span>
      </div>
    </div>`;
  }
  const n = e.n!;
  const takenOver = isTakenOver(n);
  const agentState = presentAgentState(
    n.error && n.status === "idle" ? "error" : n.status,
    n.restart_parked,
    takenOver,
    state.pendingStops[n.id] === true,
  );
  // Invariant: Idle take-over already owns the yellow status ring. Other states
  // keep their activity marker and get this independent tag instead.
  const showTakeoverTag = takenOver && agentState.key !== "taken-over";
  const cls =
    "agent" +
    (n.id === state.selectedId ? " selected" : "") +
    (!open && n.id === state.cursorId ? " cursor" : "") +
    (!open && tree?.armed && n.id === state.cursorId ? " armed" : "");
  const onClick = () => tree?.click(n.id);
  const onDbl = () => tree?.dblclick(n.id);
  // Invariant: data-id lets inline rename, swipe, and drag find this row. The
  // title is an interpolated text child (never innerHTML), so lit escapes it.
  const tag = unsafeStatic(open ? "button" : "div");
  return staticHtml`<${tag}
    class=${cls}
    data-theme="sidebar-row"
    type=${open ? "button" : nothing}
    style=${pad}
    data-id=${n.id}
    data-agent-id=${open ? n.id : nothing}
    role=${open ? nothing : "treeitem"}
    draggable=${
      open || parseConversationId(n.id).label || !can("operate")
        ? nothing
        : "true"
    }
    aria-selected=${open ? nothing : n.id === state.cursorId ? "true" : "false"}
    aria-current=${n.id === state.selectedId ? "page" : nothing}
    aria-level=${open ? nothing : e.depth + 1}
    aria-expanded=${!open && e.hasChildren ? String(!e.collapsed) : nothing}
    aria-description=${
      e.relationship ? RELATIONSHIP_DESCRIPTION[e.relationship] : nothing
    }
    tabindex=${open || n.id === state.cursorId ? 0 : -1}
    @click=${open ? (event: Event) => open(event, n.id) : onClick}
    @dblclick=${open ? nothing : onDbl}
  >
    <div class="row1">
      ${point(
        "sidebar.row",
        (n) => html`
          <span
            class="agent-state ${agentState.key}"
            role="img"
            aria-label=${agentState.description}
            title=${agentState.description}
          >
            <span class="state-mark" aria-hidden="true"></span>
          </span>
          ${n.safety_off ? SAFETY_OFF_TAG : nothing}
          <span class="title">${n.title}</span>
          ${environmentRowChip(n.machine)}
          ${n.children
            ? html`<span
                class="badge accent kids"
                title=${`${n.children} subagent${n.children > 1 ? "s" : ""}`}
                >${unsafeHTML(kidsBadge(n.children))}</span
              >`
            : nothing}
          ${Object.keys(shownTags(n.id, Date.now() / 1000))
            .filter((name) => !["pinned", "snoozed", "archived"].includes(name))
            .map(
              (name) =>
                html`<span class="badge" title=${`Tag: ${name}`}
                  >${name}</span
                >`,
            )}
          ${showTakeoverTag ? TAKEN_OVER_TAG : nothing}
          ${n.queued
            ? html`<span
                class="badge warn queue-badge"
                role="img"
                aria-label=${queuedDescription(n.queued)}
                title=${queuedDescription(n.queued)}
              >
                <span aria-hidden="true">${queuedLabel(n.queued)}</span>
                ${unsafeHTML(MESSAGE_ICON)}
              </span>`
            : nothing}
          ${n.question
            ? html`<span
                class="badge warn"
                role="img"
                aria-label=${QUESTION_DESCRIPTION}
                title=${QUESTION_DESCRIPTION}
                ><span aria-hidden="true">?</span></span
              >`
            : nothing}
          ${e.actions
            ? rowButtons(e.actions, n.id, n.title, n.id === state.cursorId)
            : nothing}
          <span class="time" title="Last activity ${relTime(n.updated)}">
            <span class="time-label">${relTime(n.updated)}</span>
            ${n.unread
              ? html`<span
                  class="agent-unread"
                  role="img"
                  aria-label=${`${n.title} — new reply, not yet viewed`}
                  title="New reply, not yet viewed"
                ></span>`
              : nothing}
          </span>
        `,
      )(n)}
    </div>
  </${tag}>`;
}

/** Sidebar rows reused by the active-agent dialog, without tree gestures. */
export function activeAgentRowT(
  node: TreeNode,
  depth: number,
  open: (event: Event, id: string) => void,
): TemplateResult {
  return agentRowT({ n: node, depth }, { open });
}
