// Formatting helpers shared by messages, documents, and the sidebar.
import { PERSON_ICON } from "./icons.js";
import "./icons.js";

// Roughly one 12em line of average-width text, without measuring layout.
export function wrapsTableText(text: string) {
  return text.trim().length > 24;
}

export function wrapMarkdownTables(fragment: DocumentFragment): void {
  for (const table of fragment.querySelectorAll("table")) {
    const longColumns = new Set<number>();
    let hasSpans = false;
    for (const row of table.rows)
      for (const cell of row.cells) {
        hasSpans ||= cell.colSpan !== 1 || cell.rowSpan !== 1;
        if (wrapsTableText(cell.textContent ?? "")) {
          longColumns.add(cell.cellIndex);
          cell.classList.add("table-wrap-text");
        }
      }
    // Spanning raw HTML cells don't have a stable column index.
    if (!hasSpans && longColumns.size)
      for (const row of table.rows)
        for (const cell of row.cells)
          if (longColumns.has(cell.cellIndex))
            cell.classList.add("table-wrap-text");
    if (table.parentElement?.classList.contains("table-scroll")) continue;
    const wrapper = document.createElement("div");
    wrapper.className = "table-scroll";
    table.before(wrapper);
    wrapper.append(table);
  }
}

// "3 👤" markup for a subagent count; "" when there are none.
export const kidsBadge = (n: number): string =>
  n > 0 ? `${n} ${PERSON_ICON}` : "";

export function relTime(ts: number): string {
  const s = Math.max(0, Date.now() / 1000 - ts);
  if (s < 60) return "now";
  if (s < 3600) return Math.floor(s / 60) + "m";
  if (s < 86400) return Math.floor(s / 3600) + "h";
  return Math.floor(s / 86400) + "d";
}
