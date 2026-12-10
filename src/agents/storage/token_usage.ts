// Lifetime model token counts: each agent record keeps its own (`token_usage`,
// surviving Clear and compaction) and the folded totals of its deleted
// subagents (`deleted_subagent_usage`). Subtree totals add live descendants'
// records at read time, so a read costs O(live subtree), never history.
import type { TokenCounts, TokenUsage } from "../../shared/inspector_types";

type Rec = Record<string, unknown>;

const TOKEN_KEYS = ["input", "output", "cache_read", "cache_write"] as const;
export type { TokenCounts };

/** Records created before this (epoch seconds) were tracked only from then. */
const TRACKING_STARTED = Date.UTC(2026, 11, 4) / 1000;

const PI_KEYS: Record<keyof TokenCounts, string> = {
  input: "input",
  output: "output",
  cache_read: "cacheRead",
  cache_write: "cacheWrite",
};

const count = (value: unknown): number =>
  Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : 0;

const zeroCounts = (): TokenCounts => ({
  input: 0,
  output: 0,
  cache_read: 0,
  cache_write: 0,
});

/** A stored counter, or zeros for a missing or malformed one. */
export function storedCounts(value: unknown): TokenCounts {
  const out = zeroCounts();
  if (typeof value === "object" && value !== null)
    for (const key of TOKEN_KEYS) out[key] = count((value as Rec)[key]);
  return out;
}

/** One Pi assistant message's provider usage, or null when unreported. */
export function piUsageCounts(usage: unknown): TokenCounts | null {
  if (typeof usage !== "object" || usage === null) return null;
  const out = zeroCounts();
  for (const key of TOKEN_KEYS) out[key] = count((usage as Rec)[PI_KEYS[key]]);
  return out;
}

export function addCounts(a: TokenCounts, b: TokenCounts): TokenCounts {
  const out = zeroCounts();
  for (const key of TOKEN_KEYS) out[key] = a[key] + b[key];
  return out;
}

/** An agent's own plus its deleted subagents' totals: what reaping it folds up. */
export function recordTotal(record: Rec): TokenCounts {
  return addCounts(
    storedCounts(record.token_usage),
    storedCounts(record.deleted_subagent_usage),
  );
}

/** The next `token_usage` value after one reply; `now` in epoch seconds. */
export function addReply(stored: unknown, reply: TokenCounts, now: number) {
  const since =
    typeof stored === "object" &&
    stored !== null &&
    typeof (stored as Rec).since === "number"
      ? ((stored as Rec).since as number)
      : now;
  return { ...addCounts(storedCounts(stored), reply), since };
}

/** When tracking began for a record created before it shipped, else null. */
function partialSince(record: Rec): number | null {
  const created = record.created;
  if (typeof created !== "number" || created >= TRACKING_STARTED) return null;
  const since = (record.token_usage as Rec | undefined)?.since;
  return typeof since === "number" ? since : TRACKING_STARTED;
}

/** `root` first, then its live descendants (ConversationStore.subtree). */
export function tokenUsageView(
  root: Rec,
  descendants: readonly Rec[],
): TokenUsage {
  let live = zeroCounts();
  let since = partialSince(root);
  for (const record of descendants) {
    live = addCounts(live, storedCounts(record.token_usage));
    const partial = partialSince(record);
    if (partial !== null) since = Math.max(since ?? partial, partial);
  }
  const own = storedCounts(root.token_usage);
  const deleted = descendants.reduce<TokenCounts>(
    (sum, record) =>
      addCounts(sum, storedCounts(record.deleted_subagent_usage)),
    storedCounts(root.deleted_subagent_usage),
  );
  return {
    own,
    live_subagents: live,
    deleted_subagents: deleted,
    total: addCounts(own, addCounts(live, deleted)),
    since,
  };
}
