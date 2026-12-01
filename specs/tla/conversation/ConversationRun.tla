--------------------------- MODULE ConversationRun ---------------------------
EXTENDS Naturals, Sequences, FiniteSets

\* One conversation's run lifecycle as one bounded state machine, not a
\* Pi/storage refinement: operator sends (`s`), the cache capture of its latest
\* provider request (`c`: warm replay, idle compaction) and its views and
\* unread dot (`u`). All three read one run state: s.turn and s.queue.
\* Delivery means one committed model-context input, not one provider request.
\* See README.md for bounds, fairness and controls. Code records the other
\* actions with modelStep("ConversationRun", ...); tests/dev/model_trace.ts
\* checks those traces with Bounded = FALSE, which lifts the one-shot bounds.
\* Environment actions: Reload Restart CutStream Change Tick Jump FinishTick CompactionDone Notice Poll TreeServe TreeApply
\* (a page reload, a server restart, Pi cutting a provider stream, a settings,
\* context-size or background-work change, time, a clock jump, Pi finishing an
\* admitted compaction, and the per-backend tree read that serves every row).
CONSTANTS Bug, Messages, Devices, MaxOpens, Caching, Bounded
VARIABLES s, c, u
vars == <<s, c, u>>
\* Unbounded traces leave the one-shot flags unset.
Once(done) == Bounded => ~done

\* ---- Run state ----
Running(t) == t.turn # "idle"
Queued(t) == Len(t.queue) > 0
\* Own work as cacheWarmBusy(cid, false) reads it: a run or any inbox item.
Own(t) == Running(t) \/ Queued(t)

