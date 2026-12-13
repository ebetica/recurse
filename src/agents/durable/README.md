# Turns, prompts and compaction (Pi Durable)

Pi Durable gives each conversation one Harness for storage, input, request
capture and run reports. Pi owns the turn, tool calls and request boundaries;
Recurse admits input, [projects live state](../view/README.md) and reports
runs. Runs outlive HTTP requests.

## Where things live

- [host/](host/README.md) owns Harness lifecycles: opening, recovery,
  admission, clear, close, promotion, cold history, the tool registry and
  where tools run.
- [model_selection/](model_selection/) resolves model choices, which never
  fall back; [models.ts](models.ts) resolves models and masks keys. Settings
  owns credentials.
- [stopping_error/](stopping_error/) is the shared refusal that fences
  admission; [run_state_clock.ts](run_state_clock.ts) stamps snapshots.
- Storage files: [sqlite_worker.ts](sqlite_worker.ts) and its
  [thread](sqlite_thread.worker.ts), [archive.ts](archive.ts),
  [import_archive.ts](import_archive.ts) and the revive files.
- Prompts and capture: [prompt_resources.ts](prompt_resources.ts),
  [prompt_sections.ts](prompt_sections.ts),
  [../runtime/prompts.ts](../runtime/prompts.ts),
  [request_capture.ts](request_capture.ts) and its
  [serialization worker](request_capture_worker.ts),
  [system_order.ts](system_order.ts) and [refusals.ts](refusals.ts).
- Live state and reports: [follow.ts](follow.ts),
  [durable_rows.ts](durable_rows.ts), [report.ts](report.ts),
  [report_holds.ts](report_holds.ts), [reply_times.ts](reply_times.ts),
  [activity.ts](activity.ts) and [failure_log.ts](failure_log.ts).
- [side_conversations.ts](side_conversations.ts) and
  [promotion](host/promotion.ts) manage forks; the
  [compaction extension](../../extensions/core/context/durable-compaction.ts)
  manages context summaries.

## Storage files

SQLite work is off the event loop, in one lazy worker per database, so a busy
database does not delay another. Connections to the same database share its
worker; the last close stops it. Shutdown fences new page calls, drains
admitted reads and waits for worker exit. Dead-worker replacement and failed
open/close cleanup also wait for exit. A failed native close poisons the owner
rather than releasing a live connection. Stores use WAL with exclusive locking:
one native connection and transaction queue serve the store's logical handles,
keeping the WAL index in heap instead of a shared-memory file. Search
projections use that same worker connection.

Store rotation waits for admitted, bounded storage-page calls to close their
connections, logging each holder and the elapsed wait; it never leases an idle
view or waits for a client to consume output. Search admission stays fenced
through final sync, owner-handle close and archive rename, so later searches
cannot retain the old database across rotation. Archive expiry, revival and
revival rollback share that fence; moves fence both source and destination.
The final retirement rename stays fenced even for service conversations and
stores without an archive key; skipping archival never skips reader draining.
Retirement runs in the descriptor-pinned trash Worker, and its completion stays
inside the storage fence. Import staging and promotion cleanup await it too.
Retained stores move their search sidecar with SQLite files after final sync;
search service cleanup finishes before the archive index closes.

Read-only handles reject writes. Cold live views and search use a writable
exclusive owner with a logical read-only guard, so page reads avoid lock RPCs
before a Harness opens. Every logical reader shares an existing owner. Cold
archived stores, explicit native-read-only requests and unwritable live stores
may use native read-only connections only without an open EXCLUSIVE owner.
External direct SQLite readers and backup tools must wait for every connection
to close before opening or moving a store. WAL/NORMAL retains process-crash
durability; power loss can lose the latest commit. Checkpoint/close refreshes
an already-current search projection's source cookie after the connection
closes; unknown database replacements still require verification. Native
read-only connections do not change journal settings or checkpoint on close.

## Prompts and context

Prompt resources and Recurse sections form the model's system context.
[Skill discovery](../../coding_backend/skills.ts) supplies Pi's default and
Agent Skills locations to both autocomplete and each fresh request, including
subagents. Names, full descriptions and file paths are advertised; skill bodies
are read on demand. Resource reads do not reuse the tree's skill-context cache.
Tool instructions resolve asynchronously before the detached snapshot is
rendered. Message provenance is separate from user text
([../runtime/prompt_stamp.ts](../runtime/prompt_stamp.ts)).

[request_capture.ts](request_capture.ts) snapshots before provider mutation.
One lazy host Worker encodes context and images off-loop. Captures exclude
callbacks, AbortSignal, credential overrides, transport headers and
credential-bearing model metadata. Inspection and idle files await exact JSON;
failures reject inspection instead of serving stale data. Shutdown drains the
worker. The capture snapshot timing measures the handoff, not encoding. Safety
reviews keep separate latest request/reply snapshots for operator inspection
using the same worker and idle files. They never feed cache warming; failures
log only the conversation id and never change verdicts. Side deletion drops
captures.

The [cache-warming extension](../../extensions/extra/cache-warm/README.md)
replays the last captured main-model request while live work remains, and can
compact long idle contexts before cache expiry.

## Compaction

Compaction summarizes older context without deleting stored history. Signed-in
ChatGPT (Codex) models always use encrypted server compaction. Model/account
changes and rejected items replace the item with a notice naming the full
transcript instead of summarizing; failed compaction calls use the normal
readable-summary path. Other
providers continue to use readable summaries.
[refusals.ts](refusals.ts) excludes refused runs from later model requests
while retaining them in history. If a crash interrupts the refusal commit, the
next request restores the uncommitted omission before request transforms.
Codemode and MCP tools use the same safety policy as direct tool calls.

## Side conversations

A side conversation is a read-only fork in its parent's Harness, with its own
agent record and live projection. Its tools are guarded even for nested calls;
only an explicit, reviewed return can send instructions to the parent.
Promotion copies an idle fork into a child conversation, preserving model
content except for remapped internal server-compaction history boundaries.
Promoted server-only markers get the transcript notice because encrypted
checkpoint documents are not copied. See
[side_conversations.ts](side_conversations.ts), [follow.ts](follow.ts) and
[promotion](host/promotion.ts).

## Rules for changes

- Everything sent to a model stays inspectable through request capture.
- Prompt rendering takes supplied context and returns exact text; it does no
  I/O or owner lookup. Provenance is rendered in one place.
- Model and prompt changes apply at request boundaries. Platform notes are
  best effort and never block fresh input.
- Summary requests never replace the captured turn request. Persisted entry
  kinds keep their names across upgrades.
- Recurse adds visible error rows for interrupted replies and compactions; it
  never aborts or retries Pi tasks.
- The activity marker is a keepalive hint; recovery reads storage, never the
  marker.
- Pi Durable storage stays on the server's private disk.
