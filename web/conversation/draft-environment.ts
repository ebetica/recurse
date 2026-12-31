// The new-agent environment picker: shown only when this Recurse has more than
// one environment, and preselected to the parent's environment (else the local one),
// as subagent creation defaults.
import { draftChoice } from "./draft-choice.js";
import { render, nothing } from "lit";
import { call, PAGE_READ } from "../api.js";
import { state } from "../state.js";

// Closing Settings can start a fresh read while the first one is still in flight.
let latest = 0;

/** Paint the environment picker without delaying or refocusing the draft. */
export async function showDraftEnvironment(draft = state.draft): Promise<void> {
  if (!draft || draft.backendLabel || draft.pending?.length) return;
  const read = ++latest;
  const list = await call("GET /api/v1/environments", {}, PAGE_READ)
    .then(async (response) =>
      response.ok ? (await response.json()).environments : null,
    )
    .catch(() => null);
  const host = document.querySelector<HTMLElement>("#draft-environment-host");
  if (
    read !== latest ||
    !host ||
    state.draft !== draft ||
    draft.pending?.length
  )
    return;
  if (!list?.length) {
    render(nothing, host);
    return;
  }
  const fallback =
    (draft.parent && state.nodes[draft.parent]?.machine) || "local";
  const labels = new Set([
    "local",
    ...list.map(({ label }) => label),
    fallback,
    draft.machine ?? fallback,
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
