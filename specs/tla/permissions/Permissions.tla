----------------------------- MODULE Permissions -----------------------------
EXTENDS Naturals, FiniteSets

\* Permission sets that subagents can only narrow, as one bounded state machine:
\* the parent graph, each agent's stored set, the named definitions and the
\* default. Each admission is a predicate that its action and the invariants
\* share, so the invariants check every admission enabled in every reachable
\* state, not only the ones taken.
\* Code records each action with modelStep("Permissions", ...) at the site
\* that takes it; permissions-trace conforms the recorded traces.
CONSTANTS Bug, Agents, Tools, Environments, MaxEffort, Names, Bounded
VARIABLES status, parent, perm, name, def, dflt, auth
vars == <<status, parent, perm, name, def, dflt, auth>>

\* Agents are positive integers. 0 is the top level as a parent and the
\* user as an actor.
Top == 0
User == 0
Levels == 1..3  \* messages: 1 family < 2 tree < 3 all

\* ---- Sets: [tools, environments, messages, subagents, settings]; subagents 0
\* is "none", k > 0 is { maxEffort: k }. A missing field means no limit (the full
\* value). settings holds "permissions" when the set may edit definitions and
\* the default: unnarrowed sets, and narrowed ones that list it.
Full == [tools |-> Tools, environments |-> Environments, messages |-> 3,
         sub |-> MaxEffort, settings |-> {"permissions"}]
SetSpace == [tools : SUBSET Tools, environments : SUBSET Environments,
             messages : Levels, sub : 0..MaxEffort,
             settings : SUBSET {"permissions"}]
Min(x, y) == IF x < y THEN x ELSE y
\* The narrowing rule: the stricter value of each field.
Meet(x, y) == [tools |-> x.tools \cap y.tools,
               environments |-> x.environments \cap y.environments,
               messages |-> Min(x.messages, y.messages),
               sub |-> Min(x.sub, y.sub),
               settings |-> x.settings \cap y.settings]
Leq(x, y) == Meet(x, y) = x
\* Sets a definition or an inline request may name: permissive, read-only and
\* two narrower sets, one holding the settings tool.
ReadOnly == [tools |-> {}, environments |-> Environments, messages |-> 1, sub |-> 0,
             settings |-> {}]
\* Traces replace it with the sets they name (tests/dev/model_trace.ts).
Catalog == {Full, ReadOnly,
            [tools |-> {"bash"}, environments |-> {"m1"}, messages |-> 2,
             sub |-> 1, settings |-> {}],
            [tools |-> {"settings"}, environments |-> {"m2"}, messages |-> 3,
             sub |-> MaxEffort, settings |-> {}]}
Permissive == "permissive"
Custom == "custom"
Named(n) == IF n = Permissive THEN Full ELSE def[n]

\* The set an admission check reads. Correct code reads the copy stored at
\* creation; the live-definition control re-reads the definition by name.
SetOf(a) == IF Bug = "live-definition" /\ name[a] \in Names
            THEN def[name[a]] ELSE perm[a]

\* ---- Tree ----
Live == {a \in Agents : status[a] = "live"}
Anc(g, a) ==
  LET up[k \in 0..Cardinality(Agents)] ==
        IF k = 0 THEN a ELSE IF up[k - 1] = Top THEN Top ELSE g[up[k - 1]]
  IN {up[k] : k \in 1..Cardinality(Agents)} \ {Top}
Root(g, a) == CHOOSE r \in Anc(g, a) \cup {a} : g[r] = Top
\* Is `to` within the messages level `lv` of `from` in parent graph g?
Within(g, from, to, lv) ==
  CASE lv = 1 -> to \in Anc(g, from) \/ from \in Anc(g, to)
    [] lv = 2 -> Root(g, from) = Root(g, to)
    [] OTHER -> TRUE

Init ==
  /\ status = [a \in Agents |-> "none"]
  /\ parent = [a \in Agents |-> Top]
  /\ perm = [a \in Agents |-> Full]
  /\ name = [a \in Agents |-> Custom]
  \* Definitions start as read-only.
  /\ def = [n \in Names |-> ReadOnly]
  /\ dflt = Permissive
  /\ auth = parent

