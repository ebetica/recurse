-------------------------- MODULE StoreLifecycle --------------------------
EXTENDS Naturals, Integers, FiniteSets, TLC

CONSTANTS Stores, ColdViewBug, SearchFenceBug, Exclusive,
          Writes, Rotations, ReaderIds

(***************************************************************************
 A protocol model, not a SQLite implementation. File identity is
 (store, generation); rename preserves that identity and all committed data.
 Writes bounds commits in total and Rotations the renames per path; the
 bounded check uses two and one, trace checks the counts a trace records.
 A lease precedes asynchronous native open; admitted opens can finish during
 rotation. Readers span admission, open, per-operation read/sync, and release.
 Fixed page readers share the owner; fixed search readers may share it or
 open an independent read-only connection, both behind the file fence. Buggy
 readers retain independent native connections. The launcher lock excludes
 another server; two worker slots exercise local owner admission. Search
 identity publication is atomic, as is file rename.
 Code records the other actions with modelStep("StoreLifecycle", ...), one
 trace per store path; tests/dev/model_trace.ts conforms them.
***************************************************************************)
\* Environment actions: Restart
\* (a process restart)
Files == [store : Stores, gen : 0..Rotations]
Versions == [file : Files, version : 1..Writes]
Owners == [store : Stores, gen : 0..Rotations, worker : 1..2]
NoFile == [store |-> "none", gen |-> -1]
NoReader == [store |-> "none", gen |-> -1, kind |-> "none",
             open |-> FALSE, shared |-> FALSE]
Readers == [store : Stores, gen : 0..Rotations, kind : {"page", "search"},
            open : BOOLEAN, shared : BOOLEAN]

VARIABLE state
vars == <<state>>

File(s) == [store |-> s, gen |-> state.live[s]]
HasOwner(s) == \E c \in state.owners : c.store = s
Unfenced(kind) == IF kind = "page" THEN ColdViewBug ELSE SearchFenceBug
On(s) == {r \in ReaderIds : state.readers[r].store = s}
ReaderOn(s) == On(s) # {}
OpenOn(s) == {r \in On(s) : state.readers[r].open}
Fingerprint(s) == (Writes + 1) * state.live[s] + state.disk[File(s)]
Synced == {s \in Stores : state.projection[s] = Fingerprint(s)}

Init ==
  state = [live |-> [s \in Stores |-> 0], owners |-> {},
           pending |-> NoFile, readers |-> [r \in ReaderIds |-> NoReader],
           rotating |-> "none", archived |-> {},
           disk |-> [f \in Files |-> 0], committed |-> {},
           projection |-> [s \in Stores |-> 0],
           movedRead |-> FALSE, unsafeRotation |-> FALSE,
           nativeCrash |-> FALSE]

\* A stale page connection on the path reopens the owner on its generation.
OpenOwner(s, w) ==
  /\ state.rotating # s
  /\ ~HasOwner(s)
  /\ LET stale == {r \in OpenOn(s) : state.readers[r].kind = "page"}
         gen == IF ColdViewBug /\ stale # {}
                THEN state.readers[CHOOSE r \in stale : TRUE].gen
                ELSE state.live[s]
     IN state' = [state EXCEPT
          !.owners = @ \cup {[store |-> s, gen |-> gen, worker |-> w]}]

CloseOwner(c) ==
  /\ c \in state.owners
  /\ state.pending.store # c.store
  /\ \A r \in OpenOn(c.store) : ~state.readers[r].shared
  /\ state' = [state EXCEPT !.owners = @ \ {c}]

\* The code records a committed transaction as BeginWrite then Commit; the
\* owner's queue keeps everything else on its connection out meanwhile.
BeginWrite(s) ==
  /\ state.rotating # s
  /\ state.pending = NoFile
  /\ \E c \in state.owners : c.store = s /\ c.gen = state.live[s]
  /\ Cardinality(state.committed) < Writes
  /\ state' = [state EXCEPT !.pending = File(s)]

Commit(s) ==
  /\ state.pending = File(s)
  /\ LET version == state.disk[state.pending] + 1
     IN state' = [state EXCEPT !.disk[state.pending] = version,
          !.committed = @ \cup {[file |-> state.pending, version |-> version]},
          !.pending = NoFile]

AdmitRead(r, s, kind) ==
  /\ state.readers[r] = NoReader
  /\ state.rotating # s \/ (kind = "search" /\ SearchFenceBug)
  /\ state' = [state EXCEPT !.readers[r] = [store |-> s, gen |-> state.live[s],
                 kind |-> kind, open |-> FALSE, shared |-> FALSE]]

OpenRead(r, w) ==
  /\ state.readers[r] # NoReader /\ ~state.readers[r].open
  /\ state.pending.store # state.readers[r].store
  /\ LET s == state.readers[r].store
         kind == state.readers[r].kind
         choices == IF Unfenced(kind) THEN {FALSE}
                    ELSE IF kind = "search" THEN BOOLEAN ELSE {TRUE}
     IN \E shared \in choices :
       LET gen == IF shared /\ HasOwner(s)
                  THEN (CHOOSE c \in state.owners : c.store = s).gen
                  ELSE state.live[s]
       IN state' = [state EXCEPT
            !.readers[r] = [@ EXCEPT !.open = TRUE, !.gen = gen,
                                     !.shared = shared],
            !.owners = IF shared /\ ~HasOwner(s)
                       THEN @ \cup {[store |-> s, gen |-> gen, worker |-> w]}
                       ELSE @]

