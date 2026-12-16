// The new-agent environment picker: shown only when this Recurse has more than
// one environment, and preselected to the parent's environment (else the local one),
// as subagent creation defaults.
import { draftChoice } from "./draft-choice.js";
import { environments } from "../environments.js";
import { state } from "../state.js";
import type { Draft } from "../types.js";

/** Paint the environment picker without delaying or refocusing the draft. */
export async function showDraftEnvironment(draft: Draft): Promise<void> {
  if (draft.backendLabel) return;
  const list = await environments();
  const host = document.querySelector<HTMLElement>("#draft-environment-host");
  if (!host || !list?.length || state.draft !== draft || draft.pending?.length)
    return;
  const fallback =
    (draft.parent && state.nodes[draft.parent]?.machine) || "local";
  const labels = new Set([
    "local",
    ...list.map(({ label }) => label),
    fallback,
  ]);
  draftChoice(
    host,
    "Environment",
    [...labels],
    draft.machine ?? fallback,
    (label) => {
      draft.machine = label === fallback ? undefined : label;
    },
  );
}
