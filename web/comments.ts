// Staged notes share the conversation's session retention with composer text.
// Only the floating editor can lose uncommitted changes on navigation. Chat
// lists the original quotes even when a document is no longer available.
import { html, render } from "lit";
import { can, guest } from "./access.js";
import { askToConfirm } from "./confirm-dialog.js";
import { conversationUiState } from "./conversation-ui-state/index.js";
import { state } from "./state.js";

interface CommentSource {
  count(): number;
  preview(): string;
  discard(): void;
  editing?(): boolean;
  cancel?(): void;
}
const sources = new Set<CommentSource>();
export function registerCommentSource(src: CommentSource): void {
  sources.add(src);
}

/** Keep live objects (notably crops) only while this session owner is retained. */
export function stagedComments<T>(
  source: "document-comments" | "changes-comments",
  restore: (values: unknown[], owner: string) => T,
  snapshot: (value: T) => unknown[],
  dispose: (value: T) => void = () => {},
) {
  const key = guest ? "guest." + source : source;
  const live = conversationUiState.ownerResource<{
    notes: T;
    volatile: boolean;
  }>(({ notes }) => dispose(notes));
  volatileChecks.push(
    () =>
      conversationUiState.hasUnpersistedPaneState(key) ||
      live.entries().some(([, item]) => item.volatile),
  );
  const get = (owner: string) => {
    const cached = live.get(owner);
    if (cached) return cached.notes;
    const raw =
      can("message") && conversationUiState.paneState(owner, key, 1, "session");
    const notes = restore(Array.isArray(raw) ? raw : [], owner);
    live.set(owner, { notes, volatile: false });
    return notes;
  };
  function save(owner: string) {
    const item = live.get(owner);
    if (!item) return;
    item.volatile = !conversationUiState.setPaneState(
      owner,
      key,
      1,
      "session",
      snapshot(item.notes),
    );
    // Don't resurrect an earlier draft after a batch outgrows the session record.
    if (item.volatile)
      conversationUiState.setPaneState(owner, key, 1, "session", []);
    if (owner === state.selectedId) showPendingComments();
  }
  return { get, save };
}
const volatileChecks: (() => boolean)[] = [];
export function pendingCommentCount(includeEditor = true): number {
  if (!can("message")) return 0;
  let count = 0;
  for (const source of sources)
    count += source.count() + (includeEditor && source.editing?.() ? 1 : 0);
  return count;
}

export function showPendingComments(): void {
  const count = pendingCommentCount(false);
  let host = document.getElementById("pending-comments");
  if (!count) return host?.remove();
  if (!host) {
    host = document.createElement("div");
    host.id = "pending-comments";
    document.getElementById("attachments")?.before(host);
  }
  const owner = state.selectedId;
  const clear = () =>
    confirmDiscard(count, () => {
      if (state.selectedId !== owner) return;
      for (const src of sources) src.discard();
      showPendingComments();
    });
  render(
    html`<details @toggle=${showPendingComments}>
      <summary>
        ${count === 1 ? "1 unsent comment" : `${count} unsent comments`}
      </summary>
      <div>
        Send from the original document or Changes. If the source has changed or
        disappeared, copy the text below into Chat.
      </div>
      ${host.querySelector("details[open]") &&
      Array.from(sources, (s) => s.preview())
        .filter(Boolean)
        .map((text) => html`<p>${text}</p>`)}
      <button
        class="btn quiet"
        ?disabled=${[...sources].some((source) => source.editing?.())}
        @click=${clear}
      >
        Discard all comments
      </button>
    </details>`,
    host,
  );
}

let asking = false;
export function confirmDiscard(n: number, discard: () => void): boolean {
  if (!n) return true;
  if (asking) return false;
  asking = true;
  void askToConfirm({
    title:
      n === 1 ? "Discard 1 unsent comment?" : `Discard ${n} unsent comments?`,
    keep: "Keep comments",
    confirm: "Discard",
  }).then((ok) => {
    asking = false;
    if (ok) discard();
  });
  return false;
}

export function guardLeaveComments(retry: () => void): boolean {
  for (const source of sources) {
    if (source.editing?.())
      return confirmDiscard(1, () => {
        source.cancel?.();
        retry();
      });
  }
  return true;
}

export function hasUnsavedComments(): boolean {
  conversationUiState.flush();
  return (
    [...sources].some((s) => s.editing?.()) ||
    volatileChecks.some((check) => check())
  );
}

addEventListener("beforeunload", (e: BeforeUnloadEvent) => {
  if (hasUnsavedComments()) {
    e.preventDefault();
    e.returnValue = "";
  }
});