\* ---- Cache capture (c) ----
\* Relative time: due=2, dispatch/admission deadline=3, cache expiry=4.
\* Tokens 0/1/2 mean below/at/above the minimum. `background` is shells or
\* working descendants.
Modes == {"none", "warm", "compact"}
Busy(r, t) == Own(t) \/ r.background
CompactBusy(r, t) == Own(t) \/ (r.warm /\ r.background)
ExpectedCompact(r, t) == r.live /\ r.compact /\ r.tokens >= 1 /\ ~CompactBusy(r, t)
ExpectedWarm(r, t) == r.live /\ r.warm /\ Busy(r, t)
Allowed(r, t) ==
  /\ r.live
  /\ (r.compact \/ Bug = "compact-switch")
  /\ (r.tokens >= 1 \/ Bug = "minimum")
  /\ (Bug # "strict-min" \/ r.tokens > 1)
  /\ (~Running(t) \/ Bug = "turn")
  /\ (~Queued(t) \/ Bug = "queue")
  /\ (~(r.warm /\ r.background) \/ Bug = "tree")
  /\ (Bug # "waiting" \/ ~r.background)
  /\ (Bug # "coupled" \/ r.warm)
  /\ (r.age <= 3 \/ Bug = "deadline")
Mode(r, t) ==
  IF ~r.live THEN "none"
  ELSE IF Busy(r, t) /\ (r.warm \/ Bug = "warm-switch") /\ Bug # "no-warm"
       THEN "warm"
  ELSE IF Allowed(r, t) THEN "compact" ELSE "none"
\* cache-warm.ts reconcile(): it runs after every commit, so a send step that
\* changes own work reconciles in the same step.
Reconcile(r, t) ==
  LET mode == Mode(r, t)
      stopCompact == r.mode = "compact" /\ CompactBusy(r, t)
                     /\ ~(Bug = "tree" /\ ~Own(t))
      retire == ~r.live \/ stopCompact
                \/ (mode = "none" /\ (~Busy(r, t) \/ ~r.compact))
      cancel == ~r.live \/ (retire /\ Bug # "cancel")
  IN [r EXCEPT !.live = IF cancel THEN FALSE ELSE @,
               !.mode = IF cancel THEN "none" ELSE mode,
               !.retired = @ \/ retire,
               !.lostCompact = @ \/ (cancel /\ ExpectedCompact(r, t) /\ r.age <= 3),
               !.lostWarm = @ \/ (cancel /\ ExpectedWarm(r, t) /\ ~stopCompact
                                        /\ r.age <= 3)]
Pending(r) == r.phase \in {"timer", "admission"}
\* The capture after a send step leaves the run state t.
Follow(t) ==
  c' = IF Pending(c) /\ <<Running(t), Queued(t)>> # <<Running(s), Queued(s)>>
       THEN Reconcile([c EXCEPT !.owed = FALSE, !.warmOwed = FALSE], t)
       ELSE c
\* A new capture of the latest request, reconciled at once (capture()).
Fresh(r, t) ==
  Reconcile([r EXCEPT !.live = r.warm \/ r.compact, !.age = 0, !.epoch = 0,
                      !.mode = "none", !.phase = "timer", !.owed = FALSE,
                      !.warmOwed = FALSE, !.retired = ~(r.warm \/ r.compact),
                      !.warmed = {}, !.compacted = {}], t)

\* ---- Views and dot (u) ----
Ids == 1..Len(u.streams)
Live(i) == u.streams[i].c = "open" /\ u.streams[i].s = "reg"
Stale(i) == u.streams[i].c = "closed" /\ u.streams[i].s = "reg"
Viewer == \E i \in Ids : u.streams[i].s = "reg"
\* A finished stream leaves the list: MaxOpens bounds open streams at a time.
Drop(r, i) == [r EXCEPT !.streams = [j \in 1..Len(r.streams) - 1 |->
                 IF j < i THEN r.streams[j] ELSE r.streams[j + 1]]]
\* With replies numbered as they finish, `owed` says no device had the latest
\* on screen, `acked` that the latest acknowledgement (viewedAt) came after it,
\* and `ackedUnseen` that an acknowledgement covers a reply no device saw.
SetUnread(r, v) ==
  IF v = r.unread THEN r
  ELSE [r EXCEPT !.unread = v, !.notice = [d \in Devices |-> TRUE]]
\* markViewed/recordViewed: covers every finished reply, clears the dot.
Ack(r) == SetUnread([r EXCEPT !.acked = TRUE, !.ackedUnseen = r.owed], FALSE)
\* A run ends with a reply: its report is owed. The drain guard assumes a
\* closed stream's teardown reaches the server before the next reply finishes.
\* Without devices (Devices = {}) the dot is not checked: replies leave u alone.
Reply ==
  /\ Bug = "drain" \/ \A i \in Ids : ~Stale(i)
  /\ LET live == \E i \in Ids : Live(i)
     IN u' = IF Devices = {} THEN u
             ELSE [u EXCEPT !.report = TRUE, !.acked = FALSE, !.owed = ~live,
                            !.ackedUnseen = @ /\ ~live]

Init ==
  /\ \E explicit \in IF Bounded THEN [Messages -> BOOLEAN]
                     ELSE {[m \in Messages |-> FALSE]} :
     s = [explicit |-> explicit, client |-> [m \in Messages |-> "new"],
          reply |-> [m \in Messages |-> "none"],
          aimedBusy |-> [m \in Messages |-> FALSE],
          version |-> [m \in Messages |-> 0],
          seen |-> {}, accepted |-> {}, order |-> <<>>, queue |-> <<>>,
          delivered |-> <<>>, turn |-> "stream", reloaded |-> FALSE,
          restarted |-> FALSE, stopped |-> FALSE, retried |-> {},
          withdrawn |-> {}, badReplayStop |-> FALSE]
  \* Bounded: the capture of the running turn's request. Traces start with none.
  /\ \E warm, compact, background \in BOOLEAN, tokens \in 0..2:
     LET none == [warm |-> warm, compact |-> compact, background |-> background,
                  tokens |-> tokens, live |-> FALSE, age |-> 0, epoch |-> 0,
                  mode |-> "none", phase |-> "done", task |-> "none",
                  changed |-> FALSE, recaptured |-> FALSE, owed |-> FALSE,
                  warmOwed |-> FALSE, retired |-> TRUE, lostCompact |-> FALSE,
                  lostWarm |-> FALSE, warmed |-> {}, compacted |-> {},
                  badMinimum |-> FALSE, badTurn |-> FALSE, badQueue |-> FALSE,
                  badTree |-> FALSE, badSwitch |-> FALSE,
                  badDeadline |-> FALSE, badInvalid |-> FALSE]
     IN /\ Caching \/ (~(warm \/ compact \/ background) /\ tokens = 0)
        /\ c = IF Bounded /\ Caching THEN Fresh(none, s) ELSE none
  /\ u = [ui |-> [d \in Devices |-> "away"], streams |-> <<>>, unread |-> FALSE,
          notice |-> [d \in Devices |-> FALSE],
          read |-> [d \in Devices |-> "none"],
          shown |-> [d \in Devices |-> FALSE],
          owed |-> FALSE, acked |-> FALSE, ackedUnseen |-> FALSE,
          report |-> FALSE]

\* ---- Send steps ----
Wire(m) == <<m, s.version[m]>>
Count(m) == Cardinality({i \in 1..Len(s.delivered) : s.delivered[i] = m})
First(m) == CHOOSE i \in 1..Len(s.order) : s.order[i] = m
Remove(q, m) == SelectSeq(q, LAMBDA x : x # m)

\* Persist before clearing the composer. One unchanged recipient/owner.
Save(m) ==
  /\ s.client[m] = "new"
  /\ \A n \in Messages : n < m => s.client[n] # "new"
  /\ s' = [s EXCEPT !.client[m] = "saved"]
  /\ UNCHANGED <<c, u>>

\* The browser lock admits only the oldest saved entry. Failed entries remain
\* visible and block later entries until explicitly removed (outside scope).
Attempt(m) ==
  /\ s.client[m] = "saved"
  /\ \A n \in Messages : n < m => s.client[n] = "done"
  /\ s' = [s EXCEPT !.client[m] = "flight", !.reply[m] = "none",
                   \* Only the stale-steer control reads the busy snapshot.
                   !.aimedBusy[m] = Bug = "stale-steer" /\ s.turn # "idle"]
  /\ UNCHANGED <<c, u>>

\* Atomic persistent request lookup + inbox/context insertion. The HTTP
\* response's earlier `steer` snapshot is not an admission decision.
Admit(m) ==
  /\ s.client[m] = "flight" /\ s.reply[m] = "none"
  /\ LET known == Wire(m) \in s.seen
         stale == Bug = "stale-steer" /\ s.aimedBusy[m] /\ s.turn = "idle"
         explicitStop == s.explicit[m] /\ (~known \/ Bug = "interrupt-retry") /\
                         s.turn # "idle"
         replayStop == explicitStop /\ known
         t == [s EXCEPT
           !.reply[m] = "ok", !.seen = @ \cup {Wire(m)},
           !.accepted = @ \cup {m},
           !.order = IF m \in s.accepted THEN @ ELSE Append(@, m),
           !.queue = IF known \/ stale THEN @ ELSE Append(@, m),
           !.turn = IF explicitStop THEN "idle" ELSE @,
           !.badReplayStop = @ \/ replayStop]
     IN s' = t /\ Follow(t)
  /\ UNCHANGED u

\* Permanent refusal occurs before admission, and remains visible on reload.
Reject(m) ==
  /\ s.client[m] = "flight" /\ s.reply[m] = "none"
  /\ m \notin s.accepted
  /\ s' = [s EXCEPT !.reply[m] = "failed"]
  /\ UNCHANGED <<c, u>>
Respond(m) ==
  /\ s.client[m] = "flight" /\ s.reply[m] # "none"
  /\ s' = [s EXCEPT !.client[m] = IF s.reply[m] = "ok" THEN "done" ELSE "failed",
                   !.reply[m] = "none"]
  /\ UNCHANGED <<c, u>>

\* The operator retries a failed entry, under the same key.
Resend(m) ==
  /\ s.client[m] = "failed"
  /\ s' = [s EXCEPT !.client[m] = "saved"]
  /\ UNCHANGED <<c, u>>

\* One ambiguous timeout, before or after commit; retry retains the wire id.
Retry(m) ==
  /\ s.client[m] = "flight" /\ Once(m \in s.retried)
  /\ s' = [s EXCEPT !.client[m] = "saved", !.reply[m] = "none",
                   !.retried = IF Bounded THEN @ \cup {m} ELSE @]
  /\ UNCHANGED <<c, u>>

\* Reload loses memory/response, not the saved outbox or server request ledger.
Reload ==
  /\ Once(s.reloaded)
  /\ s' = [s EXCEPT !.reloaded = Bounded,
       !.client = [m \in Messages |-> IF s.client[m] = "flight" THEN "saved"
                                    ELSE s.client[m]],
       !.reply = [m \in Messages |-> "none"],
       !.version = [m \in Messages |->
         IF Bug = "reload-id" /\ s.client[m] = "flight" THEN 1 ELSE s.version[m]]]
  /\ UNCHANGED <<c, u>>

\* Interrupting the provider stream preserves the durable steer; tool work
\* continues. The next tools/final boundary drains all operator steers in order.
CutStream ==
  /\ s.turn = "stream" /\ Len(s.queue) > 0
  /\ s' = [s EXCEPT !.turn = "tools"]
  /\ UNCHANGED <<c, u>>
Boundary ==
  /\ s.turn = "tools" /\ Len(s.queue) > 0
  /\ LET t == [s EXCEPT !.delivered = @ \o s.queue, !.queue = <<>>,
                        !.turn = "stream"]
     IN s' = t /\ Follow(t)
  /\ UNCHANGED u
\* The run ends with a reply.
Complete ==
  /\ s.turn # "idle"
  /\ LET t == [s EXCEPT !.turn = "idle"] IN s' = t /\ Follow(t)
  /\ Reply

\* Stop aborts only the run task. A committed input stays in model context;
\* queued input is retained for idle promotion, including across restart. A
\* stopped run reports no reply; when its report replaces an unreported earlier
\* one, it still carries that earlier reply's time (report.ts), so the earlier
\* report stays owed and is judged later.
Stop ==
  /\ Once(s.stopped) /\ s.turn # "idle"
  /\ LET t == [s EXCEPT !.stopped = Bounded, !.turn = "idle",
                        !.queue = IF Bug = "stop-drop" THEN <<>> ELSE @]
     IN s' = t /\ Follow(t)
  /\ u' = IF Bug = "coalesce" THEN [u EXCEPT !.report = FALSE] ELSE u
\* A restart loses in-memory captures; Pi's compaction task survives.
Restart ==
  /\ Once(s.restarted)
  /\ s' = [s EXCEPT !.restarted = Bounded, !.turn = "idle",
                   !.queue = IF Bug = "restart-drop" THEN <<>> ELSE @,
                   !.seen = IF Bug = "restart-ledger" THEN {} ELSE @]
  /\ c' = [c EXCEPT !.live = FALSE, !.retired = TRUE, !.mode = "none",
                    !.phase = "done", !.owed = FALSE, !.warmOwed = FALSE]
  /\ UNCHANGED u

