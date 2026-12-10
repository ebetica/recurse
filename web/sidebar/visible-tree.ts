// Which rows the agent list shows, in what order: stable activity ranks,
// folds, script sections per backend and the draft placeholder.
// Painting a list refreshes the section and row-action lookups that phone
// holds and swipes read between paints.
import { sharedTrees } from "../shared-trees.js";
import { can } from "../access.js";
import { backends } from "../backends/index.js";
import { parseConversationId } from "../backends/conversation-id/index.js";
import { state } from "../state.js";
import {
  projectAgentForest,
  type TreeRelationship,
} from "../tree_projection.js";
import type { TreeNode } from "../types.js";
import type { Action, Section } from "../../src/shared/sidebar_script/index.js";
import { foldedAgents, keptOpen, openLevels } from "./agent-folds.js";
import {
  arrange,
  isFolded,
  rowActions,
  sectionForBackend,
  sectionKey,
} from "./sections.js";

export interface TreeEntry {
  n?: TreeNode;
  draftRow?: boolean;
  /** A backend section's header row. */
  header?: Section;
  /** Actions available on this row. */
  actions?: Action[];
  depth: number;
  sectionDepth?: number;
  relationship?: TreeRelationship;
  hasChildren?: boolean;
  collapsed?: boolean;
}

// Frozen ranks prevent jumping; hourly resorts put newly born agents first.
let sortRank: Record<string, number> = {};
let sortRankAt = 0;
const RESORT_MS = 3600000;

function stableOrder(list: TreeNode[]): TreeNode[] {
  const now = Date.now();
  if (now - sortRankAt > RESORT_MS) {
    sortRank = {};
    const nodes = Object.values(state.nodes);
    nodes
      .sort(
        (a, b) =>
          (b.operator_message_at ?? b.updated) -
          (a.operator_message_at ?? a.updated),
      )
      .forEach((n, i) => {
        sortRank[n.id] = i;
      });
    if (nodes.length) sortRankAt = now;
  } else {
    // Invariant: New agents rank above frozen rows immediately, newest first.
    // Existing order stays untouched until the periodic resort.
    const fresh = list
      .filter((n) => !(n.id in sortRank))
      .sort((a, b) => a.updated - b.updated);
    if (fresh.length) {
      let top = Math.min(0, ...Object.values(sortRank));
      fresh.forEach((n) => {
        sortRank[n.id] = --top;
      });
    }
  }
  return list
    .slice()
    .sort((a, b) => (sortRank[a.id] ?? 0) - (sortRank[b.id] ?? 0));
}

// Projects ordered nodes with the remembered folds; rows keep the live node.
function forest(nodes: TreeNode[]): TreeEntry[] {
  return projectAgentForest(nodes, state.selectedId, {
    collapsed: foldedAgents(),
    expanded: keptOpen,
    openLevels: openLevels(),
  }).map((e) => ({
    n: state.nodes[e.node.id]!,
    depth: e.depth,
    relationship: e.relationship,
    hasChildren: e.hasChildren,
    collapsed: e.collapsed,
  }));
}

// Parent edges drive indentation and collapse, but roots are still peers in
// one stable activity order. A draft sits after the selected row when possible.
export function visibleTree(): TreeEntry[] {
  // Guests see their link's tree without the operator's sections and actions.
  const out: TreeEntry[] =
    sharedTrees === null && can("operate")
      ? sectioned()
      : forest(stableOrder(Object.values(state.nodes)));
  // Invariant: Once the draft's agent is listed, the draft row takes its place
  // until promotion, so the agent shows once and keeps its place throughout.
  const created = state.draft?.creator?.convId;
  const listed = created ? out.findIndex((e) => e.n?.id === created) : -1;
  if (listed >= 0) {
    const { depth, sectionDepth } = out[listed];
    out[listed] = { draftRow: true, depth, sectionDepth };
  } else if (state.draft) {
    const current = out.findIndex((e) => e.n?.id === state.selectedId);
    out.splice(current >= 0 ? current + 1 : 0, 0, {
      draftRow: true,
      depth: current >= 0 ? out[current].depth + 1 : 0,
      sectionDepth: current >= 0 ? out[current].sectionDepth : 0,
    });
  }
  return out;
}

const sectionsByTitle = new Map<string, Section>();
const actionsById = new Map<string, Action[]>();
/**
 * Explicit script rows become display roots with their unplaced descendants.
 * A folded section keeps its header, plus the open conversation's tree.
 */
function sectioned(): TreeEntry[] {
  const blocks = new Map<string, TreeEntry[]>();
  let block: TreeEntry[] | null = null;
  const nodes = stableOrder(Object.values(state.nodes));
  const sections = arrange(nodes);
  const explicit = new Set(sections.flatMap((section) => section.ids));
  for (const row of forest(
    nodes.map((node) =>
      explicit.has(node.id) ? { ...node, parent: null } : node,
    ),
  )) {
    if (row.depth === 0) blocks.set(row.n!.id, (block = []));
    block!.push(row);
  }
  sectionsByTitle.clear();
  actionsById.clear();
  const out: TreeEntry[] = [];
  const append = (section: Section, parentFolded = false) => {
    if (!parentFolded) {
      sectionsByTitle.set(sectionKey(section), section);
      out.push({ header: section, depth: section.path.length - 1 });
    }
    const folded = parentFolded || isFolded(section);
    if (section.sections) {
      for (const child of section.sections) append(child, folded);
      return;
    }
    for (const id of section.ids) {
      const rows = blocks.get(id);
      if (!rows?.length) continue;
      for (const row of rows) {
        const node = row.n!;
        const writable = !section.backend || !!node.agent?.tags;
        row.actions = writable
          ? rowActions(section, node.id, row.depth > 0)
          : [];
        actionsById.set(node.id, row.actions);
      }
      if (!folded || rows.some((e) => e.n!.id === state.selectedId))
        out.push(
          ...rows.map((row) => ({
            ...row,
            sectionDepth: section.path.length - 1,
          })),
        );
    }
  };
  for (const { label } of backends()) {
    const owns = (id: string) => parseConversationId(id).label === label;
    if (label && !nodes.some((node) => owns(node.id))) continue;
    const writable = (id: string) => !label || !!state.nodes[id]?.agent?.tags;
    for (const original of sections) {
      const section = sectionForBackend(original, label, writable);
      if (section) append(section);
    }
  }
  return out;
}

export function visibleRows(): TreeNode[] {
  return visibleTree().flatMap((e) => (e.n ? [e.n] : []));
}

/** The script section a header row was painted from, by its section key. */
export function sectionByKey(key: string): Section | undefined {
  return sectionsByTitle.get(key);
}

/** The script actions last painted for an agent's row. */
export function rowActionsFor(id: string): Action[] | undefined {
  return actionsById.get(id);
}
