------------------------------ MODULE AgentTree ------------------------------
EXTENDS Naturals, FiniteSets

\* The agent tree's lifecycle as one bounded state machine, not a storage
\* refinement: admission to the tree lifecycle lease (`s`: the in-process
\* reservation, its queue, the data-root flock, nesting, deadlines and an
\* outside flock holder), the parent graph (`t`) and subtree deletions (`r`).
\* Each lease caller is one lease token; each deletion is one reap job that
\* scans outside the lease, fences under it and retires members outside it.
\* See README.md for bounds and controls. Code records the other actions with
\* modelStep("AgentTree", ...); tests/dev/model_trace.ts checks those traces
\* with Bounded = FALSE, which starts from an empty tree.
\* Every action is recorded, Expire where code finds a caller's admission
\* deadline passed. Another process holding the data-root flock is a failed
\* attempt with that process as the blocker.
CONSTANTS Bug, Agents, Callers, Reapers, Quota, Contention, Bounded, None,
          External
VARIABLES s, t, r
vars == <<s, t, r>>
\* Agents and callers are positive integers; 0 is the top level.
Top == 0

\* ---- Tree ----
\* The status of an agent, or "top" for the top level.
St(a) == IF a = Top THEN "top" ELSE t.status[a]
Exists(a) == St(a) \in {"live", "deleting"}
Owned == Cardinality({a \in Agents : Exists(a)})
\* Every ancestor of a, following parent links of any status.
Chain(a) ==
  LET up[k \in 0..Cardinality(Agents)] ==
        IF k = 0 THEN a ELSE IF up[k - 1] = Top THEN Top
        ELSE t.parent[up[k - 1]]
  IN {up[k] : k \in 1..Cardinality(Agents)} \ {Top}
\* The rows a deletion scan reaches: a, then children of existing rows.
Subtree(a) ==
  LET up[k \in 0..Cardinality(Agents), d \in Agents] ==
        IF k = 0 THEN d
        ELSE IF up[k - 1, d] = Top \/ ~Exists(up[k - 1, d]) THEN Top
        ELSE t.parent[up[k - 1, d]]
  IN {a} \cup {d \in Agents : Exists(d) /\
                 \E k \in 1..Cardinality(Agents) : up[k, d] = a}
Fenced(j) == r.phase[j] = "fenced"

Init ==
  /\ s = [owner |-> None, kernel |-> None,
          phase |-> [p \in Callers |-> "reserve"],
          expired |-> [p \in Callers |-> FALSE],
          depth |-> [p \in Callers |-> 0],
          live |-> [p \in Callers |-> FALSE],
          spent |-> [p \in Callers |-> FALSE],
          fds |-> [p \in Callers |-> FALSE],
          busy |-> [p \in Callers |-> FALSE],
          blocker |-> [p \in Callers |-> None],
          kernelBlocker |-> [p \in Callers |-> None],
          work |-> [p \in Callers |-> "none"],
          args |-> [p \in Callers |-> <<Top, Top>>]]
  \* Bounded: agent 1 with child 2, agent 3, the rest not yet created.
  /\ t = [status |-> [a \in Agents |->
                      IF Bounded /\ a <= 3 THEN "live" ELSE "none"],
          parent |-> [a \in Agents |-> IF Bounded /\ a = 2 THEN 1 ELSE Top],
          epoch |-> 0, stamped |-> FALSE]
  /\ r = [phase |-> [j \in Reapers |-> "none"],
          root |-> [j \in Reapers |-> Top],
          scan |-> [j \in Reapers |-> {}],
          epoch |-> [j \in Reapers |-> 0],
          doomed |-> [j \in Reapers |-> {}],
          retired |-> [j \in Reapers |-> {}]]

\* ---- Admission: TreeLifecycle in mutation_guard.ts ----
\* Fresh top-level tokens in one process share a reservation and the kernel
\* flock with an independent process. Expiry can cross awaited queue,
\* preparation and polling boundaries; bodies and nested calls have no
\* deadline. Refusals record the blocker at the admission decision; kernel poll
\* expiry keeps its last failed attempt, as flockExclusive does.
Reserve(p) ==
  /\ s.phase[p] = "reserve" /\ s.work[p] = "none"
  /\ UNCHANGED <<t, r>>
  /\ IF Bug = "reservation" /\ s.expired[p]
     THEN s' = [s EXCEPT !.phase[p] = "done", !.busy[p] = TRUE,
                        !.blocker[p] = s.owner]
     ELSE IF s.owner = None
          THEN s' = [s EXCEPT !.owner = p, !.depth[p] = 1,
                             !.live[p] = TRUE, !.phase[p] = "prepare"]
          ELSE IF s.expired[p]
               THEN s' = [s EXCEPT !.phase[p] = "done", !.busy[p] = TRUE,
                                  !.blocker[p] = s.owner]
               ELSE s' = [s EXCEPT !.phase[p] = "queued"]