\* follow.ts promotes the oldest input at idle; a new admission joins behind
\* old queued inputs, rather than bypassing them with an idle fast path. Pi
\* admits and places input whatever compaction or warm replay is in flight.
Promote ==
  /\ s.turn = "idle" /\ Len(s.queue) > 0
  /\ Bug = "compact-holds" => c.task = "none"
  /\ LET m == IF Bug = "reverse" THEN s.queue[Len(s.queue)] ELSE Head(s.queue)
         t == [s EXCEPT !.delivered = Append(@, m), !.queue = Remove(@, m),
                        !.turn = "stream"]
     IN s' = t /\ Follow(t)
  /\ UNCHANGED u

\* The operator removes or edits a queued input. Pi aborts it only while it
\* is still queued, atomically with placement, so a placed input stays placed.
Withdraw(m) ==
  /\ Once(s.withdrawn # {}) /\ \E i \in 1..Len(s.queue) : s.queue[i] = m
  /\ LET t == [s EXCEPT !.withdrawn = @ \cup {m},
                        !.queue = IF Bug = "withdraw-placed" THEN @ ELSE Remove(@, m)]
     IN s' = t /\ Follow(t)
  /\ UNCHANGED u

\* ---- Cache steps ----
\* A provider request replaces the capture (capture()).
Capture ==
  /\ Caching /\ s.turn = "stream" /\ Once(c.recaptured)
  /\ c' = [Fresh(c, s) EXCEPT !.recaptured = Bounded]
  /\ UNCHANGED <<s, u>>

\* One settings, context-size or background-work change.
Change ==
  /\ Once(c.changed) /\ Pending(c)
  /\ \E warm, compact, background \in BOOLEAN, tokens \in 0..2:
       c' = Reconcile([c EXCEPT !.warm = warm, !.compact = compact,
                                !.background = background, !.tokens = tokens,
                                !.changed = Bounded, !.owed = FALSE,
                                !.warmOwed = FALSE], s)
  /\ UNCHANGED <<s, u>>

