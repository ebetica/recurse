----------------------------- MODULE AgentOwner -----------------------------
EXTENDS Naturals, Sequences, FiniteSets

\* One agent's owner: which phase its storage is in, the line of its sends and
\* clears, and the requests that go past the line (Stop, delete, shutdown).
\* StoreLifecycle.tla models the store file and its readers; ConversationRun.tla
\* models a run. Here a store is a generation number: a clear or a delete moves
\* the live one aside, an open makes the next.
\* An action is what the code does between two awaits. Memory is lost by Crash;
\* the record, clear.json and the stores are not.
\* clear.json is written whole (rename), in order, before a held send is
\* answered, so memory and disk show the same held list.
\* Environment actions: AskSend AskClear IdleTimer Hang Crash Restart Promote RunEnd LineReady LineRefused SendAnswer Exit
CONSTANTS Msgs, Clears, Crashes, Fails, Hangs, CanStop, CanDelete, RepeatShutdown,
          CanIdle, CanBreak, Demand,
          RetryAcrossClear, \* a send whose answer was lost is retried after a clear
          Bug

VARIABLES phase, step, why, handles, cur, line, at, lh, sawIdle, note, boot,
          submitted, hung, works, ending, up,              \* memory
          live, partial, archived, clear, held, inbox, run, seen, \* disk
          marked, removed,                                 \* record
          client, stop, target, clears, del, down,         \* requests
          ran, badStop, crashes, fails, idles              \* history and bounds
memory == <<phase, step, why, handles, cur, line, at, lh, sawIdle, note, boot,
            submitted, hung, works, ending, up>>
job == <<phase, step, why, handles, cur, submitted, hung, works>>
queue == <<line, at, lh>>
disk == <<live, partial, archived, clear, held, inbox, run, seen>>
record == <<marked, removed>>
asks == <<client, stop, target, clears, del, down>>
past == <<ran, badStop, crashes, fails, idles>>
vars == <<memory, disk, record, asks, past>>

Gens == 1..(Clears + 3)
Clear == 10
Quiet == 11
Abort == marked \/ ending
Head == IF line = <<>> THEN 0 ELSE line[1]
Next1 == Cardinality(archived) + 1
Idle(g) == run[g] = 0 /\ inbox[g] = <<>>
LiveRun == IF live = 0 THEN 0 ELSE run[live]
InSeq(q, x) == \E i \in 1..Len(q) : q[i] = x
\* A closed agent opens for its line, a Stop, or work found at startup.
Stored == clear # "none" \/ (live # 0 /\ ~Idle(live))
Wanted == Demand \/ line # <<>> \/ note \/ (boot /\ Stored)

Init ==
  /\ phase = "closed" /\ step = "none" /\ why = "none"
  /\ handles = [h \in 1..2 |-> 0] /\ cur = 1 /\ line = <<>> /\ at = "wait"
  /\ lh = 0 /\ sawIdle = 0 /\ note = FALSE /\ boot = FALSE /\ submitted = 0
  /\ hung = FALSE /\ works = FALSE /\ ending = FALSE /\ up = TRUE
  /\ live = 0 /\ partial = FALSE /\ archived = {} /\ clear = "none" /\ held = <<>>
  /\ inbox = [g \in Gens |-> <<>>] /\ run = [g \in Gens |-> 0]
  /\ seen = [g \in Gens |-> {}]
  /\ marked = FALSE /\ removed = FALSE
  /\ client = [m \in Msgs |-> "new"] /\ stop = "new" /\ target = 0 /\ clears = 0
  /\ del = "new" /\ down = "new"
  /\ ran = [m \in Msgs |-> 0] /\ badStop = FALSE
  /\ crashes = 0 /\ fails = 0 /\ idles = 0