Read(r) ==
  /\ state.readers[r].open
  /\ state.pending.store # state.readers[r].store
  /\ LET reader == state.readers[r]
         moved == reader.gen # state.live[reader.store]
     IN state' = [state EXCEPT !.movedRead = @ \/ moved,
          !.nativeCrash = @ \/ (moved /\ ~reader.shared /\ Exclusive)]

ReadOwner(c) ==
  /\ c \in state.owners
  /\ state.pending.store # c.store
  /\ state' = [state EXCEPT !.movedRead = @ \/ (c.gen # state.live[c.store])]

ReleaseRead(r) ==
  /\ state.readers[r] # NoReader
  /\ ~state.readers[r].open \/ state.pending.store # state.readers[r].store
  /\ state' = [state EXCEPT !.readers[r] = NoReader]

\* Rotation's final Sync runs behind the fence once all leases drained.
Sync(s) ==
  /\ state.pending.store # s
  /\ \/ \E r \in OpenOn(s) : /\ state.readers[r].kind = "search"
                             /\ state.readers[r].gen = state.live[s]
     \/ state.rotating = s /\ ~ReaderOn(s)
  /\ state' = [state EXCEPT !.projection[s] = Fingerprint(s)]

\* The fence: page admission waits for it, search admission queues behind it.
BeginRotation(s) ==
  /\ state.rotating = "none"
  /\ state.live[s] < Rotations
  /\ state' = [state EXCEPT !.rotating = s]

Moved(s) ==
  /\ state.rotating = s
  /\ state.live[s] < Rotations
  /\ ~HasOwner(s)
  /\ state.pending.store # s
  /\ \A r \in On(s) : Unfenced(state.readers[r].kind)

\* Retained clear/archive/revival moves the store, synchronized, aside.
Rename(s) ==
  /\ Moved(s)
  /\ s \in Synced
  /\ state' = [state EXCEPT !.archived = @ \cup {File(s)},
                !.live[s] = @ + 1, !.projection[s] = -1,
                !.unsafeRotation = @ \/ OpenOn(s) # {}]

\* Unretained deletion and archive expiry discard the store and its commits.
Retire(s) ==
  /\ Moved(s)
  /\ state' = [state EXCEPT
                !.committed = {v \in @ : v.file # File(s)},
                !.live[s] = @ + 1, !.projection[s] = -1,
                !.unsafeRotation = @ \/ OpenOn(s) # {}]

\* The fence drops after the move, or after a failed or empty one.
EndRotation(s) ==
  /\ state.rotating = s
  /\ state' = [state EXCEPT !.rotating = "none"]

(***************************************************************************
 A process restart closes every native connection, abandons uncommitted work,
 drops fences, and retains committed files and search metadata. A
 multi-file rename interrupted by process death and power loss are not modeled.
***************************************************************************)
Restart ==
  state' = [state EXCEPT !.owners = {}, !.pending = NoFile,
            !.readers = [r \in ReaderIds |-> NoReader], !.rotating = "none"]

Next ==
  \/ \E s \in Stores, w \in 1..2 : OpenOwner(s, w)
  \/ \E r \in ReaderIds, w \in 1..2 : OpenRead(r, w)
  \/ \E c \in Owners : CloseOwner(c) \/ ReadOwner(c)
  \/ \E s \in Stores : BeginWrite(s) \/ Commit(s) \/ Sync(s)
                        \/ BeginRotation(s) \/ Rename(s) \/ Retire(s)
                        \/ EndRotation(s)
  \/ \E r \in ReaderIds, s \in Stores, kind \in {"page", "search"} :
       AdmitRead(r, s, kind)
  \/ \E r \in ReaderIds : Read(r) \/ ReleaseRead(r)
  \/ Restart

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ state.live \in [Stores -> 0..Rotations]
  /\ state.owners \subseteq Owners
  /\ state.pending \in Files \cup {NoFile}
  /\ state.readers \in [ReaderIds -> Readers \cup {NoReader}]
  /\ state.rotating \in Stores \cup {"none"}
  /\ state.archived \subseteq Files
  /\ state.disk \in [Files -> 0..Writes]
  /\ state.committed \subseteq Versions
  /\ state.projection \in [Stores -> -1..((Rotations + 1) * (Writes + 1))]
  /\ {state.movedRead, state.unsafeRotation, state.nativeCrash}
       \subseteq BOOLEAN

NoReadMoved == ~state.movedRead
NoLostCommit == \A v \in state.committed :
  /\ v.version <= state.disk[v.file]
  /\ v.file \in state.archived \/ v.file.gen = state.live[v.file.store]
SingleOwnerPerPath ==
  \A s \in Stores : Cardinality({c \in state.owners : c.store = s}) <= 1
OwnerConnectionCurrent == \A c \in state.owners : c.gen = state.live[c.store]
RotationClosed == ~state.unsafeRotation
NoNativeRenameCrash == ~state.nativeCrash
=============================================================================