\* invalidatePromptCache: a model or context change, close or deletion.
\* Traces also record it when no capture is pending.
Invalidate ==
  /\ Once(c.changed) /\ (Bounded => Pending(c))
  /\ c' = [c EXCEPT !.live = FALSE, !.retired = TRUE, !.changed = Bounded,
                    !.mode = "none", !.owed = FALSE, !.warmOwed = FALSE]
  /\ UNCHANGED <<s, u>>

Tick ==
  /\ Pending(c) /\ c.age < 4
  /\ ~(c.age = 3 /\ (c.phase = "admission" \/ c.mode # "none"))
  /\ c' = [c EXCEPT !.age = @ + 1,
                    !.owed = IF c.age = 1 THEN ExpectedCompact(c, s) ELSE @,
                    !.warmOwed = IF c.age = 1 THEN ExpectedWarm(c, s) ELSE @]
  /\ UNCHANGED <<s, u>>

\* A clock jump may miss the deadline; it owes no progress before expiry.
Jump ==
  /\ Once(c.changed) /\ Pending(c) /\ c.age < 4
  /\ c' = [c EXCEPT !.age = 4, !.changed = Bounded, !.owed = FALSE,
                    !.warmOwed = FALSE]
  /\ UNCHANGED <<s, u>>

\* The shared timer's callback in compact mode.
DispatchCompact ==
  /\ c.phase = "timer" /\ c.mode = "compact" /\ c.age >= 2
  /\ c' = IF Allowed(c, s)
          THEN [c EXCEPT !.phase = "admission"]
          ELSE [c EXCEPT !.phase = "done", !.mode = "none"]
  /\ UNCHANGED <<s, u>>

