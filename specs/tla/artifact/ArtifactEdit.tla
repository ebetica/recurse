---------------------------- MODULE ArtifactEdit ----------------------------
EXTENDS Integers, Sequences, FiniteSets

\* Versions index first-parent history. A save key also identifies side commit X,
\* the second parent of N unless N = X.
\* Environment actions: AgentWrite AgentCommit Restart LostReply Retry Read
CONSTANTS Tabs, Edits, AgentEdits, CanRestore, Faults, Bug
VARIABLE s
vars == <<s>>
Editors == 1..Tabs
Head == Len(s.log)
Tree(v) == s.log[v].tree
Tab(e) == s.tabs[e]
Key(e) == <<e, Tab(e).serial>>
Phase(e) == Tab(e).phase
Commit(parent, key, added, tree) ==
  [parent |-> parent, key |-> key, added |-> added, tree |-> tree]
InitialTab == [phase |-> "idle", serial |-> 0, base |-> {}, text |-> {},
               dirty |-> {}, sent |-> {}, snapshot |-> {}, v |-> 1]
Init ==
  s = [log |-> <<Commit(0, <<>>, {}, {})>>, required |-> {},
       pub |-> 1, versions |-> {1}, reader |-> 1, readText |-> {},
       writes |-> 0, work |-> {}, hook |-> 0, hookBase |-> 0, restore |-> 0, target |-> 0,
       typed |-> 0, discarded |-> {}, tabs |-> [e \in Editors |-> InitialTab],
       drafts |-> {}, created |-> {}, ledger |-> <<>>, faults |-> Faults]

\* Typing can continue while the previous snapshot is in flight. The tab's
\* text, base and pending request represent its durable browser entry.
Type(e) ==
  /\ s.typed < Edits
  /\ s' = [s EXCEPT !.typed = @ + 1,
             !.tabs[e].text = @ \cup {s.typed + 1},
             !.tabs[e].dirty = @ \cup {s.typed + 1}]
SendSave(e) ==
  /\ Phase(e) = "idle" /\ Tab(e).dirty # {}
  /\ s' = [s EXCEPT !.tabs[e].serial = @ + 1, !.tabs[e].phase = "request",
             !.tabs[e].snapshot = Tab(e).text, !.tabs[e].sent = Tab(e).dirty]
\* Confirmed discard before the request reaches the store. A save already
\* being processed is not cancellable and may still publish.
Discard(e) ==
  /\ Tab(e).dirty # {} /\ Phase(e) \in {"idle", "request"}
  /\ Phase(e) = "idle" \/ Key(e) \notin s.created
  /\ s' = [s EXCEPT !.discarded = @ \cup Tab(e).dirty,
             !.tabs[e] = [InitialTab EXCEPT !.serial = Tab(e).serial,
                          !.v = s.pub, !.base = Tree(s.pub), !.text = Tree(s.pub)]]
ApplyResult(e) ==
  LET t == Tab(e) IN
  /\ Phase(e) = "ok"
  /\ s' = [s EXCEPT !.tabs[e].phase = "idle",
             !.tabs[e].base = IF t.text = t.snapshot THEN Tree(t.v) ELSE t.snapshot,
             !.tabs[e].dirty = @ \ t.sent,
             !.tabs[e].text = IF t.text = t.snapshot THEN Tree(t.v) ELSE @]
ApplyRemote(e) ==
  /\ Phase(e) = "idle" /\ Tab(e).dirty = {} /\ s.pub > Tab(e).v
  /\ s' = [s EXCEPT !.tabs[e].v = s.pub, !.tabs[e].base = Tree(s.pub),
             !.tabs[e].text = Tree(s.pub)]
ShowConflict(e) ==
  /\ Phase(e) = "409"
  /\ s' = [s EXCEPT !.tabs[e].phase = "conflict"]
ResolveConflict(e) ==
  LET t == Tab(e) IN
  /\ Phase(e) = "conflict"
  /\ s' = [s EXCEPT !.tabs[e].phase = "idle", !.tabs[e].base = Tree(t.v),
             !.tabs[e].text = Tree(t.v) \cup t.dirty]

\* Entries store the response kind and version; immutable X and v determine
\* the response files. No key ages out while a retry is outstanding.
Record(e, result) ==
  LET entry == [key |-> Key(e), result |-> result, v |-> Tab(e).v] IN
  Append(IF Len(s.ledger) = 64 THEN Tail(s.ledger) ELSE s.ledger, entry)