\* ---- Requests ----
\* A message is sent under one id and in order; a lost answer sends it again.
AskSend(m) ==
  /\ up /\ client[m] = "new" /\ \A n \in Msgs : n < m => client[n] # "new"
  /\ IF Abort THEN client' = [client EXCEPT ![m] = "refused"] /\ UNCHANGED line
     ELSE client' = [client EXCEPT ![m] = "sent"] /\ line' = Append(line, m)
  /\ UNCHANGED <<phase, step, why, handles, cur, at, lh, sawIdle, note, boot,
                 submitted, hung, works, ending, up, disk, record, stop, target,
                 clears, del, down, past>>
AskClear ==
  /\ up /\ ~Abort /\ clears < Clears
  /\ RetryAcrossClear \/ \A m \in Msgs :
       client[m] \in {"new", "sent"} => \A g \in Gens : m \notin seen[g]
  /\ clears' = clears + 1 /\ line' = Append(line, Clear)
  /\ UNCHANGED <<phase, step, why, handles, cur, at, lh, sawIdle, note, boot,
                 submitted, hung, works, ending, up, disk, record, client, stop,
                 target, del, down, past>>
\* The idle check takes a place in the line, so no send overlaps it.
IdleTimer ==
  /\ CanIdle /\ up /\ phase = "open" /\ ~Abort /\ idles < 1 /\ line = <<>>
  /\ clear = "none" /\ idles' = idles + 1 /\ line' = <<Quiet>>
  /\ UNCHANGED <<phase, step, why, handles, cur, at, lh, sawIdle, note, boot,
                 submitted, hung, works, ending, up, disk, record, asks, ran, badStop,
                 crashes, fails>>

\* Stop goes past the line. While there is a Harness that can work it aborts the
\* run there, also when that Harness refused to close. Otherwise nothing works,
\* so noting it is enough: the next open applies it before it resumes work.
AskStop ==
  /\ CanStop /\ up /\ ~Abort /\ stop = "new"
  /\ CASE phase \in {"open", "clearing"}
            \/ (phase \in {"closing", "unclosed"} /\ works) ->
            /\ run' = IF live = 0 THEN run ELSE [run EXCEPT ![live] = 0]
            /\ stop' = "answered" /\ target' = LiveRun /\ UNCHANGED note
       [] OTHER -> note' = TRUE /\ stop' = "noted" /\ target' = LiveRun
                   /\ UNCHANGED run
  /\ UNCHANGED <<job, queue, sawIdle, boot, ending, up, live, partial, archived,
                 clear, held, inbox, seen, record, client, clears, del, down,
                 past>>
\* The record is marked first; it survives a crash and refuses every new open.
AskDelete ==
  /\ CanDelete /\ up /\ ~ending /\ del \in {"new", "deferred"}
  /\ del' = "asked" /\ marked' = TRUE
  /\ UNCHANGED <<memory, disk, removed, client, stop, target, clears, down, past>>
AskShutdown ==
  /\ up /\ ~ending /\ (down = "new" \/ RepeatShutdown)
  /\ down' = "asked" /\ ending' = TRUE
  /\ UNCHANGED <<job, queue, sawIdle, note, boot, up, disk, record, client, stop,
                 target, clears, del, past>>

\* ---- The one long job ----
OpenStart ==
  /\ up /\ phase = "closed" /\ ~Abort /\ Wanted /\ stop # "failed"
  /\ phase' = "opening" /\ step' = "prepare" /\ submitted' = 0
  /\ UNCHANGED <<why, handles, cur, hung, works, queue, sawIdle, note, boot, ending, up,
                 disk, record, asks, past>>
\* An open first finishes a clear that stopped while archiving.
OpenPrepare ==
  /\ up /\ phase = "opening" /\ step = "prepare" /\ ~marked
  /\ step' = "attach" /\ UNCHANGED phase
  /\ IF partial
     THEN /\ archived' = archived \cup {live} /\ live' = 0
          /\ partial' = FALSE /\ clear' = "rotated"
     ELSE UNCHANGED <<live, partial, archived, clear>>
  /\ UNCHANGED <<why, handles, cur, submitted, hung, works, queue, sawIdle, note, boot,
                 ending, up, held, inbox, run, seen, record, asks, past>>
