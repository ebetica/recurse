# Browser steps of the TLA+ models

Browser code records the steps of a model in [specs/tla](../../specs/tla/README.md)
that happen in the page, such as saving and attempting an operator send. The
browser test harness records them to a trace only when the trace check runs;
otherwise each call is one check of an absent binding.

## Source files

- [index.ts](index.ts): explicit public values and types.
- [model-step.ts](model-step.ts): records one model step when the test harness
  exposes its binding.

## Rules for changes

Name the model and action exactly as the spec does; `tests/checks/model_steps.ts`
rejects unknown names and requires a step for every action the spec does not
list as an environment action.
