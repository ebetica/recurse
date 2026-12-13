// Runs navigations in the caller's task, with no await before the focused
// read. The store alone writes the selection, between the leave and commit
// steps. Incomplete step wiring is logged and runs nothing; it never throws.
import { DRAFT, state } from "../state.js";
import {
  STEPS,
  transition,
  type Intent,
  type Step,
  type Transition,
} from "./location.js";

interface NavigationSteps {
  /** Where keyboard focus is when a navigation starts. */
  focus(): Transition["from"]["focus"];
  /** Each step's work; returning false stops the navigation there. */
  run: Record<Step, (transition: Transition) => boolean | void>;
}

let installed: NavigationSteps | null = null;
let previous = "";

export function installNavigationSteps(steps: NavigationSteps): void {
  installed = steps;
}

function missingSteps(): string[] {
  if (!installed) return [...STEPS];
  const run = installed.run;
  return STEPS.filter((step) => typeof run[step] !== "function");
}

/** Logs, once boot has wired the app, any step nothing implements. */
export function verifyNavigationSteps(): void {
  const missing = missingSteps();
  if (missing.length)
    console.error(
      `Navigation steps missing: ${missing.join(", ")}. Install them from web/navigation-steps.ts before boot finishes.`,
    );
}

/** The agent open before the current one, for `g a`. */
export function previousAgent(): string {
  return previous;
}

/** Runs `intent`; false when a step (an unsent-comment refusal) stopped it. */
export function navigate(intent: Intent): boolean {
  const steps = installed;
  if (!steps || missingSteps().length) {
    verifyNavigationSteps();
    return false;
  }
  const from = { agent: state.selectedId, focus: steps.focus() };
  const plan = transition(from, intent);
  const move: Transition = { intent, from, to: plan.to, clears: plan.clears };
  for (const step of plan.steps) {
    if (step === "commit") {
      if (
        !move.clears &&
        intent.kind !== "draft" &&
        from.agent &&
        from.agent !== move.to.agent &&
        from.agent !== DRAFT
      )
        previous = from.agent;
      state.draft = intent.kind === "draft" ? intent.draft : null;
      state.selectedId = move.to.agent;
      state.cursorId = move.to.agent;
    }
    if (steps.run[step](move) === false) return false;
  }
  return true;
}