\* The storage acquisition can complete after the abort was requested.
OpenAttach ==
  /\ up /\ phase = "opening" /\ step = "attach"
  /\ \E h \in 1..2 :
       /\ handles[h] = 0 /\ \A i \in 1..2 : i < h => handles[i] # 0
       /\ cur' = h /\ live' = IF live = 0 THEN Next1 ELSE live
       /\ handles' = [handles EXCEPT ![h] = live']
  /\ step' = "held" /\ UNCHANGED phase
  /\ works' = FALSE
  /\ UNCHANGED <<why, submitted, hung, queue, sawIdle, note, boot, ending, up,
                 partial, archived, clear, held, inbox, run, seen, record, asks,
                 past>>
\* The held list stays on disk until every item is in the fresh store, whose
\* request ids drop what an interrupted open had already submitted.
SubmitHeld ==
  /\ up /\ phase = "opening" /\ step = "held" /\ clear = "rotated"
  /\ submitted < Len(held)
  /\ LET m == held[submitted + 1] IN
     /\ inbox' = IF m \in seen[live] /\ Bug # "held-twice" THEN inbox
                 ELSE [inbox EXCEPT ![live] = Append(@, m)]
     /\ seen' = [seen EXCEPT ![live] = @ \cup {m}]
  /\ submitted' = submitted + 1
  /\ UNCHANGED <<phase, step, why, handles, cur, hung, works, queue, sawIdle, note, boot,
                 ending, up, live, partial, archived, clear, held, run, record,
                 asks, past>>
OpenAborted ==
  /\ up /\ marked /\ phase = "opening"
  /\ phase' = "closed" /\ step' = "none"
  /\ handles' = IF step = "held" THEN [handles EXCEPT ![cur] = 0] ELSE handles
  /\ UNCHANGED <<why, cur, submitted, hung, works, queue, sawIdle, note, boot,
                 ending, up, disk, record, asks, past>>
OpenReady ==
  /\ up /\ phase = "opening" /\ step = "held" /\ ~marked
  /\ clear = "rotated" => submitted = Len(held)
  /\ step' = "none" /\ phase' = "open" /\ why' = "none"
  /\ clear' = IF clear = "rotated" THEN "none" ELSE clear
  /\ held' = IF clear = "rotated" THEN <<>> ELSE held
  /\ boot' = FALSE /\ works' = TRUE
  /\ IF note /\ Bug # "stop-late"
     THEN /\ run' = IF run[live] = target THEN [run EXCEPT ![live] = 0] ELSE run
          /\ note' = FALSE /\ stop' = "answered"
     ELSE UNCHANGED <<run, note, stop>>
  /\ UNCHANGED <<handles, cur, submitted, hung, queue, sawIdle, ending, up, live,
                 partial, archived, inbox, seen, record, client, target, clears,
                 del, down, past>>

\* A clear waits for an idle conversation. The check reads storage, so several
\* can be under way; the phase decides which one starts.
ClearCheck ==
  /\ up /\ phase = "open" /\ clear = "waiting" /\ Idle(live) /\ sawIdle < 2
  /\ sawIdle' = sawIdle + 1
  /\ UNCHANGED <<job, queue, note, boot, ending, up, disk, record, asks, past>>
ClearStart ==
  /\ up /\ sawIdle > 0 /\ sawIdle' = sawIdle - 1
  /\ IF (phase = "open" /\ clear = "waiting" /\ ~Abort)
        \/ (Bug = "stale-check" /\ phase \in {"open", "opening"})
     THEN phase' = "clearing" /\ step' = "close"
     ELSE UNCHANGED <<phase, step>>
  /\ UNCHANGED <<why, handles, cur, submitted, hung, works, queue, note, boot, ending, up,
                 disk, record, asks, past>>