\* ---- Admission rules, shared by the actions and the invariants ----
Actors == {User} \cup Agents
Requests == Names \cup {Permissive, "default", Custom}
\* A request's resolved name and its set (x for an inline request).
\* Names are display only to correct code, so only the live-definition
\* control, which re-reads them, stores them; this keeps the state space small.
ReqName(n) == IF n = "default" THEN dflt ELSE n
StoredName(n) == IF Bug = "live-definition" THEN ReqName(n) ELSE Custom
ReqSet(n, x) == IF n = Custom THEN x ELSE Named(ReqName(n))
\* Agent c may create a child of itself, a sibling (--sibling) or a top-level
\* agent while its set allows subagents.
CanCreate(c, p) == c \in Live /\ p \in {c, parent[c], Top} /\ SetOf(c).sub > 0
\* The child's set: the meet with the caller's set. The tree-parent control
\* meets with the new parent's set instead.
ChildSet(c, p, n, x) ==
  Meet(ReqSet(n, x),
       IF Bug = "tree-parent" THEN IF p = Top THEN Full ELSE SetOf(p)
       ELSE SetOf(c))
\* The effort a requested effort e is narrowed to.
ChildEffort(c, e) == Min(e, SetOf(c).sub)
\* An agent edits only with a set allowing it (unnarrowed, or one the user
\* gave "permissions"); the editor-narrowed control drops that.
Editor(c) ==
  \/ c = User
  \/ /\ c \in Live /\ "settings" \in SetOf(c).tools
     /\ (Bug = "editor-narrowed" \/ "permissions" \in SetOf(c).settings)
\* The environment-unchecked control admits a call on any environment.
CanCallTool(c, t, m) ==
  /\ c \in Live /\ t \in SetOf(c).tools
  /\ (Bug = "environment-unchecked" \/ m \in SetOf(c).environments)
\* The deliver route checks the tree as it stands.
CanMessage(c, a) ==
  c \in Live /\ a \in Live /\ c # a /\ Within(parent, c, a, SetOf(c).messages)
\* Deleting acts on the agent, so the delete route checks the same reach as a
\* message (an agent may delete itself); the delete-unchecked control doesn't.
CanDelete(c, a) ==
  /\ c \in Live
  /\ Bug = "delete-unchecked" \/ c = a \/ Within(parent, c, a, SetOf(c).messages)
Mover(c) == c = User \/ (c \in Live /\ SetOf(c).messages = 3)
\* The move-family control lets any live agent move agents.
CanMove(c) == Mover(c) \/ (Bug = "move-family" /\ c \in Live)
\* Revive restores the stored set, capped by an agent reviver's set unless the
\* revive-uncapped control drops the cap.
RevivedSet(c, a) ==
  IF c = User \/ Bug = "revive-uncapped" THEN perm[a]
  ELSE Meet(perm[a], SetOf(c))

\* Requested efforts: the bounded check asks for the most; traces log any.
Efforts == IF Bounded THEN {MaxEffort} ELSE 1..MaxEffort
RevivePlaces(c) == IF Bounded THEN {c} ELSE Agents \cup {Top}

\* ---- Actions ----
\* An admission that changes no state (written with a prime so the model-step
\* check counts it as an action).
Unchanged ==
  status' = status /\ UNCHANGED <<parent, perm, name, def, dflt, auth>>

\* `auth` is the parent graph as permitted moves leave it; it equals `parent`
\* unless a move R7b forbids is admitted.
Attach(a, p) ==
  /\ parent' = [parent EXCEPT ![a] = p]
  /\ auth' = [auth EXCEPT ![a] = p]

\* The user gives any named or inline set x; p is the parent.
UserCreate(a, p, n, x) ==
  /\ status[a] = "none" /\ p \in Live \cup {Top}
  /\ status' = [status EXCEPT ![a] = "live"]
  /\ Attach(a, p)
  /\ perm' = [perm EXCEPT ![a] = ReqSet(n, x)]
  /\ name' = [name EXCEPT ![a] = StoredName(n)]
  /\ UNCHANGED <<def, dflt>>

