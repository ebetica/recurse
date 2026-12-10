# Permission sets

## Source files

- [Permissions.tla](Permissions.tla), [configuration](Permissions.cfg): one
  bounded state machine for permission sets that subagents can only narrow:
  the parent graph, each agent's stored set, the named definitions and the
  default.
- [Runner](../check.sh): `bash specs/tla/check.sh permissions` runs the
  positive case and every named control below ([cases.txt](../cases.txt) lists
  them); each case has a 110-second deadline, one worker and 3 GiB of address
  space.

## Requirements

1. **R1, one set per agent.** Every agent has exactly one effective set, fixed
   when it is created.
2. **R2, narrow-only.** A set created by an agent is ≤ the creator's set at
   that moment, field by field.
3. **R3, only the operator widens.** No step that isn't an operator action
   makes any agent's set larger.
4. **R4, tools and environments.** A tool call is admitted only if its tool (or MCP
   server) and its environment are in the caller's set. Local hooks (the data
   directory's `hooks/agents/`) run as code, so an agent without the shell
   tools can't write or edit anything under `hooks/`; that is code, proved by
   the route test, not modelled. Placement outside an agent's set is refused at creation; that is code,
   proved by [the placement test](../../../tests/backend/environment_placement.test.ts).
5. **R5, messages.** A message is admitted only if the recipient is within the
   sender's messages level in the tree as it stands at admission. Stopping,
   clearing and compacting another agent act on it, so the code admits them by
   the same reach; the model doesn't record them, because they change no set.
   **R5b, deleting.** A delete request is admitted only if the target is the
   caller or within its messages level; the model records it (`Delete`).
6. **R6, subagents.** An agent creates agents only if its set allows it, within
   `maxEffort` and remote.
7. **R7, editing.** Only the operator and agents whose set allows editing
   permission sets (an unnarrowed set, or a narrowed one the operator gave
   that group) change definitions or the default, so only the operator
   decides who may widen them. The code applies the same rule to setting
   levels and environments, which the model leaves out.
8. **R7b, moving.** Only agents with `messages: all` move or revive agents.
9. **R8, attribution.** Agent requests are attributed by the per-agent token.
   This is code, not protocol: route tests prove it, not the model.

## Why admissions are predicates

Every admission rule (`CanCreate`, `ChildSet`, `CanCallTool`, `CanMessage`,
`CanMove`, `CanDelete`, `Editor`, `RevivedSet`) is one operator that both its action and the
invariants use. Each invariant quantifies over every caller and argument, so
it checks every admission enabled in every reachable state, not only the steps
taken: `NarrowOnly` meets every bounded request with every reachable set. So
tool calls and messages, which change no state, are left out of the bounded
`Next` (`Bounded = TRUE`); traces run with `Bounded = FALSE` and conform them.

Without a bug, most invariants restate their own admission rule, so the
positive run alone proves little; the controls and `MessagesAllowed` carry the
weight, and trace conformance ties the rules to the code. `AgentCreate` takes
the requested effort; the bounded check asks for the most, and
`SubagentsAllowed` checks every effort.

A set is `[tools, environments, messages, sub, settings]`: messages 1 family <
2 tree < 3 all; sub 0 is none and k is `{ maxEffort: k }`; settings holds
one value when the set may edit definitions and the default, and is empty
otherwise (other settings groups are leaves, like tool groups). `Meet` takes the
stricter value of each field, and `Leq(x, y)` is `Meet(x, y) = x`.

## Actions

The names and parameters the code records with modelStep("Permissions", ...).
The trace case conforms the traces of
[the route test](../../../tests/backend/permission_sets.test.ts). Actor `0` is
the operator; parent `0` is the top level. Traces replace `Catalog` with the
sets they name, because conformance enumerates it at every step. The
operator's "Change permissions" route (`OperatorWiden`) comes with its code,
together with its step.