Closing == phase \in {"clearing", "closing"} /\ step = "close"
CloseDone ==
  /\ up /\ Closing /\ ~hung /\ handles' = [handles EXCEPT ![cur] = 0]
  /\ IF phase = "clearing" /\ ~marked
     THEN step' = "move" /\ UNCHANGED phase
     ELSE phase' = "closed" /\ step' = "none"
  /\ why' = IF marked /\ phase # "clearing" THEN "delete" ELSE why
  /\ UNCHANGED <<cur, submitted, hung, works, queue, sawIdle, note, boot, ending, up,
                 disk, record, asks, past>>
\* A failed close keeps its handle: only another close may follow.
CloseFailure ==
  /\ up /\ Closing /\ ~hung /\ fails < Fails /\ fails' = fails + 1
  /\ phase' = IF (Bug = "forget-unclosed" /\ phase = "clearing") \/ why = "detached"
              THEN "closed"
              ELSE "unclosed"
  /\ step' = "none"
  /\ UNCHANGED <<why, handles, cur, submitted, hung, queue, sawIdle, note, boot,
                 ending, up, disk, record, asks, ran, badStop, crashes, idles>>
CloseFails == CloseFailure /\ UNCHANGED works
\* No handle survived the failed cleanup. The commands may still be running.
\* The buggy variant remembers the failure to expose a later unsafe retirement.
CleanupFails ==
  /\ up /\ phase = "closing" /\ step = "close" /\ ~hung /\ ~works
  /\ why \in {"delete", "shutdown"} /\ fails < Fails /\ fails' = fails + 1
  /\ phase' = "closed" /\ why' = "none"
  /\ step' = IF Bug = "skip-cleanup" THEN "retry" ELSE "none"
  /\ handles' = [handles EXCEPT ![cur] = 0]
  /\ UNCHANGED <<cur, submitted, hung, works, queue, sawIdle, note, boot,
                 ending, up, disk, record, asks, ran, badStop, crashes, idles>>
 \* Once sealed, the handle cannot work. The retry checks recorded commands
 \* and the cached close before releasing it. A failed storage close persists
 \* until process exit: not even deletion can release this file in-process.
CloseSealed ==
  /\ CloseFailure /\ works
  /\ works' = FALSE
CloseBroken ==
  /\ CanBreak /\ up /\ Closing /\ ~hung
  /\ UNCHANGED fails /\ works' = FALSE
  /\ phase' = "unclosed" /\ step' = "broken"
  /\ UNCHANGED <<why, handles, cur, submitted, hung, queue, sawIdle, note, boot,
                 ending, up, disk, record, asks, ran, badStop, crashes, idles>>
Hang ==
  /\ Hangs /\ up /\ Closing /\ ~hung /\ hung' = TRUE
  /\ UNCHANGED <<phase, step, why, handles, cur, submitted, works, queue, sawIdle, note,
                 boot, ending, up, disk, record, asks, past>>
CloseAgain ==
  /\ up /\ phase = "unclosed" /\ step # "broken" /\ ~Abort /\ Wanted
  /\ phase' = "closing" /\ step' = "close"
  /\ why' = "again"
  /\ UNCHANGED <<handles, cur, submitted, hung, works, queue, sawIdle, note, boot, ending,
                 up, disk, record, asks, past>>
ArchiveBegin ==
  /\ up /\ phase = "clearing" /\ step = "move"
  /\ partial' = TRUE /\ step' = "moved"
  /\ UNCHANGED <<phase, why, handles, cur, submitted, hung, works, queue, sawIdle, note,
                 boot, ending, up, live, archived, clear, held, inbox, run, seen,
                 record, asks, past>>