Applied(k) == {i \in 1..Head : s.log[i].key = k}
SeqEntries == {s.ledger[i] : i \in 1..Len(s.ledger)}
SaveBegin(e) ==
  LET k == Key(e) IN
  /\ Phase(e) = "request"
  /\ IF Bug # "NoIdempotency" /\ (\E r \in SeqEntries : r.key = k)
     THEN s' = [s EXCEPT !.tabs[e].phase = "replay"]
     ELSE IF k \notin s.drafts
          THEN s' = [s EXCEPT !.tabs[e].phase = "draft"]
          ELSE IF Applied(k) = {}
               THEN s' = [s EXCEPT !.tabs[e].phase = "merge"]
               ELSE \* Crash after ff-only but before recording success.
                    s' = [s EXCEPT !.tabs[e].phase = "publish",
                           !.tabs[e].v = CHOOSE i \in Applied(k) : TRUE]
SaveReplay(e) ==
  /\ Phase(e) = "replay"
  /\ \E r \in SeqEntries :
       /\ r.key = Key(e)
       /\ s' = [s EXCEPT !.tabs[e].phase = r.result, !.tabs[e].v = r.v]
SaveDraft(e) ==
  /\ Phase(e) = "draft"
  /\ s' = [s EXCEPT !.drafts = @ \cup {Key(e)}, !.created = @ \cup {Key(e)},
             !.tabs[e].phase = "merge"]

\* Merge-file may conflict on divergent text. Clean merges add just the
\* operator's novel tokens; unchanged context isn't a second insertion.
SaveMerge(e) ==
  /\ Phase(e) = "merge"
  /\ \E result \in (IF Tab(e).base = Tree(Head) THEN {"advance"}
                   ELSE {"advance", "overlap"}) :
       s' = [s EXCEPT !.tabs[e].v = Head, !.tabs[e].phase = result]
SaveConflict(e) ==
  /\ Phase(e) = "overlap"
  /\ s' = [s EXCEPT !.ledger = Record(e, "409"), !.tabs[e].phase = "409"]
SaveAdvance(e) ==
  LET t == Tab(e)
      delta == (t.snapshot \ t.base) \cap t.sent
      n == Commit(t.v, Key(e), delta, Tree(t.v) \cup delta) IN
  /\ Phase(e) = "advance"
  /\ IF t.v # Head /\ Bug # "NoCas"
     THEN s' = [s EXCEPT !.tabs[e].phase = "merge"]
     ELSE /\ s.work = {} \/ Bug = "OverwriteDirtyTree"
          /\ s' = [s EXCEPT !.log = Append(@, n), !.required = @ \cup t.sent,
                     !.work = {}, !.tabs[e].v = Head + 1,
                     !.tabs[e].phase = "publish"]
SaveBlocked(e) ==
  /\ Phase(e) = "advance" /\ Tab(e).v = Head /\ s.work # {}
  /\ s' = [s EXCEPT !.tabs[e].phase = "blocked"]

\* Each publication is atomic; the hook builds outside the lock and verifies
\* HEAD and the original publication together inside its ref transaction.
Publish(v) == [s EXCEPT !.pub = v, !.versions = @ \cup {v}]
SavePublish(e) ==
  \/ /\ Phase(e) = "publish"
     /\ s' = [s EXCEPT !.versions = @ \cup {Tab(e).v},
                !.pub = IF Tab(e).v > @ THEN Tab(e).v ELSE @,
                !.tabs[e].phase = "done"]
  \/ /\ Bug = "PublishBeforeCommit" /\ Phase(e) = "advance"
     /\ s' = Publish(Head + 1)
SaveDone(e) ==
  /\ Phase(e) = "done"
  /\ s' = [s EXCEPT !.ledger = Record(e, "ok"), !.drafts = @ \ {Key(e)},
             !.tabs[e].phase = "ok"]

AgentWrite ==
  /\ s.writes < AgentEdits /\ s.work = {} /\ s.hook = 0
  /\ s' = [s EXCEPT !.writes = @ + 1, !.work = {Edits + s.writes + 1}]
AgentCommit ==
  /\ s.work # {}
  /\ s' = [s EXCEPT !.log = Append(@, Commit(Head, <<>>, s.work, Tree(Head) \cup s.work)),
             !.required = @ \cup s.work, !.work = {}, !.hook = -1]
HookRead ==
  /\ s.hook = -1
  /\ s' = [s EXCEPT !.hook = Head, !.hookBase = s.pub]
HookPublish ==
  /\ s.hook > 0
  /\ LET fresh == s.hook = Head /\ s.hookBase = s.pub
         next == IF fresh \/ Bug = "StaleHookPublish" THEN Publish(s.hook) ELSE s IN
     s' = [next EXCEPT !.hook = 0, !.hookBase = 0]
