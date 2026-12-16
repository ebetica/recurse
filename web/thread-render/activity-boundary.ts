// Projects trusted input boundaries; agent/platform turns stay separate. Only
// the live segment defers its reply; all other replies remain visible.
// Expansion restores tools and agent-message bodies in transcript order.
import {
  isAgentActivityMessage,
  isAgentMessage,
  isNoticeOnlyAssistant,
  isPlatformInterruption,
  turnOutcomeLabel,
  visibleAssistant,
} from "./turn-view.js";
import type { MessageEntry, Turn, TurnSegment } from "../types.js";

export interface ActivitySlice {
  kind: "slice";
  turn: Turn;
  segment: TurnSegment;
  segmentIndex: number;
  assistantVisible: boolean;
}

export interface ActivityBoundary {
  kind: "boundary";
  key: string;
  items: (ActivitySlice | ActivityMarker)[];
  slices: ActivitySlice[];
  // Completed totals belong only to the last boundary slicing a steered turn.
  usageTurns: Turn[];
  usagePartial: boolean;
  operatorAnchored: boolean;
  leadingAgentMessage: MessageEntry | null;
  failOpen: boolean;
  // Compaction-range disclosure keys; resolved by the disclosure module.
  compactionRangeKeys?: readonly string[];
  // Original per-turn boundaries inside a fixed wake-up chunk.
  wakeTurns?: ActivityBoundary[];
}

export interface ActivityMarker {
  kind: "marker";
  key: string;
  turn: Turn;
}

type ActivityBlock = ActivityBoundary;

function entryIdentity(entry: MessageEntry): string {
  return entry.id ? `id:${entry.id}` : `offset:${entry.offset}`;
}

function isBoundaryHeaderMessage(entry: MessageEntry): boolean {
  return isAgentMessage(entry) || isPlatformInterruption(entry);
}

function boundaryKey(
  turn: Turn,
  segmentIndex: number,
  operator: MessageEntry | undefined,
): string {
  return operator
    ? `operator:${entryIdentity(operator)}`
    : `activity:${turn.turn_id}:${segmentIndex}`;
}

// Generation-scoped boundary identity survives streaming and settle. Only a new
// operator input or activity turn starts folded.
export function boundaryDisclosureKey(
  conversationId: string,
  generation: number,
  boundary: ActivityBoundary,
): string {
  return `${conversationId}:${generation}:${boundary.key}`;
}

