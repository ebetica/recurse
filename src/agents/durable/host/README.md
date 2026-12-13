# Harness host

The host opens, admits work to, clears and closes each conversation's Harness.
It is one folder because these steps share one per-conversation lifecycle and
its fences. Storage files and prompts are described in the
[Durable README](../README.md).

## Opening and recovery

[open.ts](open.ts) opens a Harness on demand or for recovery. Side forks share
its registry. A remote worktree spawn seeds the checkout in the environment’s
cwd document when the root is created. Reopening must preserve later directory
changes, even if the agent has switched environments. Startup [recovery](recovery.ts) reads live task indexes,
root/side inboxes and the report cursor without constructing a Harness. Only
unfinished tasks, queued input, undelivered reports, pending clears, revivals
or promotions reopen; idle conversations remain lazy. Unknown or older storage
opens normally so inspection failures never suppress recovery. Open phases are
wall time, including awaits, and feed the
[stall diagnostics](../../../observability/README.md).

## Admission and clear

Send and clear share [submission.ts](submission.ts). Explicit interrupt sends
check the committed request ledger inside serialized admission before stopping
a run; retrying an accepted request cannot abort its replacement. Input held by
a clear is appended and persisted before Stop can let rotation proceed; that
Stop is fenced to the original opened storage and run, since fresh storage may
reuse task ids. The admission callback reports whether a run was stopped, false
for a replay. [clear.ts](clear.ts), [close.ts](close.ts) and
[archive.ts](../archive.ts) handle storage rotation, closing and retained
history. A failed Pi session seals reads, but keeps the storage error as its
cause. [Deletion](delete.ts) distinguishes SQLite damage from a transient
close failure without treating either as proof that cleanup succeeded.

Idle Stop snapshots shell and script tasks before checking for a live run.
A foreground codemode script is already a conversation task, so a check before
the snapshot alone could cancel a new turn’s script. Cleanup uses only the
inspected IDs, even when a turn starts after the check.

## Reading without opening

History for an unopened idle conversation uses a page-scoped, read-only Pi
storage and document reader ([view.ts](view.ts)), without creating tools,
loading the agent environment or recovering tasks. A ready Harness serves live
history. A conversation already marked for deletion returns an unavailable
history window without opening storage; focused event reads return 503 until
its record is gone. Shutdown still refuses reads with the server-stopping
response. Missing stores, unfinished runs, queued input, pending clears and
older schemas use the normal open; sends still open and recover the Harness
before admitting work. File collections resolve without loading the tool
environment.

## Tools offered to the model

[registry.ts](registry.ts) wraps Pi's tools: wrappers shorten Pi-owned
model-facing descriptions, while Pi's parameter schemas and execution stay
unchanged. Native codemode usage goes in the tool description, and the codemode
section lists script-only tool names without schemas. The Artifact tool and the
settings tool are native model tools and remain callable from scripts;
on-demand MCP tools appear only by server in the MCP servers section.

## Where tools run

Agent file tools (read, write, edit and codemode's calls) reach files through
a pi-env daemon that is a child of the server ([local_environment.ts](local_environment.ts)).
Each open Harness has one lazy connection, closed with the Harness. The daemon
exits when its stdin ends, so it never outlives the server, and it runs this
install's package copy, never one found on PATH.

Hooks and file search run on the host's local pi-env daemon ([host.ts](host.ts)).
Their groups die with that daemon when the server exits.