Restore(v) ==
  /\ CanRestore /\ s.restore = 0 /\ s.pub = Head /\ s.work = {}
  /\ v \in s.versions /\ v < s.pub
  /\ LET restored == IF Bug = "RestoreMovesRef" THEN Publish(v)
                     ELSE [Publish(Head + 1) EXCEPT
                           !.log = Append(@, Commit(Head, <<>>, {}, Tree(v))),
                           !.required = Tree(v)] IN
     s' = [restored EXCEPT !.restore = Head + 1, !.target = v]
Read ==
  /\ s.reader # s.pub
  /\ s' = [s EXCEPT !.reader = s.pub, !.readText = Tree(s.pub)]

\* An interrupted server forgets intermediate work but not Git or the
\* ledger. Reload restores the browser entry, including the same request.
Interrupted(t) == IF t.phase \in {"idle", "conflict", "blocked"} THEN t
                  ELSE [t EXCEPT !.phase = "retry"]
Restart ==
  /\ s.faults > 0
  /\ s' = [s EXCEPT !.faults = @ - 1,
             !.tabs = [e \in Editors |-> Interrupted(Tab(e))]]
Reload(e) ==
  /\ s.faults > 0 /\ Tab(e).dirty # {}
  /\ s' = [s EXCEPT !.faults = @ - 1, !.tabs[e] = Interrupted(Tab(e))]
LostReply(e) ==
  /\ s.faults > 0 /\ Phase(e) \in {"ok", "409", "blocked"}
  /\ s' = [s EXCEPT !.faults = @ - 1, !.tabs[e].phase = "retry"]
Retry(e) ==
  /\ Phase(e) = "retry" \/ (Phase(e) = "blocked" /\ s.work = {})
  /\ s' = [s EXCEPT !.tabs[e].phase = "request"]

Next ==
  \/ AgentWrite \/ AgentCommit \/ HookRead \/ HookPublish \/ Read \/ Restart
  \/ \E v \in 1..(1 + Edits + AgentEdits) : Restore(v)
  \/ \E e \in Editors :
       Type(e) \/ SendSave(e) \/ Discard(e) \/ ApplyResult(e) \/ ApplyRemote(e) \/ ShowConflict(e)
       \/ ResolveConflict(e) \/ Reload(e) \/ LostReply(e) \/ Retry(e)
       \/ SaveBegin(e) \/ SaveReplay(e) \/ SaveDraft(e) \/ SaveMerge(e)
       \/ SaveConflict(e) \/ SaveAdvance(e) \/ SaveBlocked(e) \/ SavePublish(e) \/ SaveDone(e)

DiscardNotCommitted == \A i \in 1..Head : s.discarded \cap Tree(i) = {}
NoLostEdit == s.required \subseteq Tree(Head)
NoDoubleApply == \A i \in 2..Head : s.log[i].added \cap Tree(s.log[i].parent) = {}
NoSilentOverwrite == \A i \in 2..Head : s.log[i].parent = i - 1
AgentWorkKept == (Edits + 1)..(Edits + s.writes) \subseteq
  (s.work \cup UNION {s.log[i].added : i \in 1..Head})
RestoreIsNewVersion ==
  s.restore = 0 \/ (s.restore \in s.versions /\ s.restore <= Head /\
                    Tree(s.restore) = Tree(s.target) /\
                    (\A i \in s.restore..Head : Tree(s.target) \subseteq Tree(i)))
PublishedForward == s.pub <= Head /\ (\A v \in s.versions : v <= s.pub)
ReadersSeeWholeVersions == s.reader \in s.versions /\ s.readText = Tree(s.reader)
DraftReachable == \A k \in s.created : k \in s.drafts \/ Applied(k) # {}

Reported(m) ==
  m \in s.discarded \/
  (\E v \in s.versions : m \in Tree(v)) \/
  (\E e \in Editors : Phase(e) \in {"blocked", "conflict"} /\ m \in Tab(e).dirty)
OutcomeReported == \A m \in 1..Edits : (m <= s.typed) ~> Reported(m)
\* No fairness for authors, readers or faults. With finite input, no save
\* can loop indefinitely: a fresh merge needs another change of HEAD.
Progress ==
  \/ HookRead \/ HookPublish
  \/ \E e \in Editors :
       SendSave(e) \/ ApplyResult(e) \/ ShowConflict(e) \/ Retry(e)
       \/ SaveBegin(e) \/ SaveReplay(e) \/ SaveDraft(e) \/ SaveMerge(e)
       \/ SaveConflict(e) \/ SaveAdvance(e) \/ SaveBlocked(e) \/ SavePublish(e) \/ SaveDone(e)
Spec == Init /\ [][Next]_vars /\ WF_vars(Progress)
=============================================================================
