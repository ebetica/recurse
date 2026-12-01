# One conversation's run lifecycle

## Source files

- [ConversationRun.tla](ConversationRun.tla), [configuration](ConversationRun.cfg):
  one bounded state machine for a conversation's operator sends, the cache
  capture of its latest provider request (warm replay and idle compaction) and
  its views and unread dot.
- [Runner](../check.sh): `bash specs/tla/check.sh conversation` runs every
  positive case and named control below
  ([cases.txt](../cases.txt) lists them); each case has a 110-second deadline,
  one worker and 3 GiB of address space.

## Why one model

Sends, idle compaction and the unread dot all describe the same conversation
moving through send → admit → run → finish → idle, then warm/compaction and
seen/unread. Three separate models would each need their own abstraction of
"the run", and nothing would check the rules that cross them. One run state
(`s.turn`, `s.queue`) drives all three: compaction admission reads the real
run and queue rather than an abstract "own work" variable, a reply finishes
when the run completes, and an acknowledgement is judged against that reply.

The code is the correspondence: each logged action is a
model step at the code site that takes it, which
[the model-step check](../../../tests/checks/model_steps.ts) requires, and
`bash specs/tla/check.sh conversation-trace` runs
[the trace check](../../../tests/dev/model_trace.ts): the send, cache-warm and
unread tests record one trace per browser page and one per server
conversation (per storage generation), and `everystate conform` checks each.
Environment actions are listed in the spec header. The tree read (`Notice`,
`Poll`, `TreeServe`, `TreeApply`) serves every conversation at once, so it is
modelled but not recorded in a per-conversation trace. To keep the unlogged
steps few enough to check, trace checks leave it out (`NoTreeReads`), server
traces allow one saved browser entry at a time (`OneSaved`), traces without
stream steps open none (`NoStreams`), and `MaxOpens` is the trace's own stream
overlap. A constraint only removes behaviours, so a
trace that conforms under it conforms to the full spec.

## Properties

### Sends

Delivery means **one committed input entry in the model's conversation
context**, not one provider HTTP request; later requests repeat that context.

- **SingleDelivery:** at most one placement per logical message, including a
  response lost after commit, reload/resend and server restart.
- **MessageAccounted:** every accepted, unwithdrawn message is queued or placed;
  Stop, stream interruption and restart cannot silently discard queued input.
- **AdmissionOrder:** placements follow server admission order among these
  operator inputs (not across follow-ups, notes, clients or conversations).
- **RetryKeepsRun:** neither a composer retry nor a replayed explicit API
  interrupt aborts the current or replacement run; admission checks the
  persistent request ledger before stopping.
- **WithdrawnNeverPlaced:** removing or editing a queued input wins only while
  it is queued, in Pi's commit order with placement.
- **AcceptedEventuallyDelivered:** each accepted, unwithdrawn message is placed
  under weak fairness of attempt/admission/response, idle promotion, run
  completion and report judging. Cache steps get no fairness, so delivery
  cannot depend on a compaction or warm replay ever finishing.

### Cache capture

- **BeforeExpiry:** with unchanged eligibility from due time, warming off and
  compaction on, at/above-minimum idle or waiting context compacts before
  expiry; with warming on only whole-tree idle context qualifies.
- **WaitingWarms:** eligible busy context with warming on replays instead of
  compacting and is not discarded early.
- **CancellationFinal:** retired or invalidated captures stay retired.
- **MinimumRequired**, **OwnTurnFinished**, **InputQueueEmpty**,
  **WarmingWaitsForTree:** compaction admission checks size, the run, the
  inbox and, with warming on, shells/descendants. The run and inbox are the
  send machine's, including sends admitted between timer dispatch and
  admission.
- **SwitchesIndependent:** neither operation runs with its own switch off.
- **DeadlineRespected**, **CurrentCapture:** admission rejects late clocks and
  invalidated captures.
- **NoDoubleExpiry:** a successful warm and a compaction never consume the same
  cache window; a successful replay renews it.

### Views and dot

`Settled`: every stream served and torn down, tree notices and reads done, and
the latest reply's report judged.

