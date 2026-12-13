# Agents: the tree and each agent's lifecycle

This directory owns the agent tree and its lifecycle: creation, message
delivery, stopping, deletion and revival. Pi Durable runs each conversation's
turns ([durable/README.md](durable/README.md)); the browser reads bounded
conversation views through [view/README.md](view/README.md).

**Source files:** [instance.ts](instance.ts) wires the parts together;
[supervisor/](supervisor/) owns collection lifecycle, delivery and
[bounded reads](supervisor/reads.ts);
[lifecycle/](lifecycle/README.md) owns admission leases and retry state;
[agent_tree.ts](agent_tree.ts) owns tree operations;
[runtime/agent_node.ts](runtime/agent_node.ts) owns one agent's admission and
controls; [runtime/context_usage.ts](runtime/context_usage.ts) projects retained
usage for the tree and API; [storage/token_usage.ts](storage/token_usage.ts) keeps each
agent's lifetime token counts and folds deleted subagents into their parent;
[storage/](storage/README.md) owns agent and
conversation records;
[reconciler.ts](reconciler.ts) retries deferred work;
[reap_history.ts](reap_history.ts) retains deleted history; and
[worktree_holders.ts](worktree_holders.ts) tracks worktree holders. An explicit
spawn checkout belongs to the placement environment; an inherited workdir
alone does not tell a remote agent where to start.

## Ownership and delivery

HTTP routes and CLIs ask the supervisor to act; they do not run agents.
[Service create](supervisor/create.ts) checks quotas and writes bindings under
one lifecycle lease, then shows the conversation only after its row is
committed. No reader sees an unbound row or opens a Harness for a row a crash
could lose, and a failed attempt rolls back only the row, bindings, scratch and
worktree hold it created. Cancellation stops the caller's wait, not the transaction. Each
node owns its queued input and controls, while Durable owns the Harness and turns. Work survives a browser disconnect. Worker threads handle storage
and other I/O, not mutations of nodes or Harnesses. Closed agent databases and
optional journals retire in the trash Worker, which pins their parent before
file discovery and closes its descriptors before returning. The caller fences
recreation until retirement completes. Generated tool
instructions check repository paths asynchronously at request boundaries.
[The tree view](tree_view.ts) composes detached metadata and live state when
records or runtime state change. Sidebar reads reuse the
[shared Agent projection](../shared/agent_metadata/README.md) and cached tree rows;
prompt digests capture the same inputs at the request boundary.
The tree projection notifies visible browsers when admitted tags change. Tag
mutations publish that in-memory change before awaiting their durable flush;
HTTP success still means the flush completed. Unread replies persist with
conversation metadata so opening a conversation acknowledges them across devices.
[Run reports](instance.ts) save the failure flag with the reply timestamp so the tree
never reads transcripts. Only agents reporting to the operator mark replies unread.
Replaying a report does not mark a read reply unread.
[Reply image checks](reply_image_notice.ts) share Markdown and path resolution
with previews, but never read file contents. While safety review is ON, an idle
conversation gets one reviewed repair input from Recurse that starts a turn; the
repair's own reply never asks for another. With review OFF, or for a repair's
reply, a note is stored for the next turn instead; it cannot start one.

A send is queued for persistence and handed to Pi without waiting for storage.
After a restart, uncertain dispatch requires an operator decision to retry or
dismiss; Recurse does not infer delivery from Pi history or promise exactly-once
delivery. See [runtime/agent_node.ts](runtime/agent_node.ts) and
[reconciler.ts](reconciler.ts).

## Lifecycle

Stop, clear and compact have distinct ordering boundaries. Deletion fences
admission first, then background teardown quiets the agent, retires its files
and removes its state. A failure stays visible for retry. If SQLite reports a
damaged conversation database during close, cleanup cannot be verified. The
agent stays fenced with its files in place. Only another deletion request
or server startup retries it, not a periodic retry of its parent. Failed history
archiving logs a native error code and shows it in the latest deletion status;
exception messages, custom error names and filesystem paths are not exposed.
A pause replaces stale deletion progress; transient failures retain earlier
status context and replace the previous deferral note. Startup gates actions
until the collection is ready; maintenance is separate from request handling.
Shutdown closes admission and waits for owned tasks and process cleanup.
[Admission](lifecycle/mutation_guard.ts) tries the in-process reservation before deadline
refusal and attempts the kernel lock even after slow file preparation. An expired
budget permits an uncontended lease, not waiting on another holder. The bounded
[agent tree model](../../specs/tla/tree/README.md) checks both boundaries,
nested tokens, close-before-release ordering and the tree operations under the
lease.
Reaped-history publication uses asynchronous hard links and renames, never copying
live stores. Publications serialize per conversation and day, recovering only that
conversation's temporary record; unrelated residue expires with its partition.
Scratch, sidecar, startup residue and staging retirement use the existing
descriptor-pinned trash Worker. Orphan batches share one Worker per pass,
isolate filesystem errors and settle before their caller releases ownership.
Date-partition expiry runs through the trash Worker client: descriptor-relative
scans and retirement stay off the main thread, and maintenance ownership lasts
until the result returns. Completed synchronous maintenance work is attributed
by bounded wall-time spans, without native CPU-accounting reads. Environment
setup also attributes concrete filesystem invocation prefixes and native lock
attempts/releases; promise completion and guard/retry waits remain excluded. See
[supervisor/lifecycle.ts](supervisor/lifecycle.ts),
[supervisor/reap.ts](supervisor/reap.ts) and
[../process_lifecycle.ts](../process_lifecycle.ts).

Each agent records its model and reasoning when its effort level is chosen,
including creation. Ladder edits affect new agents and later level choices;
choosing the same level again refreshes the recorded pair. Turns and compaction
use that pair without falling back. The recorded startup model-choice migration
freezes existing agents from the then-current ladder, resuming partial writes
without retuning them. Safety review and automatic naming still follow live level 1.

File-defined provider models require an operator-selected model or a saved
Settings effort level. Child defaults never inherit a file-provider model pin.

Taking or returning operator control stores a platform note for the agent and
its parent without waking idle recipients, except that a return of control
starts a parent turn so the parent can direct the agent again. Setting the same control state again
does not add a note.

Revival moves closed storage before publishing its conversation record. A
failed creation rolls storage back only before publication; a published
destination stays intact for readers and a later retry.

Tree moves preserve the agent’s subtree and worktree. A null destination parent
makes the agent top-level; missing parents, cycles and moves involving side
conversations are rejected.
Tree memory scope follows the current root; moving or reviving an agent can
change it. Agent state, Durable transcripts and retained history have separate
owners and lifetimes.

## Rules for changes

- Keep one owner per fact; lower layers never import coordination owners or HTTP.
- Keep database and file waits off the send path. Report overload and write
  failures rather than silently dropping input.
- Fence before teardown; late results must not recreate a deleted agent.
- Verify cleanup by its effect, including process groups and retired files.
- Do not expose unauthenticated routes during startup or replace state after
  a failed import. Read [reconciler.ts](reconciler.ts) before changing retries.