\* A release or the periodic report timer wakes a queued caller.
Wake(p) ==
  /\ s.phase[p] = "queued"
  /\ s' = [s EXCEPT !.phase[p] = "reserve"]
  /\ UNCHANGED <<t, r>>

Expire(p) ==
  /\ Contention
  /\ s.phase[p] \in {"reserve", "queued", "prepare", "flock", "kernelWait"}
  /\ ~s.expired[p]
  /\ s' = [s EXCEPT !.expired[p] = TRUE]
  /\ UNCHANGED <<t, r>>

Prepare(p) ==
  /\ s.phase[p] = "prepare"
  /\ s' = [s EXCEPT !.fds[p] = TRUE, !.phase[p] = "flock"]
  /\ UNCHANGED <<t, r>>

\* One nonblocking attempt; the outside process may hold the flock (only
\* when Contention is on).
Flock(p) ==
  /\ s.phase[p] = "flock"
  /\ UNCHANGED <<t, r>>
  /\ \E holder \in {s.kernel} \cup
                   (IF Contention /\ s.kernel = None THEN {External} ELSE {}) :
     IF Bug = "preparation" /\ s.expired[p]
     THEN s' = [s EXCEPT !.phase[p] = "close", !.busy[p] = TRUE,
                        !.blocker[p] = holder]
     ELSE IF holder = None
          THEN s' = [s EXCEPT !.kernel = p, !.phase[p] = "body"]
          ELSE IF s.expired[p]
               THEN s' = [s EXCEPT !.phase[p] = "close", !.busy[p] = TRUE,
                                  !.blocker[p] = holder]
               ELSE s' = [s EXCEPT !.phase[p] = "kernelWait",
                                  !.kernelBlocker[p] = holder]

Poll(p) ==
  /\ s.phase[p] = "kernelWait"
  /\ UNCHANGED <<t, r>>
  /\ IF s.expired[p]
     THEN s' = [s EXCEPT !.phase[p] = "close", !.busy[p] = TRUE,
                        !.blocker[p] = s.kernelBlocker[p]]
     ELSE s' = [s EXCEPT !.phase[p] = "flock"]

NestedEnter(p) ==
  /\ Contention
  /\ s.phase[p] = "body" /\ s.depth[p] = 1
  /\ s' = [s EXCEPT !.depth[p] = 2]
  /\ UNCHANGED <<t, r>>

NestedExit(p) ==
  /\ s.phase[p] = "body" /\ s.depth[p] = 2
  /\ s' = [s EXCEPT !.depth[p] = 1]
  /\ UNCHANGED <<t, r>>

\* The body returns; a checked create or move whose save failed is dropped.
Finish(p) ==
  /\ s.phase[p] = "body" /\ s.depth[p] = 1
  /\ s' = [s EXCEPT !.phase[p] = "unlock",
                     !.work[p] = IF @ = "none" THEN @ ELSE "done"]
  /\ UNCHANGED <<t, r>>

Unlock(p) ==
  /\ s.phase[p] = "unlock"
  /\ s' = [s EXCEPT !.kernel = None, !.phase[p] = "close"]
  /\ UNCHANGED <<t, r>>

Close(p) ==
  /\ s.phase[p] = "close"
  /\ s' = [s EXCEPT !.fds[p] = FALSE, !.phase[p] = "release"]
  /\ UNCHANGED <<t, r>>

Release(p) ==
  /\ s.phase[p] = "release" /\ ~s.fds[p]
  /\ s' = [s EXCEPT !.owner = None, !.depth[p] = 0,
                     !.live[p] = FALSE, !.spent[p] = TRUE,
                     !.phase[p] = "done"]
  /\ UNCHANGED <<t, r>>

ReuseSpent(p) ==
  /\ Contention
  /\ s.phase[p] \in {"done", "invalid"} /\ s.spent[p]
  /\ s' = [s EXCEPT !.phase[p] = "invalid"]
  /\ UNCHANGED <<t, r>>

\* ---- Tree operations under the lease ----
\* A body that holds the lease does one operation; the `unguarded-` controls
\* let a caller check and save without admission (phase "free").
Starts(p, bug) ==
  /\ s.work[p] = "none"
  /\ \/ s.phase[p] = "body" /\ s.depth[p] = 1
     \/ Bug = bug /\ s.phase[p] = "reserve"