ArchiveFails ==
  /\ up /\ phase = "clearing" /\ step = "moved"
  /\ fails < Fails /\ fails' = fails + 1
  /\ phase' = "closed" /\ step' = "none"
  /\ partial' \in BOOLEAN
  /\ UNCHANGED <<why, handles, cur, submitted, hung, works, queue, sawIdle, note,
                 boot, ending, up, live, archived, clear, held, inbox, run,
                 seen, record, asks, ran, badStop, crashes, idles>>
\* The rest of the move and clear.json's "rotated"; then the same job opens.
ArchiveEnd ==
  /\ up /\ phase = "clearing" /\ step = "moved"
  /\ archived' = archived \cup {live} /\ live' = 0 /\ partial' = FALSE
  /\ clear' = "rotated" /\ phase' = "opening" /\ step' = "prepare"
  /\ submitted' = 0
  /\ UNCHANGED <<why, handles, cur, hung, works, queue, sawIdle, note, boot, ending, up,
                 held, inbox, run, seen, record, asks, past>>

\* ---- The line: one step at a time ----
Pop == line' = Tail(line) /\ at' = "wait" /\ lh' = 0
LineReady ==
  /\ up /\ line # <<>> /\ at = "wait" /\ phase = "open" /\ at' = "go" /\ lh' = cur
  /\ UNCHANGED <<job, line, sawIdle, note, boot, ending, up, disk, record, asks,
                 past>>
\* A delete or shutdown ends every wait at once.
LineRefused ==
  /\ up /\ line # <<>> /\ Abort /\ at # "answer" /\ Pop
  /\ client' = IF Head \in Msgs THEN [client EXCEPT ![Head] = "refused"] ELSE client
  /\ UNCHANGED <<job, sawIdle, note, boot, ending, up, disk, record, stop, target,
                 clears, del, down, past>>
SendHold ==
  /\ up /\ Head \in Msgs /\ at = "go" /\ clear # "none" /\ ~Abort
  /\ held' = IF InSeq(held, Head) THEN held ELSE Append(held, Head)
  /\ at' = "answer"
  /\ UNCHANGED <<job, line, lh, sawIdle, note, boot, ending, up, live, partial,
                 archived, clear, inbox, run, seen, record, asks, past>>
SendCommit ==
  /\ up /\ Head \in Msgs /\ at = "go" /\ clear = "none" /\ handles[lh] # 0
  /\ LET g == handles[lh] IN
     /\ inbox' = IF Head \in seen[g] THEN inbox
                 ELSE [inbox EXCEPT ![g] = Append(@, Head)]
     /\ seen' = [seen EXCEPT ![g] = @ \cup {Head}]
  /\ at' = "answer"
  /\ UNCHANGED <<job, line, lh, sawIdle, note, boot, ending, up, live, partial,
                 archived, clear, held, run, record, asks, past>>
SendAnswer ==
  /\ up /\ Head \in Msgs /\ at = "answer" /\ Pop
  /\ client' = [client EXCEPT ![Head] = "accepted"]
  /\ UNCHANGED <<job, sawIdle, note, boot, ending, up, disk, record, stop, target,
                 clears, del, down, past>>
ClearRequest ==
  /\ up /\ Head = Clear /\ at = "go" /\ ~Abort /\ Pop
  /\ clear' = IF clear = "none" THEN "waiting" ELSE clear
  /\ UNCHANGED <<job, sawIdle, note, boot, ending, up, live, partial, archived,
                 held, inbox, run, seen, record, asks, past>>
\* The idle check read storage before this step.
IdleClose ==
  /\ up /\ Head = Quiet /\ at = "go" /\ Pop
  /\ IF phase = "open" /\ clear = "none" /\ Idle(live) /\ ~Abort
     THEN phase' = "closing" /\ step' = "close" /\ why' = "idle"
     ELSE UNCHANGED <<phase, step, why>>
  /\ UNCHANGED <<handles, cur, submitted, hung, works, sawIdle, note, boot, ending, up,
                 disk, record, asks, past>>

