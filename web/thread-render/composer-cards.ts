// The dock stays in place across paints. Block clicks briefly when a new card
// could have moved another one under the pointer.
import { nothing, render } from "lit";
import { point } from "../../src/shared/extension_points/index.js";
import type { OpenQuestion } from "../../src/shared/conversation_view.js";
import { guest } from "../access.js";
import { backendFor } from "../backends/index.js";
import { questionDockEl } from "../dom.js";

const cards = point("composer.cards", () => nothing);
let shown = "";
let still: ReturnType<typeof setTimeout> | undefined;
export function showQuestions(
  agent = "",
  questions: readonly OpenQuestion[] = [],
): void {
  const ids = questions.map(({ id }) => `${agent}:${id}`).join();
  if (ids !== shown) {
    shown = ids;
    questionDockEl.classList.add("moved");
    clearTimeout(still);
    still = setTimeout(() => questionDockEl.classList.remove("moved"), 500);
  }
  const backend = agent && backendFor(agent);
  render(
    backend
      ? cards(agent, {
          questions,
          guest: !!guest,
          remote: backend.label,
          directUrl: backend.directUrl,
        })
      : nothing,
    questionDockEl,
  );
}