\* The adapter's allowed() recheck and the Pi commit that creates the task;
\* serialized with send admission, so it reads the current run state.
AdmitCompaction ==
  /\ c.phase = "admission"
  /\ LET allow == Allowed(c, s) \/ Bug = "recheck"
     IN c' = [c EXCEPT !.phase = "done",
                       !.task = IF allow THEN "running" ELSE @,
                       !.compacted = IF allow THEN @ \cup {c.epoch} ELSE @,
                       !.badMinimum = @ \/ (allow /\ c.tokens < 1),
                       !.badTurn = @ \/ (allow /\ Running(s)),
                       !.badQueue = @ \/ (allow /\ Queued(s)),
                       !.badTree = @ \/ (allow /\ c.warm /\ c.background),
                       !.badSwitch = @ \/ (allow /\ ~c.compact),
                       !.badDeadline = @ \/ (allow /\ c.age > 3),
                       !.badInvalid = @ \/ (allow /\ ~c.live)]
  /\ UNCHANGED <<s, u>>

\* Pi finishes the compaction task; its summary queues behind a busy run.
CompactionDone ==
  /\ c.task = "running"
  /\ c' = [c EXCEPT !.task = "none"]
  /\ UNCHANGED <<s, u>>

\* A successful exact replay renews the cache window and reconciles again.
Replay ==
  /\ c.phase = "timer" /\ c.mode = "warm" /\ c.age >= 2
  /\ LET allow == c.live /\ (c.warm \/ Bug = "warm-switch")
                    /\ Busy(c, s) /\ c.age <= 3
         renewed == allow /\ c.epoch = 0 /\ Bug # "renewal"
         r == [c EXCEPT !.warmed = IF allow THEN @ \cup {c.epoch} ELSE @,
                        !.badSwitch = @ \/ (allow /\ ~c.warm),
                        !.epoch = IF renewed THEN 1 ELSE @,
                        !.age = IF renewed THEN 0 ELSE @,
                        !.owed = FALSE, !.warmOwed = FALSE, !.mode = "none"]
     IN c' = IF allow /\ c.epoch = 0 THEN Reconcile(r, s)
             ELSE [r EXCEPT !.phase = "done"]
  /\ UNCHANGED <<s, u>>

