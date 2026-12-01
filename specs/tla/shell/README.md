# Background shells

## Source files

- [ShellHandoff.tla](ShellHandoff.tla), [configuration](ShellHandoff.cfg): one
  shell of a conversation's registry, from registration until its group is
  proven gone, its record removed and its completion delivered.
- [Runner](../check.sh): `specs/tla/check.sh shell` runs the fixed case and
  every `shell-` control below ([cases.txt](../cases.txt) lists them).
  Each case has a 110-second deadline, one worker and 3 GiB of address space.

## Why this model

A background shell has several owners at once: the registry pins its log
while output is read and evicts it later, the shell store keeps an atomic
record that restart recovery reads, the bash call watches it and hands its
group to a durable shell task, and that task posts the completion notice. The
failures worth checking cross those owners: a log deleted under a reader, a
task created before its ownership record is written, or a completion
acknowledged in the store while nobody is left to post it. One model keeps
all of them for one shell; shells of a registry interact only through the
eviction cap and store pruning, which the model takes as nondeterministic.

Each action except Crash is a model step at the code site that takes it,
which [the model-step check](../../../tests/checks/model_steps.ts) requires.
`bash specs/tla/check.sh shell-trace` runs
[the trace check](../../../tests/dev/model_trace.ts): it records the
completion, monitor, stop-processes, retrying-stop, eviction and SIGKILL tests
of [Durable shell tasks](../../../tests/extensions/core/shells/durable.test.ts),
[recovery](../../../tests/extensions/core/shells/recovery.test.ts) and
[the Durable host](../../../tests/backend/durable_host.test.ts), and conforms
one trace per shell with `everystate conform` and no hidden steps. A shell's
traces from successive host processes, ordered by their last write, form one
trace with Crash between them.

## Properties

- **OutputRetained:** a log being read, pinned by a finishing exit or read by
  the monitor is never deleted.
- **LiveTracked:** a group not yet proven gone stays in the registry with its
  log.
- **HandoffSettled:** the shell task is created only after the shell's record
  has no pending or running write.
- **CompletionResponsibility:** once a watched or handed-off shell is
  notified, its watch holds the exit text or the task has checkpointed or
  finished the notice, unless an abort, shutdown or release dropped the watch
  on purpose.
- **TaskOwnsGroup:** a group not proven gone is owned by the bash call, its
  task or restart recovery.

## Bounds and assumptions

| Case  | Output readers     | Queued record mutations | Distinct states | Time |
| ----- | ------------------ | ----------------------- | --------------- | ---- |
| fixed | 2 and the exit pin | 2 pending, 1 running    | 19,590          | <1 s |

Traces run with as many readers as they record and no queue bound.

Record mutations succeed and are atomic; a write enqueued behind a pending
write replaces it, and removals stay ordered with writes. The host's group
stop is trusted: it reports the group gone only when it is. A crash loses the
registry, watch, pins and queued mutations; a running write may have landed.
Pi commits succeed, run their callback once, and deduplicate notices by
request id. Launch failures, refused launches (unreadable identity, the live
cap, a task that cannot be created), descendants that escape their group, and
the launch-id kill of unrecorded groups are excluded; in the traced tests
none occurs. Store pruning is one action that removes a terminal record
without a completion.

## Controls

Each must exit 12 naming its property; they remove current guards and are not
claims of production races.

| Case               | Expected property          | Change                                                      |
| ------------------ | -------------------------- | ----------------------------------------------------------- |
| `shell-pins`       | `OutputRetained`           | Eviction ignores output readers and the exit pin.           |
| `shell-flush`      | `HandoffSettled`           | The bash call creates the task without flushing the record. |
| `shell-completion` | `CompletionResponsibility` | Notifying does not hand the exit text to the watch.         |

## Rules for changes

Update the model, its code steps and controls when pins, the store queue,
the watch, the handoff, task checkpoints or recovery change. Keep the traced
tests; the trace check covers the recorded runs, not every run.
