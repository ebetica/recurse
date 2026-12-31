// The active branch as seen by tool reviewers.
import { CompactionEntry, type ContextView } from "@earendil-works/pi-durable";
import { withCurrentToolNames } from "../permissions";
import type { Points } from "../shared/extension_points";

type ReviewRow = Awaited<
  ReturnType<Parameters<Points["tool.review"]>[1]["rows"]>
>[number];

// Project the active context as Pi evidence rows. Evidence starts at the
// nearest compaction; its verbatim retained entries are not evidence.
export function reviewRows(view: ContextView): ReviewRow[] {
  const rows: ReviewRow[] = [];
  const head = view.entries[0];
  const compacted = head !== undefined && head.kind === CompactionEntry.kind;
  let parentId: string | null = null;
  view.entries.forEach((entry, index) => {
    if (compacted && entry !== head && entry.id < head.id) return;
    const messages: readonly unknown[] =
      entry === head && compacted
        ? [undefined]
        : (view.contributions[index] ?? []);
    messages.forEach((message, part) => {
      const id = part === 0 ? String(entry.id) : `${entry.id}#${part}`;
      if (message === undefined)
        rows.push({ type: "compaction", id, parentId });
      else
        rows.push({
          type: "message",
          id,
          parentId,
          message: withCurrentToolNames(message),
        });
      parentId = id;
    });
  });
  return rows;
}