- **DotMatches:** when settled, the dot is shown exactly when no device had the
  latest reply on screen.
- **ShownCurrent:** when settled, every device's tree shows the current dot.

### Across the three

- **SendsNeverWaitForCache:** an admitted send at idle can always be promoted,
  and a steer at a tools boundary placed, whatever compaction or replay is in
  flight.
- **ReplyUnreadUntilSeen:** once a finished reply's report is judged, it is
  unread unless a device had it on screen; no acknowledgement clears it first.
- **AckCoversOnlySeenReplies:** an acknowledgement, including the one a closing
  stream sends at teardown, never covers a reply no device had on screen.

## Findings

Checking the cross-cutting rules against the code gave these results:

- Warm replay runs **while** the conversation is busy (a run waiting on tools,
  queued input, shells or descendants); that is its purpose, so "never warm
  while a run is active" is false by design and is not asserted.
- An idle compaction is only **admitted** with no run and an empty inbox: the
  Pi commit that creates it rechecks both. Once admitted it may keep running
  after a later send starts a run: Pi admits and places the send without
  waiting, and the summary queues behind the busy run. So "never runs while a
  run is active" holds for admission only; `SendsNeverWaitForCache` holds.
- The report of a run replaces an unreported earlier one. A stopped run reports
  no reply, but the replacing report carries the latest earlier reply's time,
  so that reply is still judged unread unless seen. Dropping it loses the dot
  when a held child report has not been judged before a later run is stopped
  (`conversation-coalesce`).
- The server acknowledges once per stream, at its first read, and again when
  the stream is torn down; later reads do not acknowledge.

## Bounds and assumptions

Positive cases (one worker):

| Case                   | Parts                   | Messages | Devices, streams open at once | Distinct states | Time |
| ---------------------- | ----------------------- | -------- | ----------------------------- | --------------- | ---- |
| `conversation`         | all                     | none     | 1 device, 1                   | 1,301,112       | 38 s |
| `conversation-sends`   | sends, liveness         | 2        | none                          | 10,704          | 0 s  |
| `conversation-cache`   | sends, cache            | 1        | none                          | 1,549,038       | 53 s |
| `conversation-views`   | sends, views            | none     | 2 devices, 3                  | 257,546         | 6 s  |
| `conversation-replies` | sends, views (two runs) | 1        | 1 device, 2                   | 154,556         | 4 s  |

The whole product exceeds the per-case limit, so each case enables the parts it
checks (`Caching`, `Devices = {}` turns the dot off) with bounds that exhaust;
no property needs all three parts at full bounds, and every invariant holds in
every case.

Sends: ordered sends to one unchanged conversation/owner, initially running;
each uses composer or explicit API interrupt semantics. One ambiguous retry per
message, one reload, one restart, one Stop and one withdrawal. A boundary drains
all operator steers; idle promotion takes one. Persistence before clearing the
composer, stable identity, atomic Pi ledger/inbox commits and completed-write
survival are assumptions. Network failure is finite. Browser storage loss,
concurrent tabs, attachments, draft creation and clear/archive generations are
excluded. Failed oldest outbox entries intentionally block later unaccepted
sends; there is no liveness claim for every composer snapshot.

Cache: the capture of the latest request, one recapture, two cache windows,
one settings/size/background change or invalidation, below/at/above-minimum
context, a Boolean for shells or working descendants. Relative time: due 2,
dispatch/admission deadline 3, expiry 4. Ordinary ticks give dispatch and
admission CPU by the deadline; a clock jump owes no progress. Successful replay
is atomic and economical; failed or aborted replays, savings, unsupported TTLs,
the one-hour horizon, provider cache hits and Pi's summary ordering are not
proved. A restart loses in-memory captures; an admitted compaction task
survives it.

Views: a device views while selected, visible and not behind the phone list,
over one events stream per view. A closed stream's teardown reaches the server
before the next reply finishes (streams send `Connection: close`), every
request is served after it is sent, and a run's report is judged before the
next run settles. Manual unread marks, restarts dropping viewer registrations
and transport reconnection are excluded.