Checked(p, work, args) ==
  [s EXCEPT !.work[p] = work,
            !.args[p] = IF work = "done" THEN <<Top, Top>> ELSE args,
            !.phase[p] = IF @ = "body" THEN @
                         ELSE IF work = "done" THEN "done" ELSE "free"]
Saved(p) ==
  [s EXCEPT !.work[p] = "done",
            !.phase[p] = IF @ = "free" THEN "done" ELSE @]

\* AgentTree.requestReparent: reparentError, then the edge save and topology
\* bump. Moving to the current parent saves nothing.
MoveRefused(a, to) ==
  \/ ~Exists(a) \/ St(to) \notin {"top", "live", "deleting"} \/ to = a
  \/ Bug # "move-during-reap" /\ "deleting" \in {St(a), St(to)}
  \/ to # Top /\ a \in Chain(to)
CheckMove(p, a, to) ==
  /\ Starts(p, "unguarded-move")
  /\ t.status[a] # "none" /\ St(to) # "none"
  /\ s' = Checked(p, IF MoveRefused(a, to) \/ t.parent[a] = to THEN "done"
                     ELSE "move", <<a, to>>)
  /\ UNCHANGED <<t, r>>
SaveMove(p) ==
  /\ s.work[p] = "move" /\ s.phase[p] \in {"body", "free"}
  /\ t' = [t EXCEPT !.parent[s.args[p][1]] = s.args[p][2], !.epoch = @ + 1]
  /\ s' = Saved(p)
  /\ UNCHANGED r

\* SupervisorCreate.createLocked: the owned-conversation quota and a live
\* parent, then the row save; the topology advances before the lease is
\* released. Fresh ids are unique.
CheckCreate(p, n, q) ==
  /\ Starts(p, "unguarded-create")
  /\ t.status[n] = "none" /\ q # n
  /\ \A o \in Callers : ~(s.work[o] = "create" /\ s.args[o][1] = n)
  /\ St(q) # "none"
  /\ s' = Checked(p, IF Owned < Quota /\ St(q) \in {"top", "live"}
                     THEN "create" ELSE "done", <<n, q>>)
  /\ UNCHANGED <<t, r>>
SaveCreate(p) ==
  /\ s.work[p] = "create" /\ s.phase[p] \in {"body", "free"}
  /\ t' = [t EXCEPT !.status[s.args[p][1]] = "live",
                    !.parent[s.args[p][1]] = s.args[p][2], !.epoch = @ + 1]
  /\ s' = Saved(p)
  /\ UNCHANGED r

\* ---- Subtree deletion: SupervisorReap in supervisor/reap.ts ----
\* requestReap: the root is marked as being deleted before the job runs.
Stamp(a) ==
  /\ Exists(a) /\ ~(Bounded /\ t.stamped)
  /\ t' = [t EXCEPT !.status[a] = "deleting", !.stamped = TRUE]
  /\ UNCHANGED <<s, r>>

\* doomedScan outside the lease, recording the topology epoch.
Scan(j, a) ==
  /\ \/ r.phase[j] = "none" /\ t.status[a] # "none"
     \/ r.phase[j] = "idle" /\ a = r.root[j]
  /\ r' = [r EXCEPT !.phase[j] = "scanned", !.root[j] = a,
                    !.scan[j] = Subtree(a), !.epoch[j] = t.epoch]
  /\ UNCHANGED <<s, t>>

\* reapFence under the lease: a changed topology rescans; a missing root ends
\* the job; otherwise the scan is fenced and every member is marked as being
\* deleted before the lease is released (`fence-intent` marks at the first
\* retirement instead, as before #3752).
Fence(p, j) ==
  /\ Starts(p, "") /\ r.phase[j] = "scanned"
  /\ s' = Checked(p, "done", <<Top, Top>>)
  /\ IF r.epoch[j] # t.epoch
     THEN r' = [r EXCEPT !.phase[j] = "idle"] /\ UNCHANGED t
     ELSE IF ~Exists(r.root[j])
          THEN r' = [r EXCEPT !.phase[j] = "done"] /\ UNCHANGED t
          ELSE /\ r' = [r EXCEPT !.phase[j] = "fenced",
                                 !.doomed[j] = r.scan[j]]
               /\ t' = IF Bug = "fence-intent" THEN t
                       ELSE [t EXCEPT !.status = [a \in Agents |->
                               IF a \in r.scan[j] /\ Exists(a)
                               THEN "deleting" ELSE @[a]]]