\* Agent c creates a under p, asking for a named set, the default (no flag) or
\* an inline set x (--permissions-json) at requested effort e, which the code
\* narrows by ChildEffort.
AgentCreate(c, a, p, n, x, e) ==
  /\ CanCreate(c, p) /\ status[a] = "none"
  /\ perm' = [perm EXCEPT ![a] = ChildSet(c, p, n, x)]
  /\ name' = [name EXCEPT ![a] = StoredName(n)]
  /\ status' = [status EXCEPT ![a] = "live"]
  /\ Attach(a, p)
  /\ UNCHANGED <<def, dflt>>

\* The user answers a's request with "Always allow", or takes something back
\* from the badge: only a's own copy changes. The answer for a whole tree is
\* one step for each agent. What is allowed once is never stored; not modelled.
UserChange(a, x) ==
  /\ a \in Live /\ perm[a] # x
  /\ perm' = [perm EXCEPT ![a] = x]
  /\ name' = [name EXCEPT ![a] = Custom]
  /\ UNCHANGED <<status, parent, def, dflt, auth>>

\* set_permissions or Settings -> Permissions: redefine a name.
EditDefinition(c, n, x) ==
  /\ Editor(c) /\ def[n] # x
  /\ def' = [def EXCEPT ![n] = x]
  /\ UNCHANGED <<status, parent, perm, name, dflt, auth>>

\* set_default_permissions or Settings -> Permissions.
SetDefault(c, n) ==
  /\ Editor(c) /\ dflt # n
  /\ dflt' = n
  /\ UNCHANGED <<status, parent, perm, name, def, auth>>

\* The registry admits tool t on environment m for agent c; no state changes.
ToolCall(c, t, m) == ~Bounded /\ CanCallTool(c, t, m) /\ Unchanged

\* The deliver route admits a message from agent c to agent a.
Message(c, a) == ~Bounded /\ CanMessage(c, a) /\ Unchanged

\* The delete route admits actor c's request to delete a; Reap retires it.
Delete(c, a) == ~Bounded /\ (c = User \/ CanDelete(c, a)) /\ Unchanged

\* Actor c moves a under p (or to the top level). Sets never change.
Move(c, a, p) ==
  /\ CanMove(c)
  /\ a \in Live /\ p \in Live \cup {Top} /\ p # parent[a]
  /\ p # a /\ a \notin Anc(parent, p)
  /\ parent' = [parent EXCEPT ![a] = p]
  /\ auth' = IF Mover(c) THEN [auth EXCEPT ![a] = p] ELSE auth
  /\ UNCHANGED <<status, perm, name, def, dflt>>

\* Actor c revives reaped agent a under p: the bounded check places it under
\* the actor (the user: top level); traces take the parent the code chose.
Revive(c, a, p) ==
  /\ CanMove(c) /\ status[a] = "reaped"
  /\ p \in Live \cup {Top} /\ p # a
  /\ status' = [status EXCEPT ![a] = "live"]
  /\ Attach(a, p)
  /\ perm' = [perm EXCEPT ![a] = RevivedSet(c, a)]
  /\ UNCHANGED <<name, def, dflt>>

