// Steps of specs/tla/permissions/Permissions.tla. One server process is one
// trace; ids, names and sets are logged as they are, and
// tests/dev/model_trace.ts translates them to the model's values.
import { modelStep, modelTracing } from "../utils";
import {
  expandTools,
  settingsActions,
  SETTINGS_GROUPS,
  type PermissionRecord,
  type PermissionSet,
} from "./sets";

/** The trace instance, or undefined (no step written) outside a trace check. */
export const PERMISSIONS_TRACE = modelTracing ? "permissions" : undefined;

export interface CreateStep {
  /** The calling agent; null for the operator. */
  caller: string | null;
  /** A set name, "default" (no flag) or "custom" (an inline set). */
  request: string;
  custom?: PermissionSet;
  /** The requested effort, else the one the child would inherit. */
  effort: number | null;
}

/** A set as logged: tool groups expanded, a missing field as null. */
export function loggedSet(set: PermissionSet): Record<string, unknown> {
  return {
    tools: set.tools === undefined ? null : [...expandTools(set.tools)],
    environments: set.environments ?? null,
    messages: set.messages ?? null,
    subagents: set.subagents ?? null,
    // The model tracks only the settings that edit definitions and the default.
    settings: SETTINGS_GROUPS.permissions.some((action) =>
      settingsActions(set).has(action),
    )
      ? ["permissions"]
      : [],
  };
}

/** Record a new agent's create with the set it stored. */
export function traceCreate(
  cid: string,
  parent: string | null,
  stored: PermissionRecord | undefined,
  step: CreateStep | undefined,
): void {
  if (PERMISSIONS_TRACE === undefined) return;
  const state = { perm: { [cid]: loggedSet(stored?.set ?? {}), "...": 0 } };
  const custom = step?.custom === undefined ? null : loggedSet(step.custom);
  if (!step?.caller)
    modelStep("Permissions", "OperatorCreate", PERMISSIONS_TRACE, {
      params: [
        cid,
        parent,
        step?.request ?? stored?.name ?? "permissive",
        custom,
      ],
      state,
    });
  else
    modelStep("Permissions", "AgentCreate", PERMISSIONS_TRACE, {
      params: [step.caller, cid, parent, step.request, custom, step.effort],
      state,
    });
}
