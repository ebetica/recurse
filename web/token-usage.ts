// The context pop-up's lifetime token table: this agent, its live and deleted
// subagents, and their total (src/agents/storage/token_usage.ts).
import type { TokenCounts, TokenUsage } from "../src/shared/inspector_types.js";
import { el } from "./dom.js";

type Counts = TokenCounts;

export type TokenUsageView = TokenUsage;

const COLUMNS: readonly [keyof Counts, string][] = [
  ["input", "Input"],
  ["output", "Output"],
  ["cache_read", "Cache read"],
  ["cache_write", "Cache write"],
];

function valid(counts: unknown): counts is Counts {
  return (
    typeof counts === "object" &&
    counts !== null &&
    COLUMNS.every(([key]) => {
      const value = (counts as Record<string, unknown>)[key];
      return Number.isSafeInteger(value) && (value as number) >= 0;
    })
  );
}

function formatTokenCount(value: number): string {
  const scaled = (divisor: number, suffix: string) => {
    const rounded = Math.round((value / divisor) * 10) / 10;
    return `${Number.isInteger(rounded) ? rounded.toFixed(0) : rounded.toFixed(1)}${suffix}`;
  };
  if (value < 1_000) return String(value);
  if (value < 999_950) return scaled(1_000, "k");
  if (value < 999_950_000) return scaled(1_000_000, "M");
  return scaled(1_000_000_000, "B");
}

const empty = (counts: Counts) => COLUMNS.every(([key]) => counts[key] === 0);

export function tokenUsageSection(view: TokenUsageView): HTMLElement | null {
  const rows: [string, Counts][] = [
    ["This agent", view.own],
    ["Live subagents", view.live_subagents],
    ["Deleted subagents", view.deleted_subagents],
    ["Total", view.total],
  ];
  if (!rows.every(([, counts]) => valid(counts))) return null;
  const section = el("section", "token-usage");
  section.setAttribute("aria-labelledby", "token-usage-title");
  const head = el("h3", "token-usage-title", "Token usage");
  head.id = "token-usage-title";
  section.append(head);
  if (typeof view.since === "number")
    section.append(
      el(
        "p",
        "token-usage-since",
        `Since ${new Date(view.since * 1000).toLocaleDateString()}`,
      ),
    );
  const table = el("table", "token-usage-table");
  const header = el("tr");
  header.append(el("th", "", ""));
  for (const [, label] of COLUMNS) header.append(el("th", "", label));
  const thead = el("thead");
  thead.append(header);
  table.append(thead);
  const tbody = el("tbody");
  for (const [label, counts] of rows) {
    if (label.endsWith("subagents") && empty(counts)) continue;
    const row = el("tr", label === "Total" ? "token-usage-total" : "");
    const name = el("th", "", label);
    name.setAttribute("scope", "row");
    row.append(name);
    for (const [key] of COLUMNS) {
      const cell = el("td", "", formatTokenCount(counts[key]));
      cell.title = `${counts[key].toLocaleString()} tokens`;
      row.append(cell);
    }
    tbody.append(row);
  }
  table.append(tbody);
  section.append(table);
  return section;
}
