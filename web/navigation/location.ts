// Where the reader is and the steps that move them, in run order. DOM-free:
// web/navigation-steps.ts implements each step and says why it comes where.
import { DRAFT } from "../state.js";
import type { Draft } from "../types.js";

type Focus = "list" | "composer" | "other";

interface Location {
  /** The open conversation id; "" when none, DRAFT for an unsent agent. */
  agent: string;
  /** Where keyboard focus goes; "other" leaves it alone. */
  focus: Focus;
}

interface OpenIntent {
  /** The reader opens an agent: a row, the cursor, finder, `g a`, Up, a chip. */
  kind: "open";
  agent: string;
  focus?: "list";
}

interface CorrectIntent {
  /** The app moves the reader, usually correcting history without a Back step. */
  kind: "correct";
  /** Why the app moved the reader without them choosing a new view. */
  cause: "boot" | "reclaim" | "delete" | "outbox" | "empty" | "recover";
  /** "" when no agent is left: an emptied list or deleting the last one. */
  agent: string;
}

interface TraverseIntent {
  /** Back, Forward or a hash change already moved the address to `agent`. */
  kind: "traverse";
  agent: string;
}

interface ShowListIntent {
  /** A phone reader goes back to the agent list; the agent stays selected. */
  kind: "show-list";
}

interface DraftIntent {
  /** A new agent's unsent draft opens; it has no conversation to read yet. */
  kind: "draft";
  draft: Draft;
  /** Login recovery restored it at boot: no history, list or focus change. */
  recovered?: boolean;
}

interface PromoteIntent {
  /** The open draft's first send created `agent`; its composer moves along. */
  kind: "promote";
  agent: string;
}

interface MoveIntent {
  /** The reader moved `agent` to another parent; it opens without asking. */
  kind: "move";
  agent: string;
}

export type Intent =
  | OpenIntent
  | CorrectIntent
  | TraverseIntent
  | ShowListIntent
  | DraftIntent
  | PromoteIntent
  | MoveIntent;

export interface Transition {
  intent: Intent;
  from: Location;
  to: Location;
  /** No agent is left: the clear step paints the empty list. */
  clears: boolean;
}

/** Every step in run order. */
export const STEPS = [
  "leave",
  "commit",
  "clear",
  "end-visit",
  "focused-read",
  "panes",
  "list",
  "focus",
  "history",
  "chrome",
  "compose",
] as const;
export type Step = (typeof STEPS)[number];

// With no agent left there is nothing to leave, read, show or focus.
const EMPTY_STEPS: readonly Step[] = ["commit", "clear", "history", "chrome"];
// A draft has no panes or prior visit of its own to end.
const DRAFT_STEPS: readonly Step[] = [
  "leave",
  "commit",
  "focused-read",
  "list",
  "history",
  "chrome",
  "compose",
];
const SHOW_LIST_STEPS: readonly Step[] = ["leave", "history"];
const RECOVERED_DRAFT_STEPS: readonly Step[] = [
  "leave",
  "commit",
  "focused-read",
];

/** Where `intent` leads from `from`, and the steps that take the reader there. */
export function transition(
  from: Location,
  intent: Intent,
): { to: Location; clears: boolean; steps: Step[] } {
  const draft = intent.kind === "draft";
  const recovered = intent.kind === "draft" && !!intent.recovered;
  if (intent.kind === "show-list")
    return { to: from, clears: false, steps: [...SHOW_LIST_STEPS] };
  const to: Location = {
    agent: intent.kind === "draft" ? DRAFT : intent.agent,
    focus: draft
      ? recovered
        ? from.focus
        : "composer"
      : intent.kind === "open" && intent.focus
        ? intent.focus
        : from.focus,
  };
  // Recovery into an empty tree still hands its text to the empty owner.
  const clears =
    !to.agent && !(intent.kind === "correct" && intent.cause === "recover");
  const only = clears
    ? EMPTY_STEPS
    : draft
      ? recovered
        ? RECOVERED_DRAFT_STEPS
        : DRAFT_STEPS
      : null;
  return {
    to,
    clears,
    steps: STEPS.filter((step) =>
      only ? only.includes(step) : step !== "clear",
    ),
  };
}