\* Outside the lease, reapRetire retires each member's storage, then
\* detachDeleted drops the rows of the retired members.
Retire(j, d) ==
  /\ Fenced(j) /\ d \in r.doomed[j] \ r.retired[j]
  /\ LET marked == IF Bug = "fence-intent" /\ r.retired[j] = {}
                   THEN [a \in Agents |->
                           IF a \in r.doomed[j] /\ Exists(a)
                           THEN "deleting" ELSE t.status[a]]
                   ELSE t.status
     IN t' = [t EXCEPT !.status = [marked EXCEPT ![d] = "deleted"]]
  /\ r' = [r EXCEPT !.retired[j] = @ \cup {d},
                    !.phase[j] = IF r.retired[j] \cup {d} = r.doomed[j]
                                 THEN "done"
                                 ELSE "fenced"]
  /\ UNCHANGED s

Next ==
  \/ \E p \in Callers :
       \/ Reserve(p) \/ Wake(p) \/ Expire(p) \/ Prepare(p) \/ Flock(p)
       \/ Poll(p) \/ NestedEnter(p) \/ NestedExit(p) \/ Finish(p)
       \/ Unlock(p) \/ Close(p) \/ Release(p) \/ ReuseSpent(p)
       \/ SaveMove(p) \/ SaveCreate(p)
       \/ \E a \in Agents, to \in Agents \cup {Top} : CheckMove(p, a, to)
       \/ \E n \in Agents, q \in Agents \cup {Top} : CheckCreate(p, n, q)
       \/ \E j \in Reapers : Fence(p, j)
  \/ \E a \in Agents : Stamp(a)
  \/ \E j \in Reapers : \/ \E a \in Agents : Scan(j, a) \/ Retire(j, a)
Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ s.owner \in Callers \cup {None}
  /\ s.kernel \in Callers \cup {None, External}
  /\ s.phase \in [Callers -> {"reserve", "queued", "prepare", "flock",
         "kernelWait", "body", "unlock", "close", "release", "done",
         "invalid", "free"}]
  /\ s.depth \in [Callers -> 0..2]
  /\ \A f \in {s.expired, s.live, s.spent, s.fds, s.busy} :
       f \in [Callers -> BOOLEAN]
  /\ \A f \in {s.blocker, s.kernelBlocker} :
       f \in [Callers -> Callers \cup {None, External}]
  /\ s.work \in [Callers -> {"none", "move", "create", "done"}]
  /\ t.status \in [Agents -> {"none", "live", "deleting", "deleted"}]
  /\ t.parent \in [Agents -> Agents \cup {Top}]
  /\ r.phase \in [Reapers -> {"none", "scanned", "idle", "fenced", "done"}]
  /\ \A j \in Reapers : r.doomed[j] \cup r.retired[j] \subseteq Agents

\* ---- Admission invariants ----
MutualExclusion ==
  /\ Cardinality({p \in Callers : s.phase[p] \in {"body", "unlock"}}) <= 1
  /\ \A p \in Callers : s.phase[p] \in {"body", "unlock"} =>
       s.owner = p /\ s.kernel = p /\ s.live[p]
BusyOnlyIfHeld ==
  \A p \in Callers : s.busy[p] => s.blocker[p] \notin {None, p}
CloseBeforeRelease ==
  \A p \in Callers : (s.fds[p] \/ s.kernel = p) => s.owner = p
TokenOwnership ==
  \A p \in Callers :
    /\ (s.live[p] <=> s.owner = p /\ s.depth[p] > 0)
    /\ (s.spent[p] => ~s.live[p] /\ s.depth[p] = 0)

\* ---- Tree invariants ----
NoCycle == \A a \in Agents : a \notin Chain(a)
\* A live agent's parent is not deleted, and a fenced subtree is closed: a
\* live agent under a fenced member is fenced too.
NoOrphan ==
  \A a \in Agents : t.status[a] = "live" =>
    /\ St(t.parent[a]) # "deleted"
    /\ \A j \in Reapers : Fenced(j) /\ t.parent[a] \in r.doomed[j] =>
         a \in r.doomed[j]
\* Every member a reap will still retire is still in the subtree it was asked
\* to delete: an agent moved out of it survives, or its move was refused.
MovedOutSurvives ==
  \A j \in Reapers : Fenced(j) =>
    \A d \in r.doomed[j] \ r.retired[j] : d = r.root[j] \/ r.root[j] \in Chain(d)
QuotaRespected == Owned <= Quota
=============================================================================