\* ---- Delete and shutdown ----
\* Delete of a closed store needs a temporary Harness for recorded commands.
\* A delete joining a successful close can retire directly (CloseDone).
EndClose ==
  /\ up /\ Abort /\ step # "broken"
  /\ ~(ending /\ ~marked /\ phase = "unclosed" /\ why = "shutdown")
  /\ phase' = "closing" /\ step' = "close"
  /\ IF phase = "closed"
     THEN /\ marked /\ ~removed /\ why # "delete"
          /\ IF live = 0 \/ partial THEN UNCHANGED <<handles, cur>>
             ELSE \E h \in 1..2 :
                  /\ handles[h] = 0 /\ \A i \in 1..2 : i < h => handles[i] # 0
                  /\ cur' = h /\ handles' = [handles EXCEPT ![h] = live]
          /\ works' = FALSE
          /\ why' = IF why = "detached" THEN why ELSE "delete"
     ELSE /\ phase \in {"open", "unclosed"}
          /\ why' = IF marked THEN "delete" ELSE "shutdown"
          /\ UNCHANGED <<handles, cur, works>>
  /\ UNCHANGED <<submitted, hung, queue, sawIdle, note, boot, ending, up, disk,
                 record, asks, past>>
\* A Stop still waiting for an open ends: nothing will run here.
StopEnds ==
  /\ up /\ note /\ (marked \/ (ending /\ phase \notin {"opening", "clearing"})
                      \/ stop = "failed")
  /\ note' = FALSE /\ stop' = "answered"
  /\ target' = 0
  /\ UNCHANGED <<job, queue, sawIdle, boot, ending, up, disk, record, client,
                 clears, del, down, past>>
Retire ==
  /\ up /\ marked /\ ~removed /\ ~ending
  /\ (phase = "closed" /\ why = "delete")
     \/ (Bug = "skip-cleanup" /\ phase = "closed" /\ step = "retry" /\ del = "asked")
     \/ (Bug = "early-retire" /\ phase \in {"closing", "opening"})
  /\ removed' = TRUE /\ del' = "done" /\ live' = 0 /\ partial' = FALSE
  /\ archived' = IF live = 0 THEN archived ELSE archived \cup {live}
  /\ clear' = "none" /\ held' = <<>>
  /\ UNCHANGED <<memory, inbox, run, seen, marked, client, stop, target, clears,
                 down, past>>
\* A failed cleanup defers immediately. Hangs abstracts the caller's deadline;
\* a slow close keeps going.
\* The environment may ask again after Defer; reap's retry schedule is not modelled.
Defer ==
  /\ up /\ del = "asked" /\ (Hangs \/ step = "broken" \/ step = "retry")
  /\ del' = "deferred"
  /\ UNCHANGED <<memory, disk, record, client, stop, target, clears, down, past>>
Forget ==
  /\ phase' = "closed" /\ step' = "none" /\ why' = "none"
  /\ handles' = [h \in 1..2 |-> 0] /\ cur' = 1 /\ line' = <<>> /\ at' = "wait"
  /\ lh' = 0 /\ sawIdle' = 0 /\ note' = FALSE /\ submitted' = 0 /\ hung' = FALSE
  /\ works' = FALSE
  /\ ending' = FALSE
  /\ client' = [m \in Msgs |-> IF client[m] = "sent" THEN "new" ELSE client[m]]
  /\ stop' = IF note THEN "lost" ELSE stop
  /\ target' = IF note THEN 0 ELSE target
\* The process ends once this agent is closed, its close failed, or the
\* server's own time limit for a stuck one passed.
Exit ==
  /\ up /\ ending /\ (line = <<>> \/ hung \/ step = "broken")
  /\ phase = "closed" \/ hung \/ step = "broken" \/ (phase = "unclosed" /\ why = "shutdown")
  /\ up' = FALSE /\ down' = "done" /\ boot' = FALSE /\ Forget
  /\ UNCHANGED <<disk, record, clears, del, past>>