FinishTick ==
  /\ Caching /\ c.phase = "done" /\ c.age < 4
  /\ c' = [c EXCEPT !.age = @ + 1]
  /\ UNCHANGED <<s, u>>

\* ---- View steps ----
\* A device shows the conversation: selected, visible, not behind the phone
\* list, so it opens an events stream with viewing=true (focused-events.ts).
Open(d) ==
  /\ u.ui[d] = "away" /\ Len(u.streams) < MaxOpens
  /\ u' = [u EXCEPT !.ui[d] = "viewing",
                    !.streams = Append(@, [d |-> d, c |-> "open", s |-> "sent"])]
  /\ UNCHANGED <<s, c>>

\* Switching away, hiding the tab or showing the phone list closes streams.
Leave(d) ==
  /\ u.ui[d] = "viewing"
  /\ u' = [u EXCEPT !.ui[d] = "away",
                    !.streams = [i \in Ids |->
                      IF u.streams[i].d = d THEN [u.streams[i] EXCEPT !.c = "closed"]
                      ELSE u.streams[i]]]
  /\ UNCHANGED <<s, c>>

\* addViewer, then the first read acknowledges; later reads do not. A request
\* aborted before it is served stops before reading.
Serve(i) ==
  /\ i \in Ids
  /\ u.streams[i].s = "sent"
  /\ u' = IF u.streams[i].c = "open"
          THEN Ack([u EXCEPT !.streams[i].s = "reg", !.owed = FALSE])
          ELSE IF Bug = "aborted-ack" THEN Ack(Drop(u, i))
          ELSE Drop(u, i)
  /\ UNCHANGED <<s, c>>

\* The server drops a closed stream's viewer and acknowledges once more.
Teardown(i) ==
  /\ i \in Ids
  /\ Stale(i)
  /\ u' = Ack(Drop(u, i))
  /\ UNCHANGED <<s, c>>

\* The run report's finishUnread: unread unless a viewer is registered or an
\* acknowledgement came after the reply finished.
Judge ==
  /\ u.report
  /\ u' = SetUnread([u EXCEPT !.report = FALSE], ~Viewer /\ ~u.acked)
  /\ UNCHANGED <<s, c>>

\* A notice starts a fresh tree read; the read in flight is discarded.
Notice(d) ==
  /\ u.notice[d]
  /\ u' = [u EXCEPT !.notice[d] = FALSE,
                    !.read[d] = IF Bug = "unfenced" /\ u.read[d] /= "none"
                                THEN @ ELSE "sent"]
  /\ UNCHANGED <<s, c>>
Poll(d) ==
  /\ u.read[d] = "none"
  /\ u' = [u EXCEPT !.read[d] = "sent"]
  /\ UNCHANGED <<s, c>>
TreeServe(d) ==
  /\ u.read[d] = "sent"
  /\ u' = [u EXCEPT !.read[d] = IF u.unread THEN "dot" ELSE "clear"]
  /\ UNCHANGED <<s, c>>
TreeApply(d) ==
  /\ u.read[d] \in {"dot", "clear"}
  /\ u' = [u EXCEPT !.shown[d] = (u.read[d] = "dot"), !.read[d] = "none"]
  /\ UNCHANGED <<s, c>>

Next ==
  \/ \E m \in Messages : Save(m) \/ Attempt(m) \/ Admit(m) \/ Reject(m) \/
                         Respond(m) \/ Resend(m) \/ Retry(m) \/ Withdraw(m)
  \/ Reload \/ CutStream \/ Boundary \/ Complete \/ Stop \/ Restart \/ Promote
  \/ Capture \/ Change \/ Invalidate \/ Tick \/ Jump \/ DispatchCompact
  \/ AdmitCompaction \/ CompactionDone \/ Replay \/ FinishTick \/ Judge
  \/ \E d \in Devices : Open(d) \/ Leave(d) \/ Notice(d) \/ Poll(d) \/
                        TreeServe(d) \/ TreeApply(d)
  \/ \E i \in 1..MaxOpens : Serve(i) \/ Teardown(i)