| Action                          | Code site                       | Parameters                                                                                                |
| ------------------------------- | ------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `OperatorCreate(a, p, n, x)`    | create route, operator caller   | new agent, parent, set name (custom uses inline set x)                                                    |
| `AgentCreate(c, a, p, n, x, e)` | create route's meet             | caller, new agent, parent (caller, its parent or top), name, `default` or custom with x, requested effort |
| `EditDefinition(c, n, x)`       | definitions read after a change | actor, name, set                                                                                          |
| `SetDefault(c, n)`              | definitions read after a change | actor, name or permissive                                                                                 |
| ToolCall(c, t, m)               | tool registry admission         | caller, tool, environment                                                                                 |
| Message(c, a)                   | deliver route's check           | sender, recipient                                                                                         |
| Delete(c, a)                    | delete route's check            | actor, agent                                                                                              |
| `Move(c, a, p)`                 | move route                      | actor, agent, new parent                                                                                  |
| `Revive(c, a, p)`               | revive                          | actor, revived agent, parent (bounded: the actor)                                                         |
| `Reap(a)`                       | reap                            | agent                                                                                                     |

## Properties

- **TypeOK (R1):** every agent has one stored set of the bounded shape.
- **NarrowOnly (R2):** every set an agent may create (named, default or inline,
  as a child, sibling or top-level agent) or revive is ≤ its own stored set.
- **OnlyOperatorWidens (R3):** the set every admission reads is ≤ the stored
  copy, which only creation, revive's cap and the operator's widen write, so
  editing a definition widens no running agent. R3 is a state invariant over
  the stored copy rather than an action property, because
  [check.sh](../check.sh) names violated invariants.
- **ToolsAllowed (R4)**, **SubagentsAllowed (R6)**, **EditorsAllowed (R7)**,
  **MoversAllowed (R7b):** each admitted call fits the caller's stored set.
- **DeletesAllowed (R5b):** an admitted delete's target is the deleter or
  within its level in auth.
- **MessagesAllowed (R5):** an admitted message's recipient is within the
  sender's level in auth, the parent graph as permitted moves left it. It
  equals the real graph unless a move R7b forbids is admitted, so R5 also
  covers R7b's purpose.

## Bounds and assumptions

| Case        | Agents | Tools          | Environments | Efforts | Definitions | Distinct states | Time |
| ----------- | ------ | -------------- | ------------ | ------- | ----------- | --------------- | ---- |
| permissions | 3      | bash, settings | 2            | 1-2     | 1 name      | 111,048         | 66 s |

Definitions and inline requests each name one of four sets: permissive,
read-only, a bash worker on `m1` (tree, maxEffort 1) and a settings
holder on `m2` (all). Two definition names exceeded the per-case limit, so
the model has one name (`n1`, initially read-only) plus `permissive`, which
can't be redefined; the controls need only one.

Stored names are display only to correct code, so only the live-definition
control stores them. Delete admits the request; Reap deletes a leaf and keeps its stored set for revive
(subtree deletion is [the tree model's](../tree/README.md)). remote,
remote agents (id@label), MCP servers and tool groups are left out: remote
narrows like a boolean field, a remote recipient is all, and a server or
group is one more tool. The per-agent token (R8) is assumed: the actor is the
real caller.

## Controls

Each must exit 12 naming its property, not time out or fail parsing. Each
restores one plausible bug.

| Case                                | Expected property    | Change                                                                                      |
| ----------------------------------- | -------------------- | ------------------------------------------------------------------------------------------- |
| `permissions-tree-parent`           | `NarrowOnly`         | The meet uses the new tree parent instead of the caller, so --sibling escapes.              |
| `permissions-live-definition`       | `OnlyOperatorWidens` | Admission reads the set by name, so a loosened definition widens a running agent.           |
| `permissions-revive-uncapped`       | `NarrowOnly`         | Revive ignores the reviver's set.                                                           |
| `permissions-move-family`           | `MoversAllowed`      | Any agent may move agents, including a family agent moving itself.                          |
| `permissions-move-message`          | `MessagesAllowed`    | As `permissions-move-family`: a family agent moves itself under a target, then messages it. |
| `permissions-environment-unchecked` | `ToolsAllowed`       | A tool call is admitted on any environment, ignoring the set's environments.                |
| `permissions-editor-narrowed`       | `EditorsAllowed`     | A narrowed agent holding settings edits without permission to edit sets.                    |
| `permissions-delete-unchecked`      | `DeletesAllowed`     | The delete route admits any target, ignoring the caller's messages level.                   |

## Rules for changes

Adding a field to sets means adding it to the model's set record, `Meet` and
the catalog. Update the model, its code steps and controls when the meet, copy
at creation, the move and revive rule or an admission check changes, and add a
named control for each removed guard.
