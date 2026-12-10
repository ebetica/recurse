import type { TreeNode } from "./types.js";

export type TreeRelationship =
  | "current"
  | "ancestor"
  | "parent"
  | "sibling"
  | "child";

interface ProjectedTreeEntry {
  node: TreeNode;
  depth: number;
  relationship: TreeRelationship;
  hasChildren: boolean;
  collapsed: boolean;
}

type TreeHAction = "collapse" | "ascend";
export function resolveHAction(
  cursorId: string,
  anchorId: string,
  anchorHasChildren: boolean,
  anchorCollapsed: boolean,
): TreeHAction {
  if (cursorId === anchorId && anchorHasChildren && !anchorCollapsed)
    return "collapse";
  return "ascend";
}

type TreeLAction = "expand" | "open";
export function resolveLAction(
  cursorId: string,
  anchorId: string,
  anchorCollapsed: boolean,
): TreeLAction {
  if (cursorId === anchorId && anchorCollapsed) return "expand";
  return "open";
}

interface ForestProjectionOptions {
  collapsed?: ReadonlySet<string>;
  /** Agents explicitly opened by the operator, even after selection moves. */
  expanded?: ReadonlySet<string>;
  /** Levels opened automatically; 0 opens only the selection's ancestors. */
  openLevels?: number;
  maxDepth?: number;
  maxRows?: number;
}

const DEFAULT_MAX_DEPTH = 256;
const DEFAULT_MAX_ROWS = 10_000;

// Projects a bounded forest with automatic folding. Missing parents and cycle
// components become roots; emitted/depth/row guards keep snapshots finite.
export function projectAgentForest(
  nodes: readonly TreeNode[],
  selectedId = "",
  options: ForestProjectionOptions = {},
): ProjectedTreeEntry[] {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const children = new Map<string, TreeNode[]>();
  for (const node of nodes) {
    if (!node.parent || !byId.has(node.parent)) continue;
    const siblings = children.get(node.parent) || [];
    siblings.push(node);
    children.set(node.parent, siblings);
  }

  const manuallyCollapsed = options.collapsed || new Set<string>();
  const openLevels = Math.max(0, options.openLevels ?? 0);
  const autoCollapseDepth = Math.max(0, openLevels - 1);
  const maxDepth = Math.max(0, options.maxDepth ?? DEFAULT_MAX_DEPTH);
  const maxRows = Math.max(1, options.maxRows ?? DEFAULT_MAX_ROWS);
  const out: ProjectedTreeEntry[] = [];
  const emitted = new Set<string>();
  const hiddenRoots = new Set<string>();

  // Invariant: Automatic folding always spares the selection's ancestors; from
  // one open level, also the selection and ancestors of taken-over agents.
  // Manual folds and caps still win.
  const autoExpanded = new Set<string>();
  const keepLineageOpen = (id: string) => {
    while (id && !autoExpanded.has(id)) {
      autoExpanded.add(id);
      id = byId.get(id)?.parent || "";
    }
  };
  if (openLevels > 0) {
    keepLineageOpen(selectedId);
    for (const node of nodes)
      if (node.taken_over === true) keepLineageOpen(node.parent || "");
  } else keepLineageOpen(byId.get(selectedId)?.parent || "");

  const visit = (node: TreeNode, depth: number): void => {
    if (out.length >= maxRows || emitted.has(node.id)) return;
    emitted.add(node.id);
    const nodeChildren = children.get(node.id) || [];
    const hasChildren = nodeChildren.length > 0;
    const capped = hasChildren && depth >= maxDepth;
    const autoCollapsed =
      hasChildren &&
      depth >= autoCollapseDepth &&
      !autoExpanded.has(node.id) &&
      !options.expanded?.has(node.id);
    const collapsed =
      hasChildren &&
      (manuallyCollapsed.has(node.id) || autoCollapsed || capped);
    const relationship: TreeRelationship =
      node.id === selectedId ? "current" : depth === 0 ? "ancestor" : "child";
    out.push({ node, depth, relationship, hasChildren, collapsed });
    if (collapsed) {
      for (const child of nodeChildren) hiddenRoots.add(child.id);
      return;
    }

    for (const child of nodeChildren) visit(child, depth + 1);
  };

  // Invariant: A missing parent is treated like a root. This keeps an orphan
  // visible while the backend repairs the edge and also makes the projection
  // useful during a partial tree refresh.
  const roots = nodes.filter((node) => !node.parent || !byId.has(node.parent));
  for (const root of roots) visit(root, 0);
  // Invariant: A cycle has no root by definition; emit each unvisited component
  // as a synthetic root. `emitted` prevents revisiting the cycle edge forever.
  for (const node of nodes) {
    let parent = node.parent;
    const seen = new Set<string>();
    let hiddenByCap = false;
    while (parent && !seen.has(parent)) {
      if (hiddenRoots.has(parent)) {
        hiddenByCap = true;
        break;
      }
      seen.add(parent);
      parent = byId.get(parent)?.parent || null;
    }
    if (!hiddenRoots.has(node.id) && !hiddenByCap) visit(node, 0);
  }
  return out;
}

