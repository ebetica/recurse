# The agent tree's lifecycle

## Source files

- [AgentTree.tla](AgentTree.tla), [configuration](AgentTree.cfg): one bounded
  state machine for admission to the tree lifecycle lease and the creates,
  moves and subtree deletions that run under it.
- [Runner](../check.sh): `bash specs/tla/check.sh tree` runs every positive
  case and named control below ([cases.txt](../cases.txt) lists them); each
  case has a 110-second deadline, one worker and 3 GiB of address space.

## Why one model

Every change to the parent graph is admitted by the same lease
([TreeLifecycle](../../../src/agents/lifecycle/mutation_guard.ts)): a create
checks its parent and quota and saves the row, a move checks for a cycle and
saves the edge, and a deletion fences its subtree. The rules that matter cross
those operations: a move must not race another move into a cycle, or move an
agent out of a subtree a deletion is about to retire. A model of admission
alone could not state them, and models of each operation would each need their
own abstraction of the lease. One model keeps the lease's callers, the parent
graph and deletion jobs together.

Each caller is one lease token: every guarded call takes a fresh token, so a
deletion that rescans takes another caller. A deletion job scans the subtree
outside the lease, fences it under the lease, then retires its members outside
it. A deletion request marks its root first.

Each action is a model step at the code site that takes it, which
[the model-step check](../../../tests/checks/model_steps.ts) requires, and
`bash specs/tla/check.sh tree-trace` runs
[the trace check](../../../tests/dev/model_trace.ts). It records one trace per
lease object and process from the admission, create, move and deletion tests
and checks each with `everystate conform`. A trace starts from an empty tree
with no unlogged steps: code records where it finds a deadline passed, and
another process's flock is a failed attempt.

## Properties

### Admission

- **MutualExclusion:** at most one caller runs a body, holding both the
  in-process reservation and the data-root flock.
- **BusyOnlyIfHeld:** a refusal names a holder other than the refused caller,
  recorded when admission decided: a deadline refuses only a waiter blocked by
  someone else.
- **CloseBeforeRelease:** descriptors are closed and the flock released before
  the reservation is.
- **TokenOwnership:** a token is live exactly while it owns the reservation,
  and a spent token never comes back.

### Tree

- **NoCycle:** the parent graph never has a cycle.
- **NoOrphan:** a live agent's parent is never deleted, and a live agent under
  a fenced member is fenced too: no create or move attaches an agent to a
  subtree a deletion is retiring.
- **MovedOutSurvives:** every member a deletion will still retire is still in
  the subtree it was asked to delete, so an agent moved out of it survives or
  its move was refused.
- **QuotaRespected:** a create never exceeds the owned-conversation quota.

## Bounds and assumptions

| Case             | Parts                     | Agents                            | Callers, jobs | Distinct states | Time |
| ---------------- | ------------------------- | --------------------------------- | ------------- | --------------- | ---- |
| tree             | tree operations, quota 4  | 1 with child 2, 3; 4, 5 to create | 2, 1          | 256,684         | 31 s |
| `tree-admission` | admission with contention | none                              | 2, none       | 1,356           | 0 s  |

The product of both parts exceeds the per-case limit, so `Contention` turns
deadlines, the outside flock holder, nesting and spent-token reuse on only in
`tree-admission`. Contention only delays or refuses a caller, and a refused
caller changes nothing; a nested body runs no tree operation.

Admission: callers are fresh tokens in one process sharing the reservation and
the kernel flock with one outside process, nested to depth two. Expiry can
cross awaited queue, preparation and polling boundaries; bodies and nested
calls have no deadline. A queued caller may wake without a release (the
report timer). Stable inodes and successful close/unlock are assumed;
filesystem failures, crashes and cancellation are excluded. The test-only
helper that claims the reservation without the lease steps is not modelled.

Tree: a fresh create id is unique; a failed save drops its operation. The
deletion scan reads every existing row; the fence compares the topology epoch
that creates and moves advance under the lease. A deletion that fails or
parks, a taken-over member refusing a deletion, the bounded rescan limit,
revive and import are excluded; they leave members marked as being deleted or
create rows outside these operations. The quota counts every existing agent:
one principal's service conversations.

## Controls

Each must exit 12 naming its property, not time out or fail parsing.
Admission controls restore historical orderings; tree controls remove a guard.

| Case                    | Expected property  | Change                                                                                           |
| ----------------------- | ------------------ | ------------------------------------------------------------------------------------------------ |
| `tree-reservation`      | `BusyOnlyIfHeld`   | Check the deadline before trying the reservation: a released holder's expired waiter is refused. |
| `tree-preparation`      | `BusyOnlyIfHeld`   | Check the deadline before the flock: an uncontended expiry is refused.                           |
| `tree-unguarded-move`   | `NoCycle`          | Check and save a move without the lease: opposite moves both pass the cycle check.               |
| `tree-move-out`         | `MovedOutSurvives` | A move ignores a deletion in progress: a fenced member moved out is still retired.               |
| `tree-move-in`          | `NoOrphan`         | As `tree-move-out`: an agent moved under a fenced member keeps a deleted parent.                 |
| `tree-fence-intent`     | `NoOrphan`         | The fence marks members only after the lease is released: a create under a cold member slips in. |
| `tree-unguarded-create` | `QuotaRespected`   | Check the quota and save without the lease: two creates both pass.                               |

`tree-fence-intent` runs without an agent outside the subtree, so the
counterexample is the create, not a move.

## Rules for changes

Update the model, its code steps and controls when the lease's admission
order, the fence, the deletion marks, the topology epoch or the create and
move checks change, and add a named control for each removed guard. Keep
[the deletion race test](../../../tests/backend/tree_lifecycle.test.ts) and
[the move test](../../../tests/backend/subagent.test.ts); the trace check covers
the recorded runs, not every run.
