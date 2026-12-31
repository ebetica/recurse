--------------------------- MODULE ShellHandoff ---------------------------
EXTENDS Naturals, Sequences, TLC

\* One shell of a conversation's registry, from registration to the end of
\* its cleanup and completion notice: the process group, the registry's
\* output pins, monitor read and eviction, the shell's atomic store record
\* and its mutation queue, the bash call's watch and handoff to a durable
\* shell task, that task's checkpoints and notices, and recovery after the
\* host dies. Code records every
\* action but Crash with modelStep("ShellHandoff", ...);
\* tests/dev/model_trace.ts conforms the traces without hidden steps.
\* `group` is the command's process group, TRUE from spawn until code proves it
\* gone. Programs in a session of their own are not modelled: code finds them by
\* launch id, keeps the shell for them (Leave), and kills them when the command
\* is stopped or killed (Exit, Abort) or its host died (Recover). At shutdown
\* those of an ended command run on until Recover. Crash is the
\* host process ending: the trace check inserts it between the traces one
\* shell leaves in successive processes.
\* Environment actions: Crash
CONSTANTS ReadPinBug, FlushBug, CompletionHandoffBug, UntrackedBug, MaxReaders
VARIABLE s
vars == <<s>>

Init ==
  \E n \in BOOLEAN :
    s = [crashed |-> FALSE, group |-> FALSE, tracked |-> TRUE, log |-> TRUE,
         notify |-> n, frozen |-> FALSE, phase |-> "launching",
         readers |-> 0, finalPin |-> FALSE, monitor |-> FALSE, completion |-> FALSE,
         ack |-> "none", queue |-> <<>>, flight |-> "idle", disk |-> "none",
         flushed |-> FALSE, unsettledHandoff |-> FALSE, watched |-> FALSE,
         watchExit |-> FALSE, closing |-> FALSE, owner |-> "tool",
         task |-> FALSE, checkpoint |-> "none", posted |-> FALSE,
         left |-> "no"]

\* Actions of the host process that registered the shell.
Live == ~s.crashed
Idle == Len(s.queue) = 0 /\ s.flight = "idle"

(***************************************************************************
 The store keeps one atomic record per shell. Mutations of a record run in
 order; a write enqueued behind a pending (not yet started) write replaces
 it. A frozen registry (shutdown) enqueues no snapshots or removals.
 "live": running record, "notice": terminal record with its completion,
 "final": terminal record without one, "none": no record.
***************************************************************************)
Enq(w) ==
  IF w # "none" /\ Len(s.queue) > 0 /\ s.queue[Len(s.queue)] # "none"
  THEN SubSeq(s.queue, 1, Len(s.queue) - 1) \o <<w>>
  ELSE Append(s.queue, w)
Write(w) == IF s.frozen THEN s.queue ELSE Enq(w)

StoreBegin ==
  /\ s.flight = "idle" /\ Len(s.queue) > 0
  /\ s' = [s EXCEPT !.flight = Head(s.queue), !.queue = Tail(s.queue)]

StoreEnd ==
  /\ s.flight # "idle"
  /\ s' = [s EXCEPT !.disk = s.flight, !.flight = "idle"]

\* A flush returns once the record has no pending or running mutation.
Flush ==
  /\ Live /\ Idle
  /\ s' = [s EXCEPT !.flushed = TRUE]

Spawn ==
  /\ Live /\ s.phase = "launching" /\ ~s.frozen
  /\ s' = [s EXCEPT !.phase = "running", !.group = TRUE,
        !.queue = Enq("live")]

\* Ownership heartbeats and refreshes rewrite the running record.
Snapshot ==
  /\ Live /\ s.phase = "running"
  /\ s' = [s EXCEPT !.queue = Write("live")]

\* A foreground command outlives its wait and becomes a background shell.
Background ==
  /\ Live /\ s.phase = "running" /\ ~s.notify
  /\ s' = [s EXCEPT !.notify = TRUE, !.queue = Write("live")]

\* The command ended but processes it started run on: its shell stays, as a
\* background shell, until they end. "quiet" ones end without a notice.
Leave(k) ==
  /\ Live /\ s.phase = "running" /\ s.left = "no"
  /\ s' = [s EXCEPT !.left = k, !.notify = TRUE, !.queue = Write("live")]

\* A foreground call returns its command's result without a shell task.
Return ==
  /\ Live /\ s.owner = "tool" /\ s.phase # "launching"
  /\ ~s.group \/ UntrackedBug
  /\ s' = [s EXCEPT !.owner = "done"]

BeginRead ==
  /\ Live /\ s.tracked /\ s.log /\ s.readers < MaxReaders
  /\ s' = [s EXCEPT !.readers = @ + 1]

EndRead ==
  /\ Live /\ s.readers > 0
  /\ s' = [s EXCEPT !.readers = @ - 1]