\* Delete a leaf (subtree deletion is the AgentTree model's); its stored set
\* is kept for revive, which picks a new parent, so the old one is dropped.
\* Delete admitted the request.
Reap(a) ==
  /\ a \in Live /\ \A b \in Live : parent[b] # a
  /\ status' = [status EXCEPT ![a] = "reaped"]
  /\ Attach(a, Top)
  /\ UNCHANGED <<perm, name, def, dflt>>

\* Every step whose parameters are among the given numbers (agents, Top, User,
\* efforts), strings (names, tools, environments) and sets. The model check
\* gives all values; a trace gives those each logged step names
\* (tests/dev/model_trace.ts).
Steps(Numbers, Strings, Sets) ==
  \/ \E a \in Agents \cap Numbers, p \in (Agents \cup {Top}) \cap Numbers :
       \/ \E n \in (Names \cup {Permissive}) \cap Strings : UserCreate(a, p, n, Full)
       \/ \E x \in Catalog \cap Sets : UserCreate(a, p, Custom, x)
       \/ \E c \in Agents \cap Numbers :
            \/ \E n \in (Requests \ {Custom}) \cap Strings, e \in Efforts \cap Numbers :
                 AgentCreate(c, a, p, n, Full, e)
            \/ \E x \in Catalog \cap Sets, e \in Efforts \cap Numbers :
                 AgentCreate(c, a, p, Custom, x, e)
  \/ \E c \in Actors \cap Numbers :
       \/ \E n \in Names \cap Strings, x \in Catalog \cap Sets : EditDefinition(c, n, x)
       \/ \E n \in (Names \cup {Permissive}) \cap Strings : SetDefault(c, n)
       \/ \E a \in Agents \cap Numbers, p \in RevivePlaces(c) \cap Numbers : Revive(c, a, p)
       \/ \E a \in Agents \cap Numbers, p \in (Agents \cup {Top}) \cap Numbers : Move(c, a, p)
  \* Admissions that change no state: the invariants already check every one
  \* enabled, so the bounded check leaves them out; traces (Bounded = FALSE)
  \* conform them.
  \/ \E c, a \in Agents \cap Numbers : Message(c, a)
  \/ \E c \in Actors \cap Numbers, a \in Agents \cap Numbers : Delete(c, a)
  \/ \E c \in Agents \cap Numbers, t \in Tools \cap Strings, m \in Environments \cap Strings :
       ToolCall(c, t, m)
  \/ \E a \in Agents \cap Numbers :
       Reap(a) \/ \E x \in Catalog \cap Sets : UserChange(a, x)
Next == Steps(Actors \cup Efforts, Requests \cup Tools \cup Environments, Catalog)
Spec == Init /\ [][Next]_vars

\* ---- Invariants: each checks every admission enabled in the state ----
\* R1: one set per agent, stored when it is created.
TypeOK ==
  /\ status \in [Agents -> {"none", "live", "reaped"}]
  /\ parent \in [Agents -> Agents \cup {Top}]
  /\ auth \in [Agents -> Agents \cup {Top}]
  /\ perm \in [Agents -> SetSpace]
  /\ name \in [Agents -> Names \cup {Permissive, Custom}]
  /\ def \in [Names -> Catalog] /\ dflt \in Names \cup {Permissive}

\* R2: every set an agent may create or revive is <= that agent's own set:
\* every request (named, default or inline) against every reachable set.
NarrowOnly ==
  /\ \A c \in Agents, p \in Agents \cup {Top} : CanCreate(c, p) =>
       /\ \A n \in Requests \ {Custom} : Leq(ChildSet(c, p, n, Full), perm[c])
       /\ \A x \in Catalog : Leq(ChildSet(c, p, Custom, x), perm[c])
  /\ \A c \in Agents, a \in Agents :
       CanMove(c) /\ status[a] = "reaped" => Leq(RevivedSet(c, a), perm[c])

\* R3: the set every admission reads is the stored copy, which only creation,
\* revive's cap and the user write: editing a definition widens no running
\* agent.
OnlyUserWidens == \A a \in Live : Leq(SetOf(a), perm[a])

\* R4: an admitted tool call's tool and environment are in the caller's set.
ToolsAllowed ==
  \A c \in Agents, t \in Tools, m \in Environments :
    CanCallTool(c, t, m) => t \in perm[c].tools /\ m \in perm[c].environments

\* R5: an admitted message's recipient is within the sender's level, in the
\* tree as permitted moves left it.
MessagesAllowed ==
  \A c, a \in Agents : CanMessage(c, a) => Within(auth, c, a, perm[c].messages)

\* R6: an agent creates agents only if its set allows subagents, at an effort
\* within its maxEffort.
SubagentsAllowed ==
  \A c \in Agents, p \in Agents \cup {Top}, e \in 1..MaxEffort :
    CanCreate(c, p) => perm[c].sub > 0 /\ ChildEffort(c, e) <= perm[c].sub

\* R7: only the user and agents whose set allows editing permissions
\* (unnarrowed, or narrowed with "permissions" listed) change definitions or
\* the default.
EditorsAllowed == \A c \in Agents :
  Editor(c) => c \in Live /\ "permissions" \in perm[c].settings

\* R5b: an admitted delete's target is the deleter or within its level, in
\* the tree as permitted moves left it.
DeletesAllowed ==
  \A c, a \in Agents :
    CanDelete(c, a) => c = a \/ Within(auth, c, a, perm[c].messages)

\* R7b: only agents with `messages: all` move or revive agents.
MoversAllowed ==
  \A c \in Agents : CanMove(c) => c \in Live /\ perm[c].messages = 3
=============================================================================
