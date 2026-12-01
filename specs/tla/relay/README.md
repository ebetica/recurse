# Remote relay

## Source files

- [RemoteRelay.tla](RemoteRelay.tla), [configuration](RemoteRelay.cfg): one
  connection between a home and a remote, named by the home's backend key,
  from its first poll until the trace ends.
- [Runner](../check.sh): `specs/tla/check.sh relay` runs the fixed case and
  every `relay-` control below ([cases.txt](../cases.txt) lists them). Each case has a 110-second
  deadline, one worker and 3 GiB of address space.

## Why this model

A connection has two sides that each keep part of its state. The home sends
to the remote and retries with the same message id; it polls the remote for
messages addressed to it, asks the remote's check-in address first while the
remote sleeps, and stops automatic requests once the remote rejects its key.
The remote offers messages for the home live or keeps them on disk, answers
polls with sleep when nothing is pending, and admits each message once. The
failures worth checking cross the two sides: a retry admitted twice, a send
given up while the remote is still starting, a sleep answer while a message
waits, a poll that wakes a sleeping remote, a request after revocation, or an
old success clearing a newer revocation.

Every action is a model step at the code site that takes it, which
[the model-step check](../../../tests/checks/model_steps.ts) requires; there
are no environment actions. `bash specs/tla/check.sh relay-trace` runs
[the trace check](../../../tests/dev/model_trace.ts): it records
[remote sends](../../../tests/backend/remote_send.test.ts) and
[idle remotes](../../../tests/backend/remote_idle.test.ts), where real
homes and remotes run in one test process, and conforms one trace per
backend key with `everystate conform` and no hidden steps.

## Properties

- **SingleDelivery:** the receiver admits each message once, across lost
  responses, retries and claims offered again.
- **NoPrematureLoss:** a send ends on a not-found or not-ready answer only
  after the home rechecked the remote and tried again.
- **PauseOnlyIdle:** the remote answers a poll with sleep only while no
  message for that home is offered live or claimed and unanswered.
- **NoPollingWake:** after the check-in address answers sleep, no ordinary
  poll reaches the remote's web server until a later check-in says otherwise.
  One-off polls after a callback may.
- **NoAutomaticWhileRevoked:** polls and background health probes do not
  start while the key is revoked; requests already started may finish.
- **RevocationOwnership:** an explicit success clears revocation only if no
  401 was recorded after the request started.
- **OutcomeReported** (temporal, fixed case only): every send reaches an
  outcome, and a message offered live is answered, queued or unconfirmed.

## Bounds and assumptions

| Case  | Messages     | Retries | 401s | Explicit requests | Restarts | Distinct states | Time |
| ----- | ------------ | ------- | ---- | ----------------- | -------- | --------------- | ---- |
| fixed | one each way | 1       | 2    | 1                 | 1        | 17,472          | 1 s  |

Traces run with as many messages, retries, 401s, explicit requests and
restarts as they record.

The receiver's request ledger admits a wire id atomically and survives
restarts. The remote may also admit deliveries that another holder of the key
sends directly. Claims expire at any time, so a claimed message may be
claimed again. The remote's other idle conditions (running agents, operator
use) and its sleep and wake are outside the model; a sleep answer is judged
only against this connection's messages. A home restart loads the revocation
flag it last set and starts with no send in progress. Signing in again or
reconnecting creates a new key and so a new trace. Routes, labels, quotas
other than the queue's drops, and keyless connections are excluded.

## Controls

Each must exit 12 naming its property; they remove current guards and are not
claims of production races.

| Case            | Expected property         | Change                                               |
| --------------- | ------------------------- | ---------------------------------------------------- |
| `relay-id`      | `SingleDelivery`          | A retry sends a new wire id.                         |
| `relay-startup` | `NoPrematureLoss`         | A send ends on its first not-found answer (#3148).   |
| `relay-idle`    | `PauseOnlyIdle`           | The remote answers sleep while a message is pending. |
| `relay-wake`    | `NoPollingWake`           | An ordinary poll skips the check-in answer (#3145).  |
| `relay-revoked` | `NoAutomaticWhileRevoked` | Polls and probes ignore revocation (#3000).          |
| `relay-stale`   | `RevocationOwnership`     | Any explicit success clears revocation (#3286).      |

## Rules for changes

Update the model, its code steps and controls when sends and retries, the
inbox's offers, claims and queue, polling and check-ins, or revocation
change. Keep the traced tests; the trace check covers the recorded runs, not
every run.
