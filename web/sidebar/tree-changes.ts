// Optimistic structural changes to the agent tree: delete a subtree or move an
// agent under a new parent. Rows hide or move immediately, the request is sent,
// stale tree reads are masked until a later read reflects the change, and a
// refusal restores the rows with the server's reason.
import { backendFor, treeFor } from "../backends/index.js";
import { parseConversationId } from "../backends/conversation-id/index.js";
import { listEl } from "../dom.js";
import { canDrop } from "../reparent.js";
import {
  ancestorIds,
  descendantIds,
  removalNeighbourIds,
  snapshotRemovalSelection,
  type RemovalSelectionSnapshot,
} from "../selection.js";
import { state } from "../state.js";
import type { TreeNode } from "../types.js";
import { requestUiStatus } from "../ui-events.js";
import { refreshSidebarTree } from "./action-handlers.js";
import { navigate } from "../navigation/index.js";
import { announce, renderAgentList } from "./focus.js";
import { visibleRows } from "./visible-tree.js";

export interface PendingDelete {
  removedIds: string[];
  removedNodes: Record<string, TreeNode>;
  selection: RemovalSelectionSnapshot | null;
  parentIds: string[];
  neighbourIds: string[];
  treeFocused: boolean;
  confirmed: boolean;
}

// Delete tombstones persist until a post-success tree omits the root.
const pendingDeletes = new Map<string, PendingDelete>();
// Accepted deletes hide until omitted or parked, never masking later failures.
const deletionTombstones = new Set<string>();
/** Whether an unconfirmed delete has hidden this row. */
export function removalUnconfirmed(id: string): boolean {
  return [...pendingDeletes.values()].some(
    (op) => !op.confirmed && op.removedIds.includes(id),
  );
}
export function pendingDeleteParent(id: string): string | null {
  for (const op of pendingDeletes.values()) {
    if (op.confirmed || op.selection?.selectedId !== id) continue;
    for (const parent of op.parentIds) if (state.nodes[parent]) return parent;
    return visibleRows()[0]?.id || null;
  }
  return null;
}
function withoutPendingDeletes(
  nodes: TreeNode[],
  authoritative: string | null = null,
): TreeNode[] {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  // Invariant: Only authoritative tree omissions release completed tombstones,
  // and only for rows of the backend whose tree this is. Parked failures become
  // visible; synthetic refusal rollback cannot release omitted masks for
  // overlapping operations.
  if (authoritative !== null) {
    for (const id of deletionTombstones) {
      if (parseConversationId(id).label !== authoritative) continue;
      const node = byId.get(id);
      if (!node || node.status !== "deleting") deletionTombstones.delete(id);
    }
  }
  const blocked = new Set(deletionTombstones);
  for (const node of nodes) {
    if (node.status === "deleting") blocked.add(node.id);
  }
  for (const op of pendingDeletes.values())
    for (const id of op.removedIds) blocked.add(id);
  const hasBlockedAncestor = (node: TreeNode): boolean => {
    const seen = new Set<string>();
    let parent = node.parent;
    while (parent && !seen.has(parent)) {
      if (blocked.has(parent)) return true;
      seen.add(parent);
      parent = byId.get(parent)?.parent || null;
    }
    return false;
  };
  return nodes.filter((n) => !blocked.has(n.id) && !hasBlockedAncestor(n));
}
/** Masks one backend's tree read (home: ""), releasing only its own rows. */
export function applyPendingDeleteMasks(
  nodes: TreeNode[],
  label = "",
): TreeNode[] {
  const ids = new Set(nodes.map((n) => n.id));
  for (const [root, op] of pendingDeletes) {
    if (
      op.confirmed &&
      parseConversationId(root).label === label &&
      op.removedIds.every((id) => !ids.has(id))
    )
      pendingDeletes.delete(root);
  }
  return withoutPendingDeletes(nodes, label);
}

// An explicit delete may leave selectedId pointing at its optimistic tombstone
// until the server confirms success. Tree reconciliation must not treat that
// deliberate gap as an unrelated disappearance and steal focus to a sibling.
export function hasPendingDeleteSelection(id: string): boolean {
  return [...pendingDeletes.values()].some(
    (op) => !op.confirmed && op.selection?.selectedId === id,
  );
}

// A refused deletion carries the server's own diagnostic: prefer it, fall
// back to the bare status, and keep the line bounded for the status banner.
function deleteFailureMessage(status: number, body: unknown): string {
  const detail = (body as { detail?: unknown } | null)?.detail;
  if (typeof detail !== "string" || !detail) return `HTTP ${status}`;
  return detail.length > 240 ? detail.slice(0, 239) + "…" : detail;
}

class DeleteRefused extends Error {}

/**
 * Hides a subtree, sends the delete and masks stale reads until a later read
 * omits it; `settle` chooses the surviving selection once the server accepts.
 */