Restart ==
  /\ ~up /\ up' = TRUE /\ boot' = TRUE
  /\ UNCHANGED <<job, queue, sawIdle, note, ending, disk, record, asks, past>>
Crash ==
  /\ up /\ crashes < Crashes /\ crashes' = crashes + 1
  /\ up' = TRUE /\ boot' = TRUE /\ Forget
  /\ down' = IF down = "asked" THEN "done" ELSE down
  /\ UNCHANGED <<disk, record, clears, del, ran, badStop, fails, idles>>

\* ---- Pi: runs, failed sessions, failed opens ----
\* An open Harness works once its open is ready, until it is closed or fails.
Works(h) ==
  /\ up /\ handles[h] # 0
  /\ h = cur => works
Promote(h) ==
  /\ Works(h)
  /\ LET g == handles[h] IN
     /\ run[g] = 0 /\ inbox[g] # <<>>
     /\ run' = [run EXCEPT ![g] = inbox[g][1]]
     /\ inbox' = [inbox EXCEPT ![g] = Tail(@)]
     /\ ran' = [ran EXCEPT ![inbox[g][1]] = IF @ < 3 THEN @ + 1 ELSE @]
  /\ UNCHANGED <<memory, live, partial, archived, clear, held, seen, record, asks,
                 badStop, crashes, fails, idles>>
RunEnd(h) ==
  /\ Works(h)
  /\ LET g == handles[h] IN
     /\ run[g] # 0 /\ run' = [run EXCEPT ![g] = 0]
     /\ badStop' = (badStop \/ (stop \in {"noted", "answered"} /\ run[g] = target))
  /\ UNCHANGED <<memory, live, partial, archived, clear, held, inbox, seen, record,
                 asks, ran, crashes, fails, idles>>
SessionFails ==
  /\ up /\ phase = "open" /\ ~Abort /\ fails < Fails /\ fails' = fails + 1
  /\ phase' = "closing" /\ step' = "close" /\ why' = "session" /\ boot' = TRUE
  /\ works' = FALSE
  /\ UNCHANGED <<handles, cur, submitted, hung, queue, sawIdle, note, ending, up,
                 disk, record, asks, ran, badStop, crashes, idles>>
\* Cleanup closes what the open allocated; the step that waited for it fails.
FailedOpen ==
  /\ up /\ phase = "opening" /\ fails < Fails /\ fails' = fails + 1
  /\ step' = "none" /\ boot' = FALSE
  /\ IF line # <<>> /\ at = "wait"
     THEN Pop /\ client' = IF Head \in Msgs THEN [client EXCEPT ![Head] = "refused"]
                           ELSE client
     ELSE UNCHANGED <<queue, client>>
  /\ UNCHANGED <<note, target>> /\ stop' = IF note THEN "failed" ELSE stop
  /\ why' = IF Bug = "detach" /\ marked THEN "detached" ELSE why
  /\ UNCHANGED <<cur, submitted, hung, works, sawIdle, ending, up, disk, record,
                 clears, del, down, ran, badStop, crashes, idles>>

OpenFails ==
  /\ FailedOpen /\ phase' = "closed"
  /\ handles' = IF step = "held" THEN [handles EXCEPT ![cur] = 0] ELSE handles
OpenUnclosed ==
  /\ FailedOpen /\ step = "held" /\ UNCHANGED handles
  /\ phase' = IF Bug = "forget-partial" THEN "closed" ELSE "unclosed"