\* No fairness for cache steps: delivery must not depend on a compaction or
\* warm replay ever finishing.
Spec == Init /\ [][Next]_vars /\ WF_vars(Promote) /\ WF_vars(Complete) /\
  WF_vars(Judge) /\
  (\A m \in Messages : WF_vars(Attempt(m)) /\ WF_vars(Admit(m)) /\ WF_vars(Respond(m)))

\* Trace checks bound unlogged steps with these. No trace records the
\* sidebar's tree reads (they are per backend), so they stay out.
NoTreeReads == \A d \in Devices : u.read[d] = "none"
\* Server traces record no browser step; one saved entry at a time explains them.
OneSaved == Cardinality({m \in Messages : s.client[m] = "saved"}) <= 1
\* A trace with no stream step had no viewing stream.
NoStreams == u.streams = <<>>

\* ---- Properties ----
TypeOK ==
  /\ s.client \in [Messages -> {"new", "saved", "flight", "done", "failed"}]
  /\ s.reply \in [Messages -> {"none", "ok", "failed"}]
  /\ s.version \in [Messages -> 0..1]
  /\ s.queue \in Seq(Messages) /\ Len(s.queue) <= 4
  /\ s.delivered \in Seq(Messages) /\ Len(s.delivered) <= 4
  /\ s.turn \in {"idle", "stream", "tools"}
  /\ c.tokens \in 0..2 /\ c.age \in 0..4 /\ c.epoch \in 0..1 /\ c.mode \in Modes
  /\ c.phase \in {"timer", "admission", "done"} /\ c.task \in {"none", "running"}
  /\ c.warmed \subseteq 0..1 /\ c.compacted \subseteq 0..1

\* Sends
SingleDelivery == \A m \in Messages : Count(m) <= 1
MessageAccounted ==
  \A m \in s.accepted \ s.withdrawn : Count(m) > 0 \/ m \in {s.queue[i] : i \in 1..Len(s.queue)}
AdmissionOrder ==
  \A i, j \in 1..Len(s.delivered) :
    i < j => First(s.delivered[i]) <= First(s.delivered[j])
RetryKeepsRun == ~s.badReplayStop
WithdrawnNeverPlaced == \A m \in s.withdrawn : Count(m) = 0
AcceptedEventuallyDelivered ==
  \A m \in Messages : (m \in s.accepted) ~> (Count(m) = 1 \/ m \in s.withdrawn)

\* Cache capture
BeforeExpiry == ~c.lostCompact /\ (c.age < 4 \/ ~c.owed \/ c.epoch \in c.compacted)
WaitingWarms == ~c.lostWarm /\ (c.age < 4 \/ ~c.warmOwed \/ c.epoch \in c.warmed)
CancellationFinal == ~c.retired \/ ~c.live
MinimumRequired == ~c.badMinimum
OwnTurnFinished == ~c.badTurn
InputQueueEmpty == ~c.badQueue
WarmingWaitsForTree == ~c.badTree
SwitchesIndependent == ~c.badSwitch
DeadlineRespected == ~c.badDeadline
CurrentCapture == ~c.badInvalid
NoDoubleExpiry == c.warmed \cap c.compacted = {}

\* Views and dot: nothing in flight, the latest reply's report judged.
Settled ==
  /\ \A i \in Ids : u.streams[i].s /= "sent" /\ ~Stale(i)
  /\ \A d \in Devices : ~u.notice[d] /\ u.read[d] = "none"
  /\ ~u.report
DotMatches == Settled => u.unread = u.owed
ShownCurrent == Settled => \A d \in Devices : u.shown[d] = u.unread

\* Across the three: an admitted send is placed whatever compaction or warm
\* replay is in flight; a finished reply nobody saw is unread once its report
\* is judged; an acknowledgement (including a closing stream's) never covers
\* a reply no device had on screen.
SendsNeverWaitForCache ==
  /\ (s.turn = "idle" /\ Len(s.queue) > 0) => ENABLED Promote
  /\ (s.turn = "tools" /\ Len(s.queue) > 0) => ENABLED Boundary
ReplyUnreadUntilSeen == (~u.report /\ u.owed) => u.unread
AckCoversOnlySeenReplies == ~u.ackedUnseen
=============================================================================
