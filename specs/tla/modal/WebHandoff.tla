----------------------------- MODULE WebHandoff -----------------------------
EXTENDS Naturals, FiniteSets

\* The optional Modal deployment's single-writer handoff of the web server:
\* containers that each claim the writer from the sleep-check Dict before
\* starting Bun, and stop hooks that publish a stop receipt once Bun's process
\* group provably exited. `group` is TRUE while a container's Bun process group
\* may be alive. `late` is TRUE while a container's failed final commit may
\* still land (Modal's own shutdown commit); Settle is the two-minute grace
\* period ending. A waiting container retries its claim from "new". Lose is a
\* container that disappears at any point without its stop hook, for example
\* after preemption; it stops renewing its lease but its group may live on.
\* Gone is that group ending: the container was torn down, or it fenced itself
\* after failing to renew for _FENCE_SECONDS. Expire is the lease passing
\* _LOST_SECONDS, longer than the fence, so a replacement may then claim
\* without a receipt. Human recovery (deploy.py unblock) is not modelled. The
\* code is Python and records no trace steps.
\* Environment actions: Start Claim Recheck Spawn SpawnFail Stop Exit Survive Publish Settle Lose Gone Expire
CONSTANTS Containers, Bug
VARIABLE s
vars == <<s>>

None == "none"

Init ==
  s = [writer |-> None,
       phase |-> [c \in Containers |-> "new"],
       prev |-> [c \in Containers |-> None],
       group |-> [c \in Containers |-> FALSE],
       receipt |-> [c \in Containers |-> FALSE],
       late |-> [c \in Containers |-> FALSE],
       expired |-> [c \in Containers |-> FALSE],
       claimed |-> [c \in Containers |-> None]]

Start(c) ==
  /\ s.phase[c] = "new"
  /\ s' = [s EXCEPT !.phase[c] = "read", !.prev[c] = s.writer]

\* The first writer is an atomic put-if-absent; later ones claim the previous
\* writer's receipt, or its expired lease, once (claimed:<receipt> is put-if-absent).
Claim(c) ==
  /\ s.phase[c] = "read"
  /\ LET p == s.prev[c] IN
       IF p = None
       THEN s' = IF s.writer = None
                 THEN [s EXCEPT !.writer = c, !.phase[c] = "claimed"]
                 ELSE [s EXCEPT !.phase[c] = "new"]
       ELSE s' = IF (s.receipt[p] \/ s.expired[p]) /\ s.claimed[p] = None
                    /\ (~s.late[p] \/ Bug = "no-grace")
                 THEN [s EXCEPT !.claimed[p] = c, !.phase[c] = "recheck"]
                 ELSE [s EXCEPT !.phase[c] = "new"]

Recheck(c) ==
  /\ s.phase[c] = "recheck"
  /\ s' = IF s.writer = s.prev[c]
          THEN [s EXCEPT !.writer = c, !.phase[c] = "claimed"]
          ELSE [s EXCEPT !.phase[c] = "new"]

Spawn(c) ==
  /\ s.phase[c] = "claimed"
  /\ s' = [s EXCEPT !.group[c] = TRUE, !.phase[c] = "running"]

\* Startup failed before Bun spawned: no child means no writer.
SpawnFail(c) ==
  /\ s.phase[c] = "claimed"
  /\ s' = [s EXCEPT !.receipt[c] = TRUE, !.phase[c] = "done"]

Stop(c) ==
  /\ s.phase[c] = "running"
  /\ s' = [s EXCEPT !.phase[c] = "stopping",
                    !.receipt[c] = (Bug = "early-receipt")]

\* SIGTERM, then SIGKILL if needed, until the group is proven gone.
Exit(c) ==
  /\ s.phase[c] = "stopping"
  /\ s' = [s EXCEPT !.group[c] = FALSE, !.phase[c] = "exited"]

\* Forced cleanup failed: no receipt; the group may live on.
Survive(c) ==
  /\ s.phase[c] = "stopping"
  /\ s' = [s EXCEPT !.phase[c] = "failed"]

\* The final commit succeeds or not; the receipt records its outcome.
Publish(c) ==
  /\ s.phase[c] = "exited"
  /\ \E committed \in BOOLEAN :
       s' = [s EXCEPT !.phase[c] = "done", !.late[c] = ~committed,
                      !.receipt[c] = s.receipt[c] \/ committed \/ Bug # "commit-gated"]

Settle(c) ==
  /\ s.late[c]
  /\ s' = [s EXCEPT !.late[c] = FALSE]

Lose(c) ==
  /\ s.phase[c] \in {"read", "recheck", "claimed", "running", "stopping", "exited"}
  /\ s' = [s EXCEPT !.phase[c] = "lost"]

Gone(c) ==
  /\ s.phase[c] \in {"lost", "failed"}
  /\ s.group[c]
  /\ s' = [s EXCEPT !.group[c] = FALSE]

\* Renewal stops once the stop hook starts, and the hook ends within Modal's
\* 30-second grace, far below _LOST_SECONDS: only a hook that ended without a
\* receipt, or a lost container, can expire. The lease outlives the fence, so
\* it expires only after the group ended.
Expire(c) ==
  /\ s.phase[c] \in {"failed", "lost"}
  /\ ~s.expired[c]
  /\ (~s.group[c] \/ Bug = "no-fence")
  /\ s' = [s EXCEPT !.expired[c] = TRUE]

Next == \E c \in Containers :
  Start(c) \/ Claim(c) \/ Recheck(c) \/ Spawn(c) \/ SpawnFail(c) \/ Stop(c)
    \/ Exit(c) \/ Survive(c) \/ Publish(c) \/ Settle(c) \/ Lose(c) \/ Gone(c) \/ Expire(c)
Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ s.writer \in Containers \cup {None}
  /\ \A c \in Containers :
       /\ s.phase[c] \in {"new", "read", "recheck", "claimed", "running", "stopping",
                          "exited", "done", "failed", "lost"}
       /\ s.prev[c] \in Containers \cup {None}
       /\ s.group[c] \in BOOLEAN /\ s.receipt[c] \in BOOLEAN /\ s.late[c] \in BOOLEAN
       /\ s.expired[c] \in BOOLEAN
       /\ s.claimed[c] \in Containers \cup {None}

NoTwoWriters == Cardinality({c \in Containers : s.group[c]}) <= 1
\* No Bun runs while another container's failed final commit may still land.
NoLateCommitOverlap == \A c, d \in Containers : s.group[c] /\ s.late[d] => c = d
\* A stop hook that proved its group exited always leaves a claimable receipt.
ProvenStopReceipted == \A c \in Containers : s.phase[c] = "done" => s.receipt[c]
=============================================================================
