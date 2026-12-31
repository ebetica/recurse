// The header's permissions button: shown when the agent's set isn't the one new
// agents get. It opens the agent's set in plain words, where the owner removes
// entries for this agent.
import { html, nothing, render } from "lit";
import { can } from "../access.js";
import { parseConversationId } from "../backends/conversation-id/index.js";
import { backendFor } from "../backends/index.js";
import { $ } from "../dom.js";
import {
  permissionLines,
  type PermissionLine,
} from "../../src/shared/permission_words.js";
import {
  knownPermissionSets,
  onPermissionSetsChange,
  otherLimits,
  permissionSets,
  type PermissionSet,
} from "../permission-sets.js";
import { state } from "../state.js";

const chip = $<HTMLButtonElement>("#chip-permissions")!;
const panel = $<HTMLElement>("#permissions-panel")!;
let problem = "";

export function paintPermissionsChip(id: string): void {
  const stored = state.nodes[id]?.permissions;
  const name = stored?.name ?? "permissive";
  const set = stored?.set;
  const sets = knownPermissionSets();
  if (!sets) void permissionSets();
  const shown =
    (!!sets && name !== sets.default) ||
    (!!set && permissionLines(set).length > 0);
  chip.classList.toggle("on", shown);
  if (!shown) {
    if (panel.matches(":popover-open")) panel.hidePopover();
    return;
  }
  const dropped = Array.isArray(stored?.narrowed) ? stored.narrowed : [];
  const narrowed = stored?.narrowed === true || dropped.length > 0;
  chip.textContent = narrowed ? `${name} (narrowed)` : name;
  chip.title = `Permissions: ${chip.textContent}`;
  chip.setAttribute("aria-label", chip.title);
  render(
    html`<div class="menu-note">Permissions: ${name}</div>
      ${dropped.length
        ? html`<div class="menu-note">Not applied: ${dropped.join(", ")}</div>`
        : nothing}
      ${set ? lines(id, set) : nothing}
      ${problem
        ? html`<div class="menu-note" role="alert">${problem}</div>`
        : nothing}`,
    panel,
  );
}

function lines(id: string, set: PermissionSet) {
  const note = (text: string) => html`<div class="menu-note">${text}</div>`;
  return html`<div class="menu-label">This agent may</div>
    ${set.tools ? nothing : note("Use all tools")}
    ${permissionLines({ ...set, messages: set.messages ?? "all" }).map(
      ({ field, entry, text }) => {
        const action =
          field !== "messages"
            ? "Remove"
            : {
                all: "Limit to its tree",
                tree: "Limit to its parents and subagents",
                family: "",
              }[set.messages ?? "family"];
        return html`<div class="permissions-line">
          <span>${text}</span>${action && can("operate")
            ? html`<button
                type="button"
                class="btn sm"
                aria-label=${entry ? `Remove: ${text}` : action}
                @click=${(event: Event) =>
                  void remove(
                    id,
                    { field, ...(entry && { entry }) },
                    event.currentTarget as HTMLElement,
                  )}
              >
                ${action}
              </button>`
            : nothing}
        </div>`;
      },
    )}
    ${set.environments ? nothing : note("Work on all environments")}
    ${otherLimits(set).map(note)}`;
}

async function remove(
  id: string,
  body: Pick<PermissionLine, "field" | "entry">,
  button: HTMLElement,
): Promise<void> {
  button.toggleAttribute("disabled", true);
  problem = "";
  const response = await backendFor(id)
    .call(
      "POST /api/conversations/{cid}/remove-permission",
      {
        params: { cid: parseConversationId(id).cid },
        body,
      },
      { timeoutMs: 30_000 },
    )
    .catch(() => null);
  const row = state.nodes[id];
  if (response?.ok && row)
    row.permissions = (await response.json()).permissions;
  else problem = "Couldn't remove it. Try again.";
  button.toggleAttribute("disabled", false);
  if (state.selectedId === id) paintPermissionsChip(id);
}

/** Close the open panel and return focus to its button. */
export function closePermissionsPanel(): boolean {
  if (!panel.matches(":popover-open")) return false;
  panel.hidePopover();
  chip.focus({ preventScroll: true });
  return true;
}

panel.addEventListener("beforetoggle", (event) => {
  if ((event as ToggleEvent).newState !== "open") return;
  problem = "";
  if (state.selectedId) paintPermissionsChip(state.selectedId);
  const { bottom, right } = chip.getBoundingClientRect();
  panel.style.top = `${bottom + 4}px`;
  // Room for its full width of 320px when the chip isn't at the edge.
  panel.style.right = `max(8px, min(${innerWidth - right}px, 100vw - 328px))`;
});
onPermissionSetsChange(() => {
  const conv = state.currentConv;
  if (conv && conv.id === state.selectedId) paintPermissionsChip(conv.id);
});
