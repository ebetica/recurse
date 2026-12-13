# Artifacts

## Source files

- [index.ts](index.ts) exposes the comment outbox.
- [pane.ts](pane.ts) owns the list and selection; [artifact-detail.ts](artifact-detail.ts)
  and [content-view.ts](content-view.ts) display the selected version.
- [selection-comments.ts](selection-comments.ts) and [comment-bar.ts](comment-bar.ts)
  manage comment drafts and cards. [comment-outbox.ts](comment-outbox.ts) persists
  sends, [crop-store.ts](crop-store.ts) stores crop bytes, and [send-lock](send-lock/README.md)
  coordinates sends across tabs.
- [file-links.ts](file-links.ts) previews version-pinned non-Markdown siblings.

## Comments

Artifact and image comments persist original crops for background send and
retry. A gallery submission stores one snapshot so retry cannot split the
operator’s comments into separate turns. App startup supplies rendering and connects the comment outbox to the
thread; panes own actions. [Quote text](../comments/selection-text/README.md)
limits quote length. Source highlighting waits while a selection draft owns the
viewer. Send controls stay outside native selections, including ones added
later. [Text selection](selection-comments.ts) can finish when the browser
cancels the touch for a native long-press. Scrolling still suppresses new offers.

Staged comments use [conversation session state](../comments.ts) so switching
agents, following a link or reloading does not discard the batch. Quotes,
revision IDs and box coordinates survive reload. Live crops use the same
bounded owner lifecycle; a missing original crop must not be reconstructed
from a changed inline image. The send outbox owns crops after submission.

Selecting text leaves it available to copy without creating an unsent comment.
Typing in the same pane counts the draft and focuses the
comment field before pane shortcuts can run. New comments focus their cards. Click an Artifact highlight or press Enter or
Space on it to edit. Links still navigate; use cards for overlapping or
link-only highlights. Save updates the comment; Cancel or Escape keeps its text.
Finish editing before sending. Cmd/Ctrl+Enter stages a draft without opening the
list and focuses the viewer; press again to send.

## Submission and navigation

Submission keeps the Artifact pane or tab open; other viewers close. Reopening
retains position without reloading unchanged documents. See [image previews](../image-preview/README.md)
for preview gestures.

Without Web Locks, the send lock serializes composer and comment uploads, sends
and discards in a separate IndexedDB readwrite transaction that does not block
crop storage. Pending requests keep transaction ownership, not an expiring lease.
The outbox rechecks ownership after awaits; server idempotency handles crash
recovery.

Discovery never opens the Artifacts pane; clicks and saved layouts do. Markdown
pages share the Artifact pane and its browser history, so a page link does not
change the selected Artifact. A historical page link identifies its published
version so it opens the same revision in another tab. Other files use the shared
[Files](../files/README.md) viewers. A list refresh can temporarily omit the
open Artifact; [the list cache](list-cache.ts) preserves it unless the server
confirms its deletion. A confirmed deletion removes the preview without
removing unsent comments. Previews and version restores share
[error handling](list-cache.ts) so both can show the server’s instructions when
Artifacts are unavailable.

The [document review action](../document-review.ts) shares the pane’s bottom
edge with the comment controls so both stay reachable while reading.

## Rules for changes

Keep pending comments, crop bytes and recipient identity intact until send or
discard settles. Keep pane actions separate from background discovery and
submission.
