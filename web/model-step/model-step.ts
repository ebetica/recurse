// Record browser steps of the TLA+ models in specs/tla for trace conformance.
// Production pays one check at load: the binding exists only when the browser
// test harness exposes it to record a trace (tests/mobile_browser/harness/model_steps.ts).
// See src/utils/model_step.ts for the server side and the trace format.
type Record = (
  model: string,
  instance: string,
  line: { action: string; params?: unknown[] },
) => void;
const record = (globalThis as { __recurseModelStep?: Record })
  .__recurseModelStep;

export function modelStep(
  model: string,
  action: string,
  instance: string,
  observation: { params?: unknown[] } = {},
): void {
  if (record) record(model, instance, { action, ...observation });
}