BeginMonitor ==
  /\ Live /\ s.phase \in {"running", "format"} /\ ~s.monitor
  /\ s' = [s EXCEPT !.monitor = TRUE]

EndMonitor ==
  /\ Live /\ s.monitor
  /\ s' = [s EXCEPT !.monitor = FALSE]

(***************************************************************************
 Exit marks the shell completed and pins its output in one step, once the
 whole group is proven gone. A notifying shell then waits for any monitor
 read, formats and stores its completion, and notifies; a foreground one
 stores its terminal record.
***************************************************************************)
Exit ==
  /\ Live /\ s.phase = "running"
  /\ s' = [s EXCEPT !.group = FALSE, !.finalPin = TRUE,
        !.phase = IF s.notify THEN "format" ELSE "final"]

\* Exit's pin ends once the completion is notified or the record stored.
Release ==
  /\ Live /\ s.finalPin /\ s.phase \in {"notified", "finished"}
  /\ s' = [s EXCEPT !.finalPin = FALSE]

Format ==
  /\ Live /\ s.phase = "format" /\ ~s.monitor
  /\ s' = [s EXCEPT !.completion = TRUE, !.phase = "queued",
        !.queue = Write("notice")]

Finish ==
  /\ Live /\ s.phase = "final" /\ ~s.monitor
  /\ s' = [s EXCEPT !.phase = "finished", !.queue = Write("final")]

Notify ==
  /\ Live /\ s.phase = "queued" /\ (s.frozen \/ s.disk = "notice")
  /\ s' = [s EXCEPT !.phase = "notified",
        !.watchExit = s.watchExit \/ (s.watched /\ ~CompletionHandoffBug)]

(***************************************************************************
 The Durable notifier acknowledges a completion at once: the watch, then the
 task, owns its delivery. Acknowledgement flushes the store, removes the
 terminal record and clears the shell's completion.
***************************************************************************)
RequestAck ==
  /\ Live /\ s.completion /\ s.ack = "none"
  /\ s' = [s EXCEPT !.ack = "requested"]

AckRemove ==
  /\ Live /\ s.ack = "requested" /\ s.disk = "notice" /\ Idle
  /\ s' = [s EXCEPT !.ack = "removing", !.queue = Enq("none")]

FinishAck ==
  /\ Live /\ s.ack \in {"requested", "removing"} /\ s.disk # "notice" /\ Idle
  /\ s' = [s EXCEPT !.ack = "done", !.completion = FALSE]

\* Over the registry cap, a completed shell without readers or a pending
\* completion loses its entry, log and record.
Evict ==
  /\ Live /\ s.tracked /\ s.phase \notin {"launching", "running"}
  /\ (s.readers = 0 /\ ~s.finalPin) \/ ReadPinBug
  /\ ~s.completion
  /\ s' = [s EXCEPT !.tracked = FALSE, !.log = FALSE,
        !.queue = Write("none")]

\* Store pruning removes terminal records without a completion.
Prune ==
  /\ ~s.frozen /\ s.disk = "final"
  /\ s' = [s EXCEPT !.queue = Enq("none")]

Freeze ==
  /\ Live /\ s.tracked /\ ~s.frozen
  /\ s' = [s EXCEPT !.frozen = TRUE]

(***************************************************************************
 The bash call watches a detached shell before its first event, flushes its
 record and creates the shell task. Abort, shutdown and release unwatch on
 purpose (closing): their notices are dropped or left to the task's restart.
 Otherwise a launch that fails or is refused before handoff, or a notify
 phase that posted, unwatches.
***************************************************************************)
Watch ==
  /\ Live /\ ~s.watched /\ s.owner = "tool"
  /\ s.phase \in {"launching", "running"}
  /\ s' = [s EXCEPT !.watched = TRUE]

Unwatch(c) ==
  /\ Live /\ s.watched /\ (c \/ ~s.task \/ s.checkpoint = "notify")
  /\ s' = [s EXCEPT !.watched = FALSE, !.watchExit = FALSE,
        !.closing = s.closing \/ c]

Handoff ==
  /\ Live /\ s.owner = "tool" /\ s.phase # "launching" /\ s.watched
  /\ s.flushed \/ FlushBug
  /\ s' = [s EXCEPT !.owner = "task", !.task = TRUE, !.checkpoint = "watch",
        !.unsettledHandoff = ~s.flushed /\ ~Idle]

Checkpoint ==
  /\ Live /\ s.task /\ s.watchExit /\ s.checkpoint = "watch"
  /\ s' = [s EXCEPT !.checkpoint = "notify"]