Next ==
  \/ \E m \in Msgs : AskSend(m)
  \/ AskClear \/ AskStop \/ AskDelete \/ AskShutdown \/ IdleTimer
  \/ OpenStart \/ OpenPrepare \/ OpenAttach \/ OpenAborted \/ SubmitHeld \/ OpenReady
  \/ ClearCheck \/ ClearStart \/ CloseDone \/ CloseFails \/ CleanupFails \/ CloseSealed \/ CloseBroken \/ Hang \/ CloseAgain
  \/ ArchiveBegin \/ ArchiveFails \/ ArchiveEnd
  \/ LineReady \/ LineRefused \/ SendHold \/ SendCommit \/ SendAnswer
  \/ ClearRequest \/ IdleClose
  \/ EndClose \/ StopEnds \/ Retire \/ Defer \/ Exit \/ Restart \/ Crash
  \/ \E h \in 1..2 : Promote(h) \/ RunEnd(h)
  \/ SessionFails \/ OpenFails \/ OpenUnclosed

Spec == Init /\ [][Next]_vars
  /\ WF_vars(OpenStart) /\ WF_vars(OpenPrepare) /\ WF_vars(OpenAttach) /\ WF_vars(OpenAborted)
  /\ WF_vars(SubmitHeld) /\ WF_vars(OpenReady) /\ WF_vars(ClearCheck)
  /\ WF_vars(ClearStart) /\ WF_vars(CloseDone) /\ WF_vars(CloseAgain)
  /\ WF_vars(ArchiveBegin) /\ WF_vars(ArchiveEnd) /\ WF_vars(LineReady)
  /\ WF_vars(LineRefused) /\ WF_vars(SendHold) /\ WF_vars(SendCommit)
  /\ WF_vars(SendAnswer) /\ WF_vars(ClearRequest) /\ WF_vars(IdleClose)
  /\ WF_vars(EndClose) /\ WF_vars(StopEnds) /\ WF_vars(Retire) /\ WF_vars(Defer)
  /\ WF_vars(Exit) /\ WF_vars(Restart)
  /\ \A h \in 1..2 : WF_vars(Promote(h)) /\ WF_vars(RunEnd(h))

\* ---- Properties ----
TypeOK ==
  /\ phase \in {"closed", "opening", "open", "clearing", "closing", "unclosed"}
  /\ clear \in {"none", "waiting", "rotated"} /\ handles \in [1..2 -> {0} \cup Gens]
  /\ live \in {0} \cup Gens /\ sawIdle \in 0..2 /\ Len(line) <= Cardinality(Msgs) + 3
OneOpenStore == handles[1] = 0 \/ handles[2] = 0
\* No Harness is open on a store that moved or is being moved.
OpenStoreIsLive == \A h \in 1..2 : handles[h] # 0 => handles[h] = live /\ ~partial
NothingAfterDelete == removed =>
  /\ handles = [h \in 1..2 |-> 0] /\ live = 0 /\ clear = "none" /\ step # "retry"
\* An accepted message waits for a clear, waits or runs in the live store, or ran.
NoMessageLost == marked \/ \A m \in Msgs : client[m] = "accepted" =>
  \/ InSeq(held, m) \/ ran[m] > 0
  \/ live # 0 /\ (InSeq(inbox[live], m) \/ run[live] = m)
NoMessageTwice == \A m \in Msgs : ran[m] <= 1
\* From the moment Stop is asked, the run it names never works again.
StopHolds == ~badStop

SendEnds == \A m \in Msgs :
  (client[m] = "sent") ~> (client[m] \in {"accepted", "refused", "new"})
AcceptedRuns == \A m \in Msgs :
  (client[m] = "accepted") ~> (ran[m] > 0 \/ marked \/ fails > 0)
ClearEnds == (clear = "waiting") ~> (clear # "waiting" \/ fails > 0)
StopAnswered == note ~> ~note
DeleteAnswered == (del = "asked") ~> (del # "asked" \/ down = "done")
ShutdownEnds == (down = "asked") ~> (down = "done")
\* With a close that hangs forever, only these must still end.
PastTheLine == DeleteAnswered /\ ShutdownEnds
AllEnd == SendEnds /\ AcceptedRuns /\ ClearEnds /\ StopAnswered /\ DeleteAnswered
          /\ ShutdownEnds
=============================================================================
