# Agent transcript search

Agents search and read every agent's history, including deleted and cleared
agents, as plain text. The commands are documented in
[tools/README.md](../../tools/README.md) and `subagent.ts --help`; the
authenticated routes are in [message_search.ts](../web/message_search.ts). For
the files here, run `bun tools/code_map.ts src/search`.

## Design

SQLite is the source of truth. Each store's `session.sqlite` has a derived
`transcript.txt` beside it, live or archived, that can always be rebuilt from
SQLite. Queries run the pinned ripgrep over these files, and agents read them
with the ordinary read tool. There is no separate index, cursor database, local
mirror, warming pass or job checkpoint. A restart resumes from the files on disk.

Writing and reading run off the server event loop:

- **Live appends.** A commit publication schedules its store. When the store is
  open, its own SQLite worker
  ([sqlite_thread.worker.ts](../agents/durable/sqlite_thread.worker.ts))
  appends new entries between transactions, so there is never a second
  connection to an EXCLUSIVE-owned store. Other stores are projected in a
  search Worker. Model payloads never cross the server event loop.
- **Startup catch-up.** After listen, one owned child process pages through
  live and archived stores. It hands stores that are already open to their
  owner and gives way to focused opens and queued queries. It returns only
  counters, and process cleanup is verified when it stops.
- **Queries.** A dedicated query Worker runs ripgrep, decodes hits and reads
  freshness metadata. It never opens SQLite. The main thread only admits,
  cancels and logs.

A `.worker.ts` file runs off the server thread. Lint lets other modules import
it only as types.

## Invariants across files

- **The transcript is its own cursor.** Each segment starts with a header line
  ([transcript.ts](transcript.ts)) that holds the SQLite entry id and commit
  sequence. The writer, the restart tail read and the query hit lookup all use
  this header. Message text cannot forge one. No other cursor is stored.
- **Freshness cookies only prove readiness.** The saved state beside each store
  ([projection_state.worker.ts](projection_state.worker.ts)) shows that a
  transcript matches its database. It never supplies an append position. A
  mismatch makes synchronization verify the file or rebuild it.
- **Queries never repair or wait.** A query reads transcripts as they are, and
  never waits for catch-up. It reports a missing or possibly stale transcript
  as `incomplete`. Only synchronization writes transcripts.
- **Archived transcripts are final.** Archived stores never change, so an
  existing archived transcript marks that store as done. Catch-up and queries
  do not open its database.
- **Store moves wait for search readers.** Clear, delete, expiry, revival and
  rollback move stores only behind the rotation fence in
  [service.ts](service.ts). Admitted readers close first, and later readers wait
  until the move finishes. The protocol is modelled in
  [StoreLifecycle.tla](../../specs/tla/StoreLifecycle.tla), and
  [store_rotation_check.ts](../../tests/checks/store_rotation_check.ts) checks
  that rotations use the fence.
- **Pi entries are immutable, with increasing ids.** Projection relies on Pi's
  `entries.id` rowid and never changes Pi's schema or adds indexes. Recheck
  this when upgrading Pi. Compaction keeps every entry readable. Clear rotates
  the store and its transcript into the archive.
- **Bounded, cancellable work with no deadlines.** Searches have no time limit.
  Admission, pages, output and open files are capped. Cancelling a search stops
  ripgrep before the search releases its slot. Query text and matches are never
  logged.

## Scope

The HTTP route and CLI select targets and render results. Storage,
synchronization, searching and their metrics belong here. Performance is
measured with [search_bench.ts](../../tests/dev/search_bench.ts), not with
timing assertions in tests.