\* Notices with stable request ids: reminders and monitor batches while
\* watching, the exit notice once checkpointed.
Post ==
  /\ s.task /\ s.checkpoint \in {"watch", "notify"}
  /\ s.checkpoint = "notify" => s.left # "quiet"
  /\ s' = [s EXCEPT !.posted = s.posted \/ s.checkpoint = "notify"]

\* A remote machine may not answer. Losing the watch ends the task, not
\* the group: the live record remains recovery's until a confirmed stop.
Deferred == s.crashed /\ s.disk = "live" /\ s.group
Ended == [s EXCEPT !.task = FALSE, !.checkpoint = "done", !.watchExit = FALSE,
          !.owner = IF Deferred THEN "recovery" ELSE "done",
          !.group = Deferred]

FinishTask ==
  /\ s.task /\ s.checkpoint = "notify"
  /\ s.posted \/ s.left = "quiet"
  /\ s' = Ended

\* A resumed task with no watch reports its shell lost.
Lost ==
  /\ s.crashed /\ s.task /\ s.checkpoint = "watch" /\ ~s.watched
  /\ s' = Ended

\* Stop processes or a background abort: the daemon kills the group.
Abort ==
  /\ s.task /\ s.checkpoint \in {"watch", "notify"}
  /\ s' = [Ended EXCEPT !.closing = TRUE]

\* An unanswered attempt stutters. Recover on open or after reconnection;
\* confirmed removal also ends this server's responsibility.
Recover ==
  /\ s.crashed /\ s.disk # "none" /\ Idle
  /\ s' = [s EXCEPT !.group = FALSE, !.queue = Enq("none"),
        !.owner = IF s.owner = "recovery" THEN "done" ELSE s.owner]

(***************************************************************************
 The host dies: the registry, watch, pins and queued mutations are lost; a
 running atomic write may or may not have landed. The memoized launch (before
 a task exists) or the durable task keeps responsibility for the group.
***************************************************************************)
Crash ==
  \E d \in {s.disk, IF s.flight = "idle" THEN s.disk ELSE s.flight} :
    s' = [s EXCEPT !.crashed = TRUE, !.tracked = FALSE, !.readers = 0,
          !.finalPin = FALSE,
          !.monitor = FALSE, !.watched = FALSE, !.watchExit = FALSE,
          !.closing = FALSE, !.frozen = FALSE, !.queue = <<>>,
          !.flight = "idle", !.disk = d,
          !.ack = IF s.ack = "done" THEN "done" ELSE "none",
          !.owner = IF s.owner = "tool" THEN "recovery" ELSE s.owner]

Next == StoreBegin \/ StoreEnd \/ Flush \/ Spawn \/ Snapshot \/ Background
        \/ (\E k \in {"notify", "quiet"} : Leave(k)) \/ Return
        \/ BeginRead \/ EndRead \/ BeginMonitor \/ EndMonitor \/ Exit \/ Release
        \/ Format \/ Finish \/ Notify \/ RequestAck \/ AckRemove
        \/ FinishAck \/ Evict \/ Prune \/ Freeze \/ Watch
        \/ (\E c \in BOOLEAN : Unwatch(c)) \/ Handoff \/ Checkpoint \/ Post
        \/ FinishTask \/ Lost \/ Abort \/ Recover \/ Crash
Spec == Init /\ [][Next]_vars

\* Bounded check only: queued removals of the same record.
QueueBound == Len(s.queue) <= 2

Kinds == {"live", "notice", "final", "none"}
TypeOK ==
  /\ {s.crashed, s.group, s.tracked, s.finalPin, s.log, s.notify, s.frozen, s.monitor,
      s.completion, s.flushed, s.unsettledHandoff, s.watched, s.watchExit,
      s.closing, s.task, s.posted} \subseteq BOOLEAN
  /\ s.phase \in {"launching", "running", "format", "final", "queued",
                  "notified", "finished"}
  /\ s.readers \in 0..MaxReaders
  /\ s.ack \in {"none", "requested", "removing", "done"}
  /\ s.queue \in Seq(Kinds)
  /\ s.flight \in Kinds \cup {"idle"}
  /\ s.disk \in Kinds
  /\ s.owner \in {"tool", "task", "recovery", "done"}
  /\ s.checkpoint \in {"none", "watch", "notify", "done"}
  /\ s.left \in {"no", "notify", "quiet"}

OutputRetained ==
  ~s.crashed /\ (s.readers > 0 \/ s.finalPin \/ s.monitor) => s.log
LiveTracked == ~s.crashed /\ s.group => s.tracked /\ s.log
HandoffSettled == ~s.unsettledHandoff
CompletionResponsibility ==
  ~s.crashed /\ ~s.closing /\ (s.watched \/ s.task)
    /\ s.phase = "notified" =>
      s.watchExit \/ s.checkpoint \in {"notify", "done"}
TaskOwnsGroup == s.group => s.owner \in {"tool", "task", "recovery"}
=============================================================================
