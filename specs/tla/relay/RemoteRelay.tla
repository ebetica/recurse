---------------------------- MODULE RemoteRelay ----------------------------
EXTENDS Naturals, FiniteSets

\* One connection between a home and a remote, named by the home's backend
\* key: the home's sends to the remote (Out), the remote's messages for the
\* home (Back), the home's relay polls and check-ins, the remote's sleep
\* answers, and the key's revocation, explicit successes and the home's
\* restarts. See README.md for properties, bounds and controls. Code records
\* every action with modelStep("RemoteRelay", ...) under the key's id;
\* tests/dev/model_trace.ts conforms the traces without hidden steps.
\* Every action is a code step; none is an environment action.
CONSTANTS Out, Back, Ops, Bug, MaxRetries, MaxRevocations, MaxLoads
VARIABLE s
vars == <<s>>

Messages == Out \cup Back
\* The wire id a message carries on its current attempt.
WireId(m) == <<m, IF Bug = "unstable-id" /\ m \in Out THEN s.retries[m] ELSE 0>>
\* A message for the home that keeps the remote from answering sleep: offered
\* live and not yet answered (queued rows do not count; claims take them).
Pending(m) ==
  s.back[m] = "live" \/ (s.back[m] = "claimed" /\ m \notin s.stored)

Init ==
  s = [out |-> [m \in Out |-> "new"], back |-> [m \in Back |-> "new"],
       stored |-> {}, seen |-> {}, delivered |-> [m \in Messages |-> 0],
       retries |-> [m \in Out |-> 0], expired |-> {},
       revoked |-> FALSE, token |-> 0, issued |-> [o \in Ops |-> 0],
       captured |-> {}, check |-> "none", loads |-> 0,
       early |-> FALSE, badPause |-> FALSE, badWake |-> FALSE,
       badAuto |-> FALSE, badResume |-> FALSE]

(***************************************************************************
 Home to remote. A send is submitted once its first readiness check passes;
 each attempt posts the same client_message_id. A response the home cannot
 use (lost, refused while starting, server error) is a retry; an outcome
 with a message id acknowledges it. Fail is the send's final outcome
 without one; `refused` is a not-found or not-ready answer, which the home
 accepts as final only after rechecking the remote.
***************************************************************************)
Submit(m) ==
  IF m \in Out
  THEN /\ s.out[m] = "new" /\ ~s.revoked
       /\ s' = [s EXCEPT !.out[m] = "queued"]
  ELSE /\ s.back[m] = "new"
       /\ s' = [s EXCEPT !.back[m] = "live"]
Send(m) ==
  /\ m \in Out /\ s.out[m] = "queued"
  /\ s' = [s EXCEPT !.out[m] = "inflight"]
Retry(m) ==
  /\ m \in Out /\ s.out[m] = "inflight" /\ s.retries[m] < MaxRetries
  /\ s' = [s EXCEPT !.out[m] = "queued", !.retries[m] = @ + 1]
Ack(m) ==
  /\ m \in Out /\ s.out[m] = "inflight" /\ s.delivered[m] > 0
  /\ s' = [s EXCEPT !.out[m] = "done"]
Fail(m, refused) ==
  /\ m \in Out /\ s.out[m] \in {"queued", "inflight"}
  /\ (refused /\ s.retries[m] = 0) => Bug = "startup-drop"
  /\ s' = [s EXCEPT !.out[m] = "failed",
                   !.early = @ \/ (refused /\ s.retries[m] = 0)]

\* The receiver admits a message under its wire id once (its persistent
\* request ledger, assumed atomic). The remote admits any delivery made with
\* the key, including ones another holder of the key sends directly; the
\* home admits claimed messages, directly or by relaying them on.
Accept(m) ==
  /\ m \in Back => s.back[m] \in {"claimed", "expired", "dropped"}
  /\ s' = [s EXCEPT !.seen = @ \cup {WireId(m)},
                   !.delivered[m] = IF WireId(m) \in s.seen THEN @ ELSE @ + 1]

(***************************************************************************
 Remote to home. A message is offered live while the home polls, or queued
 on disk (`stored`) for a home that is not; a live message nobody claims
 before its deadline is queued, and one claimed but unanswered becomes
 unconfirmed. Claims expire, so a claimed message may be claimed again. The
 queue drops its oldest messages beyond its quotas.
***************************************************************************)
Queue(m) ==
  /\ m \in Back /\ s.back[m] \in {"new", "live"}
  /\ s' = [s EXCEPT !.back[m] = "queued", !.stored = @ \cup {m}]
Claim(m) ==
  /\ m \in Back /\ s.back[m] \in {"live", "queued", "claimed"}
  /\ s' = [s EXCEPT !.back[m] = "claimed"]
Result(m, ok) ==
  /\ m \in Back /\ s.back[m] \in {"claimed", "expired", "dropped"}
  /\ ok => s.delivered[m] > 0
  /\ s' = [s EXCEPT !.back[m] = IF @ = "claimed"
                                THEN IF ok THEN "done" ELSE "failed" ELSE @,
                   !.stored = @ \ {m}]
Unconfirm(m) ==
  /\ m \in Back /\ s.back[m] = "claimed" /\ m \notin s.stored
  /\ s' = [s EXCEPT !.back[m] = "expired", !.expired = @ \cup {m}]
