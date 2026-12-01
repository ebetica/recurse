// Record steps of the TLA+ models in specs/tla for tests/dev/model_trace.ts.
// Production reads RECURSE_MODEL_TRACE_DIR once; set, each step appends one
// NDJSON line to <dir>/<model>/<instance>.<pid>.jsonl before modelStep
// returns, so a host killed with SIGKILL keeps every step it took.
import fs from "node:fs";
import { join } from "node:path";

const dir = process.env.RECURSE_MODEL_TRACE_DIR || null;
/** True only while a trace check records model steps. */
export const modelTracing = dir !== null;

interface ModelObservation {
  params?: unknown[] | Record<string, unknown>;
  state?: Record<string, unknown>;
  [fact: string]: unknown;
}

/**
 * Record a step of an instance (none: untraced): its parameters, variables
 * known after it, and facts the trace check translates (e.g. `placed`).
 */
export function modelStep(
  model: string,
  action: string,
  instance: string | undefined,
  observation: ModelObservation = {},
): void {
  if (dir === null || instance === undefined) return;
  const folder = join(dir, model);
  const name = instance.replace(/[^\w.-]/g, "_");
  const file = join(folder, `${name}.${process.pid}.jsonl`);
  const line = `${JSON.stringify({ action, ...observation })}\n`;
  try {
    // oxlint-disable-next-line no-restricted-properties -- known: test-only trace recording; a SIGKILLed host must keep its steps
    fs.mkdirSync(folder, { recursive: true });
    // oxlint-disable-next-line no-restricted-properties -- known: test-only trace recording; a SIGKILLed host must keep its steps
    fs.appendFileSync(file, line);
  } catch (error) {
    console.error("model step not written", error);
  }
}