## Controls

Each must exit 12 naming its property, not time out or fail parsing. Send and
cache controls remove a guard (`interrupt-retry` and `waiting` restore
historical orderings); view controls restore a past failure.

| `conversation-` case | Expected property          | Change                                                                  |
| -------------------- | -------------------------- | ----------------------------------------------------------------------- |
| `reload-id`          | `SingleDelivery`           | Restore an in-flight saved entry with a new client key.                 |
| `restart-ledger`     | `SingleDelivery`           | Lose server deduplication while keeping context/inbox.                  |
| `stale-steer`        | `MessageAccounted`         | Trust the HTTP busy snapshot after that turn ends.                      |
| `stop-drop`          | `MessageAccounted`         | Clear queued input when aborting the run.                               |
| `restart-drop`       | `MessageAccounted`         | Lose committed queued input during restart.                             |
| `reverse`            | `AdmissionOrder`           | Promote the newest queued input first.                                  |
| `interrupt-retry`    | `RetryKeepsRun`            | Stop the run before looking up a replayed interrupt request.            |
| `withdraw-placed`    | `WithdrawnNeverPlaced`     | Mark the input withdrawn but leave it queued.                           |
| `waiting`            | `BeforeExpiry`             | Gate compaction on the whole tree with warming off.                     |
| `minimum`            | `MinimumRequired`          | Ignore the minimum size.                                                |
| `strict-min`         | `BeforeExpiry`             | Exclude equality at the minimum.                                        |
| `no-warm`            | `WaitingWarms`             | Suppress warming of busy context.                                       |
| `turn`               | `OwnTurnFinished`          | Ignore the running turn.                                                |
| `queue`              | `InputQueueEmpty`          | Ignore queued input.                                                    |
| `tree`               | `WarmingWaitsForTree`      | Ignore background work in reconciliation and admission.                 |
| `coupled`            | `BeforeExpiry`             | Require warming for compaction.                                         |
| `compact-switch`     | `SwitchesIndependent`      | Ignore the compaction switch.                                           |
| `warm-switch`        | `SwitchesIndependent`      | Ignore the warming switch.                                              |
| `deadline`           | `DeadlineRespected`        | Admit past the cutoff.                                                  |
| `recheck`            | `CurrentCapture`           | Skip the post-dispatch eligibility check.                               |
| `renewal`            | `NoDoubleExpiry`           | A successful replay does not renew the window.                          |
| `cancel`             | `CancellationFinal`        | Keep a capture reconciliation must retire.                              |
| `compact-holds`      | `SendsNeverWaitForCache`   | Promote queued input only after an admitted compaction finishes.        |
| `drain`              | `DotMatches`               | Teardown may lag the next reply (no `Connection: close`).               |
| `aborted-ack`        | `DotMatches`               | A request aborted before it is served still acknowledges.               |
| `unfenced`           | `ShownCurrent`             | A notice reuses the tree read already in flight.                        |
| `drain-ack`          | `AckCoversOnlySeenReplies` | As `drain`: the closing stream's acknowledgement covers the late reply. |
| `coalesce`           | `ReplyUnreadUntilSeen`     | Stop drops an earlier reply's unjudged report.                          |

## Real-path evidence and rules for changes

The traced tests run real Pi Durable, SQLite, fake-provider requests, an
injected warming clock, real events streams and browsers; keep
[durable delivery](../../../tests/backend/durable_deliver.test.ts),
[cache warming](../../../tests/backend/durable_cache_warm.test.ts),
[unread state](../../../tests/backend/push_notifications.test.ts) and
[the unread sidebar](../../../tests/mobile_browser/test_unread_sidebar.ts).
The trace check covers the recorded runs, not every run.

Update the model, its code steps and controls when persistence, keys,
serialized admission, the busy/idle boundary, Stop, promotion, timer
ownership, eligibility, renewal, acknowledgement or report rules change. Keep
both switch combinations, equality at the minimum, post-dispatch changes and
late clocks reachable, and add a named control for each removed guard.