function centeredRowScrollTop(
  listTop: number,
  listHeight: number,
  currentScrollTop: number,
  rowTop: number,
  rowHeight: number,
): number {
  const rowCentre = rowTop - listTop + currentScrollTop + rowHeight / 2;
  return Math.max(0, rowCentre - listHeight / 2);
}

export function nearestRowScrollTop(
  listTop: number,
  listHeight: number,
  currentScrollTop: number,
  rowTop: number,
  rowHeight: number,
): number {
  const topDelta = rowTop - listTop;
  const bottomDelta = rowTop + rowHeight - (listTop + listHeight);
  let delta = 0;
  if (rowHeight > listHeight) {
    if (topDelta < 0 && bottomDelta > 0) delta = 0;
    else if (bottomDelta > 0) delta = topDelta;
    else if (topDelta < 0) delta = bottomDelta;
  } else if (topDelta < 0) delta = topDelta;
  else if (bottomDelta > 0) delta = bottomDelta;
  return Math.max(0, currentScrollTop + delta);
}

interface SelectedRowRevealState {
  pendingId: string | null;
}

interface SelectedRowRevealResult {
  state: SelectedRowRevealState;
  revealId: string | null;
}

export function requestSelectedRowReveal(id: string): SelectedRowRevealState {
  return { pendingId: id || null };
}

function resolveSelectedRowReveal(
  state: SelectedRowRevealState,
  visibleIds: readonly string[],
): SelectedRowRevealResult {
  if (!state.pendingId || !visibleIds.includes(state.pendingId))
    return { state, revealId: null };
  return { state: { pendingId: null }, revealId: state.pendingId };
}

interface RevealBounds {
  top: number;
  height: number;
}
interface RevealViewport {
  scrollTop: number;
  clientHeight: number;
  getBoundingClientRect(): RevealBounds;
}
interface RevealRow {
  getBoundingClientRect(): RevealBounds;
}

export function applySelectedRowReveal(
  state: SelectedRowRevealState,
  visibleIds: readonly string[],
  viewport: RevealViewport,
  findRow: (id: string) => RevealRow | null,
): SelectedRowRevealState {
  const reveal = resolveSelectedRowReveal(state, visibleIds);
  if (!reveal.revealId) return reveal.state;
  const row = findRow(reveal.revealId);
  if (!row) return state;
  const listRect = viewport.getBoundingClientRect();
  const rowRect = row.getBoundingClientRect();
  viewport.scrollTop = centeredRowScrollTop(
    listRect.top,
    viewport.clientHeight,
    viewport.scrollTop,
    rowRect.top,
    rowRect.height,
  );
  return reveal.state;
}
