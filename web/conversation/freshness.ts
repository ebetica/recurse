// Tracks whether cached content is refreshing or a cold switch is loading.
// Transient failures retry; terminal failures stay until the next selection.

type FreshnessState =
  | { id: string | null; phase: "fresh" | "refreshing" | "loading" }
  | { id: string; phase: "unavailable"; message: string };

export const FRESH: FreshnessState = { id: null, phase: "fresh" };

export const focusedRead: {
  freshness: FreshnessState;
  /** Stop stays detached until the focused read applies. */
  stopReadAuthoritativeId: string | null;
} = { freshness: FRESH, stopReadAuthoritativeId: null };

export function unavailableReason(id: string): string | null {
  const current = focusedRead.freshness;
  return current.id === id && current.phase === "unavailable"
    ? current.message
    : null;
}

/** Opening `id`, having painted (or not) its cached thread. */
export function conversationSwitched(
  id: string,
  paintedFromCache: boolean,
): FreshnessState {
  return { id, phase: paintedFromCache ? "refreshing" : "loading" };
}

/** The authoritative read for `id` was applied. */
function refreshApplied(current: FreshnessState, id: string): FreshnessState {
  return current.id === id ? FRESH : current;
}

/** The authoritative read for `id` failed; the poll loop retries. */
function refreshFailed(current: FreshnessState, id: string): FreshnessState {
  return current.id === id && current.phase === "refreshing" ? FRESH : current;
}

export function noteRefreshFailed(id: string): void {
  focusedRead.freshness = refreshFailed(focusedRead.freshness, id);
}

export function noteRefreshApplied(id: string): void {
  focusedRead.freshness = refreshApplied(focusedRead.freshness, id);
}

/** What to show for the conversation currently selected. */
export function phaseFor(
  current: FreshnessState,
  selectedId: string,
): FreshnessState["phase"] {
  return current.id === selectedId ? current.phase : "fresh";
}
