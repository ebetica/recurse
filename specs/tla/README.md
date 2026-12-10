# Lifecycle models

Bounded models, not refinement. Controls restore failures.

## Source files

- [StoreLifecycle.tla](StoreLifecycle.tla), [cfg](StoreLifecycle.cfg): store protocol.
- [Background shells](shell/README.md): a shell's output pins, eviction,
  store record, handoff to its durable task, notices and restart recovery.
- [Thread viewport](viewport/README.md): one page's thread scroll holds,
  jumps and the reader's scrolls.
- [Remote relay](relay/README.md): one home–remote connection's sends,
  polls, sleep answers and key revocation.
- [Conversation run](conversation/README.md): one conversation's sends (queue,
  steer, Stop, reload), cache warming/idle compaction and unread dot.
- [Agent tree](tree/README.md): the tree lifecycle lease (reservation, flock,
  deadlines) and the creates, moves and subtree deletions under it.
- [Permission sets](permissions/README.md): sets that subagents can only
  narrow, copied at creation, and the checks that admit tool calls, messages,
  creates, edits, moves and revives.
- [rotation_bug.ts](../../tests/dev/rotation_bug.ts): real rename with an open SQLite
  reader, the store trace check's negative control.
- [check.sh](check.sh): pinned tools; runs every row of [cases.txt](cases.txt),
  the table of each model's cases, controls and trace checks.

## Run

```sh
tests/check.sh tla                # bulk-only stage, also included in all
specs/tla/check.sh                # standalone: all models and negative controls
specs/tla/check.sh store          # store model; its controls
specs/tla/check.sh shell          # background-shell model; shell-* controls
specs/tla/check.sh tree           # agent-tree cases and controls
specs/tla/check.sh viewport       # scroll-hold design and its controls
specs/tla/check.sh conversation   # conversation-run cases and controls
specs/tla/check.sh relay          # remote-relay model; relay-* controls
specs/tla/check.sh permissions    # permission-set model; permissions-* controls
specs/tla/check.sh [store-|conversation-|tree-|shell-|relay-|viewport-]trace  # real tests conform
```

Needs Bash, GNU timeout, prlimit and `bun install`: [check.sh](check.sh) runs
the exact-pinned `everystate` package's native binary (TLC-compatible output and
exit codes; no Java). Configs and logs stay in `RECURSE_AGENT_TMPDIR` or private
`TMPDIR`. Each case gets 110s and 3 GiB of address space (everystate reserves a
1 GiB stack). Controls must exit 12 with the expected
invariant; other failures fail.

## Store correspondence

The code is the correspondence, as for [conversation runs](conversation/README.md): each
logged action is a `modelStep("StoreLifecycle", ...)` at the code site that takes
it, one trace per store path and process, and `check.sh store-trace` conforms the
traces of the cold-view/clear, archive, deletion and search tests. A page lease
records its release when its connection starts closing; the owner's open
connection keeps a rename out until it closes. `Restart` is environmental. Bug
flags restore historical failures, not current behavior.

### Store bounds and assumptions

Bounds: two stores/worker slots/generations, one lease/rotation, **two commits
total** across either generation/file. `(store, generation)` is an inode;
commits are verification/data versions. Retained clear/archive `Rename`
preserves commits; unretained deletion and archive expiry `Retire` discards them.
`ColdViewBug`: independent connections, stale owner reuse.

`AdmitRead` precedes native open without owners or during transactions too.
`OpenRead` may finish behind a fence; rename drains pending leases. Leases span
writes; read/sync/close wait for transactions. Reservation/exit collapse into
native open/close. `Sync` atomically publishes projection/verification identity.

Invariants check moved reads, retained commits, single/current owners and
closed connections at rename. `Exclusive` changes only the
native-reader crash prerequisite, not SQLite's `walFindFrame` mechanism. Normal
mode is a comparison, not a production setting.

Power loss, torn multi-file moves, external processes, SQLite locking/WAL
internals, native read-only fallback and IPC/open/close failures are excluded.
The bounded check has one lease; traces have as many as they record. The launcher lock
excludes a second server. Commits are atomic and survive process restart by
assumption, matching WAL/NORMAL's process-crash contract, not power-loss durability.

### Store controls

The runner prints counts and durations (one worker, seed 1, fingerprint polynomial
0). Both fixed modes, `fixed-exclusive` and `fixed-normal`, must exhaust with
all invariants; diagnostics must fail their named invariant:

| Case          | Expected property        | Change                           |
| ------------- | ------------------------ | -------------------------------- |
| `cold`        | `RotationClosed`         | `ColdViewBug`.                   |
| `search`      | `RotationClosed`         | `SearchFenceBug`.                |
| `cold-read`   | `NoReadMoved`            | `ColdViewBug`.                   |
| `search-read` | `NoReadMoved`            | `SearchFenceBug`.                |
| `cold-reopen` | `OwnerConnectionCurrent` | `ColdViewBug`.                   |
| `native`      | `NoNativeRenameCrash`    | `ColdViewBug` in exclusive mode. |

## Rules for changes

Update actions, assumptions and correspondence when await/queue/pin/lease/
identity/ownership/rotation boundaries change. Controls must fail by name.
Exhaust each store mode under two minutes. Relay and conversation runs assume
fairness for liveness. Deadlock checks are off: failure/restart/stuttering
can defer progress.

Review against owning headers and real-path tests:
[store workers](../../tests/backend/durable_sqlite_worker.test.ts),
[cold view/clear](../../tests/backend/durable_deliver.test.ts),
[archive](../../tests/backend/agent_archive.test.ts) and
[search](../../tests/backend/message_search_fuzz.test.ts).