Drop(m) ==
  /\ m \in Back /\ m \in s.stored /\ s.back[m] \in {"queued", "claimed"}
  /\ s' = [s EXCEPT !.back[m] = "dropped", !.stored = @ \ {m},
                   !.expired = @ \cup {m}]

\* The remote answers a poll with sleep only while nothing for the home is
\* pending.
Pause ==
  LET busy == \E m \in Back : Pending(m) IN
  /\ ~busy \/ Bug = "idle-pause"
  /\ s' = [s EXCEPT !.badPause = @ \/ busy, !.check = "none"]

(***************************************************************************
 Home polling. With a check-in address the home asks it before an ordinary
 poll; a sleep answer means no poll reaches the remote's web server until
 another check-in says otherwise. A one-off poll after a callback (`push`)
 may wake it. Polls and background health probes start only while the key
 is not revoked; requests already started may finish.
***************************************************************************)
CheckIn(sleep) ==
  s' = [s EXCEPT !.check = IF sleep THEN "sleep" ELSE "wake"]
PollWeb(push) ==
  LET wakes == ~push /\ s.check = "sleep" IN
  /\ ~s.revoked \/ Bug = "revoked-poll"
  /\ ~wakes \/ Bug = "poll-wake"
  /\ s' = [s EXCEPT !.check = "none", !.badAuto = @ \/ s.revoked,
                   !.badWake = @ \/ wakes]
Probe ==
  /\ ~s.revoked \/ Bug = "revoked-poll"
  /\ s' = [s EXCEPT !.badAuto = @ \/ s.revoked, !.check = "none"]

(***************************************************************************
 Credentials. Every 401 records a new revocation. An explicit request
 (status check, transcript read) captures the latest one when it starts;
 its success clears revocation only if no newer 401 was recorded since,
 compared when the credential write commits. A home restart loads the
 saved flag, which must equal the last one set, and loses in-memory state;
 no send is in progress across it.
***************************************************************************)
Revoke ==
  /\ s.token < MaxRevocations
  /\ s' = [s EXCEPT !.revoked = TRUE, !.token = @ + 1]
Explicit(o) ==
  /\ o \in Ops /\ o \notin s.captured
  /\ s' = [s EXCEPT !.captured = @ \cup {o}, !.issued[o] = s.token]
Resume(o) ==
  /\ o \in s.captured /\ s.revoked
  /\ s.issued[o] = s.token \/ Bug = "stale-success"
  /\ s' = [s EXCEPT !.revoked = FALSE,
                   !.badResume = @ \/ s.issued[o] # s.token]
Load(r) ==
  /\ r = s.revoked /\ s.loads < MaxLoads
  /\ \A m \in Out : s.out[m] \notin {"queued", "inflight"}
  /\ s' = [s EXCEPT !.check = "none", !.captured = {}, !.loads = @ + 1]

Next ==
  \/ \E m \in Messages :
       Submit(m) \/ Send(m) \/ Retry(m) \/ Ack(m) \/ Accept(m) \/ Queue(m)
       \/ Claim(m) \/ Unconfirm(m) \/ Drop(m)
       \/ \E b \in BOOLEAN : Fail(m, b) \/ Result(m, b)
  \/ Pause \/ Probe \/ Revoke
  \/ \E b \in BOOLEAN : CheckIn(b) \/ PollWeb(b) \/ Load(b)
  \/ \E o \in Ops : Explicit(o) \/ Resume(o)

Spec == Init /\ [][Next]_vars /\
        \A m \in Messages : WF_vars(Send(m)) /\ WF_vars(Accept(m)) /\
          WF_vars(Ack(m)) /\ WF_vars(Fail(m, FALSE)) /\ WF_vars(Queue(m)) /\
          WF_vars(Unconfirm(m))

TypeOK ==
  /\ s.out \in [Out -> {"new", "queued", "inflight", "done", "failed"}]
  /\ s.back \in [Back -> {"new", "live", "queued", "claimed", "done",
                          "failed", "expired", "dropped"}]
  /\ s.stored \subseteq Back /\ s.expired \subseteq Back
  /\ \A w \in s.seen : w[1] \in Messages
  /\ s.delivered \in [Messages -> Nat] /\ s.retries \in [Out -> Nat]
  /\ s.captured \subseteq Ops /\ s.issued \in [Ops -> Nat]
  /\ s.check \in {"none", "sleep", "wake"}
  /\ \A name \in {"revoked", "early", "badPause", "badWake", "badAuto",
                  "badResume"} : s[name] \in BOOLEAN

SingleDelivery == \A m \in Messages : s.delivered[m] <= 1
NoPrematureLoss == ~s.early
PauseOnlyIdle == ~s.badPause
NoPollingWake == ~s.badWake
NoAutomaticWhileRevoked == ~s.badAuto
RevocationOwnership == ~s.badResume

\* Every send reaches an outcome, and no message for the home stays offered
\* live past its deadline: it is answered, queued or unconfirmed.
OutcomeReported ==
  /\ \A m \in Out : (s.out[m] # "new") ~> (s.out[m] \in {"done", "failed"})
  /\ \A m \in Back : Pending(m) ~> ~Pending(m)
=============================================================================