export function deleteAgent(
  dying: string | null | undefined,
  settle: (op: PendingDelete) => void,
): void {
  if (!dying || !state.nodes[dying]) return;
  const before = { ...state.nodes };
  const removedIds = descendantIds(before, dying);
  const removedNodes = Object.fromEntries(
    removedIds.map((id) => [id, before[id]]),
  );
  const selection = snapshotRemovalSelection(
    visibleRows().map((n) => n.id),
    removedIds,
    state.selectedId,
  );
  const op: PendingDelete = {
    removedIds,
    removedNodes,
    selection,
    parentIds: selection ? ancestorIds(before, selection.selectedId) : [],
    neighbourIds: selection
      ? removalNeighbourIds(before, selection.order, selection.selectedId)
      : [],
    treeFocused: listEl.contains(document.activeElement),
    confirmed: false,
  };
  pendingDeletes.set(dying, op);

  // Invariant: Hide the branch optimistically, but leave selectedId untouched.
  // Navigation happens only after the server confirms the delete below, so a
  // slow teardown cannot replace the conversation the operator is still
  // reading.
  for (const id of removedIds) delete state.nodes[id];
  renderAgentList();

  treeFor(dying)?.invalidate();
  backendFor(dying)
    .call(
      "DELETE /api/conversations/{cid}",
      { params: { cid: parseConversationId(dying).cid } },
      { timeoutMs: 30_000 },
    )
    .then(async (r) => {
      if (r.ok) treeFor(dying)?.invalidate();
      if (r.status === 202) {
        // Invariant: Accepted async deletion stays hidden until omission/parked
        // failure. Mark confirmed before UI work so a paint error cannot undo
        // server acceptance.
        for (const id of removedIds) deletionTombstones.add(id);
        op.confirmed = true;
        settle(op);
        pendingDeletes.delete(dying);
        const title = op.removedNodes[dying]?.title || "agent";
        announce(`Deleting ${title}: the backend is removing it`);
        renderAgentList();
        return;
      }
      if (!r.ok) {
        // Invariant: The server refuses some deletions (a missing row, an auth
        // or transport error). Surface its reason instead of silently restoring
        // the row.
        const body = await r.json().catch(() => null);
        throw new DeleteRefused(deleteFailureMessage(r.status, body));
      }
      op.confirmed = true;
      settle(op);
    })
    .catch((error: unknown) => {
      // Invariant: A server-confirmed delete is final even if a best-effort UI
      // update throws.
      if (op.confirmed) return;
      // Invariant: Restoring the row is not enough: name the refusal where the
      // operator can see it, with the server's own diagnostic for
      // inspectability.
      const reason = error instanceof DeleteRefused ? error.message : "";
      const title = op.removedNodes[dying]?.title || "agent";
      announce(`Deleting ${title} failed${reason ? ": " + reason : ""}`);
      requestUiStatus("Delete failed");
      // Invariant: Restore only this operation's nodes, then reapply any
      // overlapping/newer tombstones. A failed request never changes the
      // current selection.
      pendingDeletes.delete(dying);
      state.nodes = Object.fromEntries(
        withoutPendingDeletes(
          Object.values({ ...state.nodes, ...op.removedNodes }),
        ).map((n) => [n.id, n]),
      );
      if (!state.nodes[state.cursorId] && state.nodes[state.selectedId])
        state.cursorId = state.selectedId;
      renderAgentList();
    })
    .finally(() => refreshSidebarTree());
}

interface PendingReparent {
  to: string | null;
}
const pendingReparents = new Map<string, PendingReparent>();

// Masks moving parents until reflected or source/target disappears. Apply-time
// rejection must release the mask, never pin a row beneath a dead id.
export function applyPendingReparentMasks(nodes: TreeNode[]): TreeNode[] {
  for (const [source, op] of pendingReparents) {
    const node = nodes.find((n) => n.id === source);
    if (!node) {
      pendingReparents.delete(source);
      continue;
    }
    if (node.parent === op.to) {
      pendingReparents.delete(source);
      continue;
    }
    if (op.to !== null && !nodes.some((n) => n.id === op.to)) {
      pendingReparents.delete(source);
      continue;
    }
    node.parent = op.to;
  }
  return nodes;
}

export function moveAgent(source: string, target: string | null): void {
  // Invariant: Agents never move between backends or within a remote.
  if (
    parseConversationId(source).label ||
    (target !== null && parseConversationId(target).label)
  )
    return;
  const node = state.nodes[source];
  if (!node || !canDrop(state.nodes, source, target)) return;
  if (node.parent === target) return;
  const from = node.parent;
  const targetTitle = target ? state.nodes[target]?.title || target : null;
  const op: PendingReparent = { to: target };
  pendingReparents.set(source, op);
  node.parent = target;
  navigate({ kind: "move", agent: source });
  announce(
    targetTitle
      ? `Moved ${node.title} under ${targetTitle}`
      : `Moved ${node.title} to top level`,
  );
  backendFor(source)
    .call("POST /api/conversations/{cid}/reparent", {
      params: { cid: parseConversationId(source).cid },
      body: { parent: target ? parseConversationId(target).cid : target },
    })
    .then((r) => {
      if (!r.ok) throw new Error(`reparent failed (${r.status})`);
    })
    .catch(() => {
      pendingReparents.delete(source);
      if (state.nodes[source]) state.nodes[source].parent = from;
      announce(`Move of ${node.title} was rejected`);
      renderAgentList();
    })
    .finally(() => refreshSidebarTree());
}
