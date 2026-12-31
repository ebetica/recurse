// Variables `before_agent_start` and `tool_result` hooks set for later bash:
// checked here, kept in the `recurse.hook-environment` doc (`vars` local,
// `machines` per remote environment, so each reaches only bash where its hook ran)
// with the file that set each one, used only while that file still runs.

import type { VariableChange as HookEnvironmentChange } from "../../../plugin";

export type HookVariable = { value: string; hook: string; label: string };
type Vars = Record<string, HookVariable>;

/** The doc's definition; host/runtime.ts makes it with defineDoc. */
export const hookEnvironmentDoc = {
  kind: "recurse.hook-environment",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "current",
  initial: (): { vars: Vars; machines?: Record<string, Vars> } => ({
    vars: {},
  }),
  checkpointWhen: () => false,
} as const;

const shellQuote = (value: string) =>
  "'" + value.replaceAll("'", "'\"'\"'") + "'";

const render = (vars: [string, string][]) =>
  vars.map(([name, value]) => `export ${name}=${shellQuote(value)}\n`).join("");

/** Variables from live files with changes applied in order. */
export function changedHookEnvironment(
  vars: Vars,
  changes: HookEnvironmentChange[],
  live: ReadonlySet<string>,
): Vars {
  const next = new Map(
    Object.entries(vars).filter(([, entry]) => live.has(entry.hook)),
  );
  for (const change of changes) {
    for (const [name, value] of Object.entries(change.env))
      if (value === null) next.delete(name);
      else next.set(name, { value, hook: change.hook, label: change.label });
  }
  return Object.fromEntries(next);
}

/** What bash gets from hooks: `export` lines for the variables of files in
 * `live` that the agent's own overrides don't set, their names, and the
 * lines safety review shows. Undefined when there are none. */
export function hookEnvironmentText(
  vars: Vars | undefined,
  live: ReadonlySet<string>,
  overrides: readonly string[],
): { text: string; names: string[]; shown: string[] } | undefined {
  const used = Object.entries(vars ?? {}).filter(
    ([name, entry]) => live.has(entry.hook) && !overrides.includes(name),
  );
  if (!used.length) return undefined;
  return {
    text: render(used.map(([name, entry]) => [name, entry.value])),
    names: used.map(([name]) => name),
    shown: used.map(
      ([name, entry]) => `${name}=${entry.value} (from ${entry.label})`,
    ),
  };
}
