// Rename a conversation from the inline row editor or the composer /rename.
// Optimistic F2/touch rename survives polls, waiting for running settle;
// ordered optimistic titles hold until the tree reflects the latest edit.
import { parseConversationId } from "../backends/conversation-id/index.js";
import { backendFor } from "../backends/index.js";
import { DRAFT, state } from "../state.js";
import { TitleActionOrder } from "../title-actions.js";
import { refreshSidebarTree } from "./action-handlers.js";
import { agentRowEl, renderAgentList } from "./focus.js";

let renaming: string | null = null;
let finishRename: ((commit: boolean) => void) | null = null;
const titleActions = new TitleActionOrder();

export function isRenaming(): boolean {
  return renaming !== null;
}
export function cancelRename(): boolean {
  if (!finishRename) return false;
  finishRename(false);
  return true;
}
export function commitRename(): boolean {
  if (!finishRename) return false;
  finishRename(true);
  return true;
}

/** Apply the same ordered optimistic rename from a row or the composer. */
export async function renameConversation(
  id: string,
  val: string,
): Promise<boolean> {
  const action = titleActions.begin(id);
  state.pendingTitles[id] = {
    title: val,
    acknowledged: false,
    waitForSettle: false,
  };
  if (state.nodes[id]) state.nodes[id].title = val;
  renderAgentList();
  try {
    const r = await backendFor(id).call(
      "POST /api/conversations/{cid}/rename",
      {
        params: { cid: parseConversationId(id).cid },
        body: { title: val, title_order: action.order },
      },
      { timeoutMs: 30_000 },
    );
    if (!r.ok) throw new Error("rename failed");
    // Invariant: Reconcile normalized titles only for the latest ordered edit.
    const { title, superseded, pending } = await r.json();
    if (
      !titleActions.isCurrent(id, action) ||
      state.pendingTitles[id]?.title !== val
    )
      return true;
    if (superseded) delete state.pendingTitles[id];
    else {
      // Invariant: Keep acknowledged titles through causal tree reconciliation;
      // cached conversation titles must not flash back before the next read.
      state.pendingTitles[id] = {
        title,
        acknowledged: true,
        waitForSettle: !!pending,
      };
    }
    if (state.nodes[id]) state.nodes[id].title = title;
    return true;
  } catch {
    if (
      titleActions.isCurrent(id, action) &&
      state.pendingTitles[id]?.title === val
    )
      delete state.pendingTitles[id];
    refreshSidebarTree();
    return false;
  }
}

export function startRename(id: string): void {
  if (renaming) return;
  const n = id && id !== DRAFT ? state.nodes[id] : null;
  if (!n) return;
  const row = agentRowEl(id);
  const titleSpan = row && row.querySelector<HTMLElement>(".title");
  if (!titleSpan) return;
  renaming = id;
  const orig = n.title || "";
  const input = document.createElement("input");
  input.className = "rename-input";
  input.value = orig;
  input.spellcheck = false;
  input.setAttribute("aria-label", `Rename ${orig}`);
  titleSpan.style.display = "none";
  titleSpan.after(input);
  input.focus();
  input.select();
  let done = false;
  const finish = (commit: boolean) => {
    if (done) return;
    done = true;
    renaming = null;
    finishRename = null;
    // Invariant: Keyed rows do not rebuild swapped input/title nodes. Undo the
    // imperative edit DOM before repainting the new title.
    input.remove();
    titleSpan.style.display = "";
    const val = input.value.trim();
    if (commit && val && val !== orig) void renameConversation(id, val);
    renderAgentList();
  };
  finishRename = finish;
  input.addEventListener("blur", () => finish(true));
  // Invariant: Touch layouts skip the keymap, so the field itself commits
  // Enter (a phone keyboard's Go); a desktop keymap commit wins first.
  input.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" || e.isComposing) return;
    e.preventDefault();
    finish(true);
  });
  // Invariant: a click/press in the field must not bubble to the row (which
  // would open it)
  input.addEventListener("click", (e) => e.stopPropagation());
  input.addEventListener("mousedown", (e) => e.stopPropagation());
}