function activityBlocks(
  turns: readonly Turn[],
  liveReplyTurnId: string | null = null,
  liveReplySegmentIndex: number | null = null,
): ActivityBlock[] {
  const blocks: ActivityBlock[] = [];
  let boundary: ActivityBoundary | null = null;

  const closeBoundary = () => {
    if (!boundary) return;
    blocks.push(boundary);
    boundary = null;
  };

  for (const turn of turns) {
    // Invariant: Agent/platform wakes are separate responses even when they
    // arrive after an operator response. Keep mixed turns (which contain an
    // operator segment) on the existing operator path; Pi treats those as one
    // turn.
    const turnHasOperatorInput = turn.segments.some((segment) =>
      segment.user.some((entry) => !isAgentActivityMessage(entry)),
    );
    const turnHasWakeInput = turn.segments.some((segment) =>
      segment.user.some(isBoundaryHeaderMessage),
    );
    if (turnHasWakeInput && !turnHasOperatorInput) closeBoundary();
    if (turn.system) {
      if (!boundary) {
        boundary = {
          kind: "boundary",
          key: `activity:${turn.turn_id}:marker`,
          items: [],
          slices: [],
          usageTurns: [],
          usagePartial: false,
          operatorAnchored: false,
          leadingAgentMessage: null,
          failOpen: false,
        };
      }
      boundary.items.push({
        kind: "marker",
        key: `marker:${turn.turn_id}`,
        turn,
      });
      continue;
    }
    for (
      let segmentIndex = 0;
      segmentIndex < turn.segments.length;
      segmentIndex += 1
    ) {
      const segment = turn.segments[segmentIndex];
      const operator = segment.user.find(
        (entry) => !isAgentActivityMessage(entry),
      );
      const activityInput = segment.user.some(isAgentActivityMessage);
      if (operator) {
        closeBoundary();
        boundary = {
          kind: "boundary",
          key: boundaryKey(turn, segmentIndex, operator),
          items: [],
          slices: [],
          usageTurns: [],
          usagePartial: false,
          operatorAnchored: true,
          leadingAgentMessage: null,
          failOpen: turn.partial,
        };
      } else if (!boundary) {
        boundary = {
          kind: "boundary",
          key: boundaryKey(turn, segmentIndex, undefined),
          items: [],
          slices: [],
          usageTurns: [],
          usagePartial: false,
          operatorAnchored: false,
          leadingAgentMessage: null,
          // Invariant: With neither a trusted trigger nor preceding loaded
          // context, retain prose because pagination may have cut off its
          // operator input.
          failOpen: turn.partial || !activityInput,
        };
      }

      boundary.leadingAgentMessage ||=
        segment.user.find(isBoundaryHeaderMessage) || null;
      const assistant = visibleAssistant(segment.assistant);
      const noticeOnly = isNoticeOnlyAssistant(assistant);
      // Invariant: Only the segment drawn live defers its reply. Every other
      // reply stays visible across settle and follow-up input.
      const liveDeferred =
        turn.turn_id === liveReplyTurnId &&
        (liveReplySegmentIndex === null ||
          segmentIndex === liveReplySegmentIndex);
      const slice: ActivitySlice = {
        kind: "slice",
        turn,
        segment,
        segmentIndex,
        assistantVisible: noticeOnly || !liveDeferred,
      };
      boundary.items.push(slice);
      boundary.slices.push(slice);
      boundary.failOpen ||= turn.partial;
    }
  }
  closeBoundary();

  // Invariant: Resolve ownership only after presentation boundaries are
  // complete. The last slice wins for a steered backend turn, and the map
  // guarantees that a turn total can never be attached twice after
  // prepend/rerender.
  const owners = new Map<string, { boundary: ActivityBoundary; turn: Turn }>();
  for (const block of blocks) {
    for (const slice of block.slices) {
      owners.set(slice.turn.turn_id, { boundary: block, turn: slice.turn });
    }
  }
  for (const { boundary: owner, turn } of owners.values()) {
    if (!turn.open) owner.usageTurns.push(turn);
  }
  for (const block of blocks) {
    block.usagePartial =
      !block.operatorAnchored ||
      block.failOpen ||
      block.slices.some((slice) => slice.turn.open);
  }
  return blocks;
}

// Splits disclosure at durable compaction points without changing the default
// response projection or pending/failure markers.
export function compactionActivityBlocks(
  turns: readonly Turn[],
  liveReplyTurnId: string | null = null,
  liveReplySegmentIndex: number | null = null,
): ActivityBlock[] {
  const blocks = activityBlocks(turns, liveReplyTurnId, liveReplySegmentIndex);
  const projected = blocks.flatMap((block) => splitCompactionBoundary(block));
  let rangeStart = 0;
  return projected.map((block, index) => {
    const point = block.items.some(
      (item) =>
        item.kind === "marker" && item.turn.system?.marker === "compact",
    );
    if (!point) return block;
    const compactionRangeKeys = projected
      .slice(rangeStart, index + 1)
      .map((candidate) => candidate.key);
    rangeStart = index + 1;
    return { ...block, compactionRangeKeys };
  });
}

function splitCompactionBoundary(boundary: ActivityBoundary): ActivityBlock[] {
  if (
    !boundary.items.some(
      (item) =>
        item.kind === "marker" && item.turn.system?.marker === "compact",
    )
  )
    return [boundary];

  const pieces: ActivityBoundary[] = [];
  let items: (ActivitySlice | ActivityMarker)[] = [];
  let slices: ActivitySlice[] = [];
  let point = 0;
  let afterPoint = false;

  const finish = (key: string): void => {
    if (!items.length) return;
    const turnIds = new Set(slices.map((slice) => slice.turn.turn_id));
    const operatorAnchored = !afterPoint && boundary.operatorAnchored;
    const failOpen = !afterPoint && boundary.failOpen;
    pieces.push({
      ...boundary,
      key,
      items,
      slices,
      usageTurns: boundary.usageTurns.filter((turn) =>
        turnIds.has(turn.turn_id),
      ),
      usagePartial:
        !operatorAnchored ||
        failOpen ||
        slices.some((slice) => slice.turn.open),
      operatorAnchored,
      leadingAgentMessage:
        slices
          .flatMap((slice) => slice.segment.user)
          .find(isBoundaryHeaderMessage) ?? null,
      failOpen,
    });
    items = [];
    slices = [];
  };

  for (const item of boundary.items) {
    items.push(item);
    if (item.kind === "slice") {
      slices.push(item);
      continue;
    }
    if (item.turn.system?.marker !== "compact") continue;
    finish(point === 0 ? boundary.key : `${boundary.key}:compaction:${point}`);
    point += 1;
    afterPoint = true;
  }
  finish(
    point === 0 ? boundary.key : `${boundary.key}:after-compaction:${point}`,
  );
  return pieces;
}

