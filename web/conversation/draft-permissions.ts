// The new-agent permission set pill: shown only when custom sets exist, and
// preselected to the default set.
import { html, render } from "lit";
import { permissionSets } from "../permission-sets.js";
import { state } from "../state.js";
import type { Draft } from "../types.js";

/** Paint the set picker without delaying or refocusing the draft. */
export async function showDraftPermissions(draft: Draft): Promise<void> {
  if (draft.parent !== null || draft.backendLabel) return;
  const sets = await permissionSets();
  const host = document.querySelector<HTMLElement>("#draft-permissions-host");
  if (!host || !sets || state.draft !== draft || draft.pending?.length) return;
  if (!sets.sets.some((set) => !set.built_in)) return;
  const chosen = draft.permissions ?? sets.default;
  render(
    html`<label id="draft-permissions"
      >Permissions
      <select
        @change=${(event: Event) => {
          const name = (event.currentTarget as HTMLSelectElement).value;
          draft.permissions = name === sets.default ? undefined : name;
        }}
      >
        ${sets.sets.map(
          ({ name }) =>
            html`<option value=${name} ?selected=${name === chosen}>
              ${name}
            </option>`,
        )}
      </select></label
    >`,
    host,
  );
}
