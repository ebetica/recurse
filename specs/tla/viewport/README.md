# Thread viewport holds

## Source files

- [ViewportHolds.tla](ViewportHolds.tla), [configuration](ViewportHolds.cfg):
  one page's thread scroller, its holds (disclosure anchor, viewport hold, send
  pin, bottom-follow), the jumps that override them and the reader's scrolls.
- [Runner](../check.sh): `specs/tla/check.sh viewport` runs the fixed case and
  every `viewport-` control below
  ([cases.txt](../cases.txt) lists them). Each case has a 110-second deadline, one
  worker and 3 GiB of address space.

## Why this model

The app writes the thread's offset from several places at once: paints keep
the reader's row or follow the bottom, a pressed disclosure keeps its control
fixed, a send follows the reply until the sent message reaches the top, and
jumps scroll smoothly to the latest reply or a row. The browser adds clamps,
delayed layout, smooth-scroll steps and scrollend, and the reader may scroll
by input, scrollbar, find-in-page or script at any time. The failures worth
checking cross those writers: a hold that moves the view after the reader
scrolled, two holds fighting, a jump cut short or landed off its row, or a
claimed position (a row, the bottom, the sent message) not kept once the view
settles. Positions are abstract units, small enough to exhaust.

Every action except Frame is a model step where the page takes or detects it,
which [the model-step check](../../../tests/checks/model_steps.ts) requires.
Frame is the browser's: the [browser test harness](../../../tests/mobile_browser/harness/model_steps.ts)
records it from its own animation-frame callback, the first in each frame,
after that frame's scroll events. `bash specs/tla/check.sh viewport-trace` runs
[the trace check](../../../tests/dev/model_trace.ts): it builds the web app,
records the browser groups it names, and conforms one trace per page with
`everystate conform` and no hidden steps. Scrolls the page did not make are
recorded as ForeignScroll when the scroll ledger first sees them.

## Properties

- **HoldKept:** once the view settles, a pressed control or held row keeps its
  offset, a bottom claim stays at the bottom, and a sent or frozen send stays
  where it was put, until the reader moves.
- **ReaderWins:** after reader input or a scroll the app did not make, no
  older hold or deferred write moves the view.
- **OneHold:** at most one of the disclosure anchor, viewport hold, send pin
  and bottom-follow is active.
- **NaturalFollow:** a paint that decides to follow the bottom keeps it once
  the view settles, as an explicit jump does.
- **PendingBottom:** a queued bottom write never coexists with a viewport hold.
- **JumpEnds:** while the ledger awaits a jump's target, the browser is still
  animating toward it.
- **JumpLands:** no hold or bottom write cuts a row jump short, and a row jump
  that reaches its target leaves its row where it aimed.

## Bounds and assumptions

| Case  | Content above / below | Offsets | Distinct states | Time |
| ----- | --------------------- | ------- | --------------- | ---- |
| fixed | 0..2 / -1..2          | 0..4    | 21,573          | 11 s |

Traces use the same bounds: they record actions, not offsets.

A frame applies at most one layout change (content above or below grows or
shrinks, or the thread is hidden or shown). Scrolls without input events
neither land exactly on the recorded offset nor run toward a running smooth
jump's target, and they end that animation. A latest-reply jump starts with
no scrollend pending; a row jump starts in the next frame, after any pending
scrollend. Content above a running row jump's row changes only by delayed
layout. Reader input that does not move the view only releases holds. A
send that opens its conversation pins it before the thread is shown.
Pressing a control without an anchor (the latest-turn eye) is recorded as a
paint; its release before the paint is not modelled. The harness stops
recording frames after ten in a row with no page step, scroll event or
animation-frame request; such frames change nothing in the model unless a
delayed layout lands in them.

## Controls

Each must exit 12 naming its property; most restore an earlier behaviour, whose pull request the spec header names.

| Case                         | Expected property | Change                                                        |
| ---------------------------- | ----------------- | ------------------------------------------------------------- |
| `viewport-pin-blind`         | `ReaderWins`      | Unexplained scrolls keep the send pin.                        |
| `viewport-paint-blind`       | `ReaderWins`      | Paint reapplies the viewport hold without judging the scroll. |
| `viewport-follow-offset`     | `ReaderWins`      | Following ends only above its last bottom write.              |
| `viewport-pane-keys`         | `ReaderWins`      | Pane keys move the thread like an app write.                  |
| `viewport-scripted-scroll`   | `ReaderWins`      | Scripted scrolls keep the disclosure anchor.                  |
| `viewport-queued-smooth`     | `HoldKept`        | A queued send leaves a jump running.                          |
| `viewport-paint-clamp`       | `HoldKept`        | Paint's clamp is not recorded.                                |
| `viewport-layout-clamp`      | `HoldKept`        | The ResizeObserver records nothing.                           |
| `viewport-jump-follow`       | `HoldKept`        | The latest-reply jump drops the hold without following.       |
| `viewport-hidden-layout`     | `HoldKept`        | A hidden thread's reset is judged as the reader's.            |
| `viewport-unsettled`         | `HoldKept`        | Measured mid-scroll.                                          |
| `viewport-delayed-layout`    | `HoldKept`        | Nothing outlives the press's residual frame.                  |
| `viewport-queued-anchor`     | `OneHold`         | A queued send keeps the disclosure anchor.                    |
| `viewport-disclosure-follow` | `OneHold`         | Press keeps its paint's follow latch.                         |
| `viewport-natural-follow`    | `PendingBottom`   | Paint queues the bottom without latching follow.              |
| `viewport-natural-bottom`    | `NaturalFollow`   | The same, checked against the settled bottom.                 |
| `viewport-paint-jump`        | `JumpLands`       | Paint holds or follows mid-jump.                              |
| `viewport-jump-gap`          | `JumpLands`       | Paint between a row jump's release and start.                 |
| `viewport-jump-shift`        | `JumpLands`       | The row jump's target is fixed at its start.                  |
| `viewport-hide-jump`         | `JumpEnds`        | Hiding the thread leaves the jump's target.                   |
| `viewport-noop-jump`         | `JumpEnds`        | A jump that moves nothing keeps its target.                   |

## Rules for changes

Update the model, its page steps and controls when holds, the scroll ledger,
jumps, sends or saved viewports change. Keep the traced browser groups; the
trace check covers the recorded runs, not every run.