// A response with any still-open turn is live: the panel speaks instead of
// the summary slot, which stays empty until the turn settles.
export function boundaryIsLive(boundary: ActivityBoundary): boolean {
  return boundary.slices.some((slice) => slice.turn.open);
}

export function boundaryHasHiddenActivity(boundary: ActivityBoundary): boolean {
  // Invariant: A marker-only boundary has its own disclosure (for example, the
  // compacted summary); only count marker activity when it shares a real
  // response slice.
  if (
    boundary.slices.length > 0 &&
    boundary.items.some((item) => item.kind === "marker")
  )
    return true;
  return boundary.slices.some(
    (slice) =>
      (!boundary.failOpen &&
        slice.segment.user.some(
          (entry) =>
            isAgentActivityMessage(entry) && !isPlatformInterruption(entry),
        )) ||
      slice.segment.tools.length > 0 ||
      (slice.segment.summary?.tools || 0) > 0 ||
      Boolean(
        visibleAssistant(slice.segment.assistant) &&
        !slice.assistantVisible &&
        !boundary.failOpen,
      ),
  );
}

export function boundaryDisplayedReply(
  boundary: ActivityBoundary,
): MessageEntry | null {
  // Invariant: Copy prefers the latest settled, fully recorded reply. Ambiguous
  // or live prose cannot outrank it; absent one, use latest visible.
  let runningFallback: MessageEntry | null = null;
  let failOpenFallback: MessageEntry | null = null;
  for (let index = boundary.slices.length - 1; index >= 0; index -= 1) {
    const slice = boundary.slices[index];
    const assistant = visibleAssistant(slice.segment.assistant);
    if (!assistant || isNoticeOnlyAssistant(assistant)) continue;
    if (!slice.assistantVisible) {
      if (boundary.failOpen && !failOpenFallback) failOpenFallback = assistant;
      continue;
    }
    if (!slice.turn.open && !slice.turn.partial) return assistant;
    if (!runningFallback) runningFallback = assistant;
  }
  return runningFallback ?? failOpenFallback;
}

export function boundaryOutcomeLabel(boundary: ActivityBoundary): string {
  const tail = boundary.slices.at(-1)?.turn;
  // Invariant: A turn split by an operator steer belongs to its final boundary.
  // An open automatic continuation is a recovery attempt, not a settled
  // failure.
  return tail && boundary.usageTurns.includes(tail)
    ? turnOutcomeLabel(tail.status)
    : "";
}

interface VEyePress {
  key: string;
  open: boolean;
}

// Which eyes one v press moves, pure so the toggle/untoggle rule is testable
// without a DOM. Closed eyes open on a fresh press; an active press closes
// only what v opened that is still open — eyes the reader closed by hand
// stay closed instead of reopening.
export function planVEyePress(
  eyes: readonly VEyePress[],
  active: boolean,
  opened: readonly string[],
): string[] {
  if (!active) return eyes.filter((eye) => !eye.open).map((eye) => eye.key);
  const open = new Set(eyes.filter((eye) => eye.open).map((eye) => eye.key));
  return opened.filter((key) => open.has(key));
}

// The compacted block's head toggles the same response disclosure as the
// turn eye, so its accessible name is the one shared decision behind both
// controls. Pure so the copy contract is testable without a DOM.
export function compactedHeadLabel(open: boolean): string {
  return `${open ? "Hide" : "Show"} compacted summary`;
}
