// Variables `before_agent_start` and `tool_result` hooks set for later bash:
// checked here, kept in the `recurse.hook-environment` doc (`vars` local,
// `machines` per remote environment, so each reaches only bash where its hook ran)
// with the file that set each one, used only while that file still runs.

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

const MAX_VARIABLES = 32;
const MAX_VALUE = 4096;
const MAX_TEXT = 16 * 1024;
const NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
/** Recurse's own names, as managed_tools.ts protects them, and Bun's/Node's. */
const REFUSED = /^(?:RECURSE_|PI_)|^CHAT_DATA_DIR$|^(?:BUN|NODE)_/i;
const shellQuote = (value: string) =>
  "'" + value.replaceAll("'", "'\"'\"'") + "'";

export type HookEnvironmentChange = {
  hook: string;
  label: string;
  /** A string sets a name, null removes it. */
  env: Record<string, string | null>;
};

/** `env` as a hook returned it; throws why it is invalid. */
export function checkHookEnvironment(
  env: unknown,
): Record<string, string | null> {
  if (typeof env !== "object" || env === null || Array.isArray(env))
    throw new Error("returned env that is not an object");
  const entries = Object.entries(env);
  if (entries.length > MAX_VARIABLES)
    throw new Error(`returned more than ${MAX_VARIABLES} env names`);
  for (const [name, value] of entries) {
    if (!NAME.test(name)) throw new Error(`returned invalid env name ${name}`);
    if (REFUSED.test(name)) throw new Error(`may not set ${name}`);
    if (
      value !== null &&
      (typeof value !== "string" ||
        value.length > MAX_VALUE ||
        value.includes("\0"))
    )
      throw new Error(`returned an invalid or too long value for ${name}`);
  }
  return env as Record<string, string | null>;
}

const render = (vars: [string, string][]) =>
  vars.map(([name, value]) => `export ${name}=${shellQuote(value)}\n`).join("");

/** `vars` from files still in `live`, with `changes` applied in order; a
 * change that would pass the limits is left out and returned in `refused`. */
export function changedHookEnvironment(
  vars: Vars,
  changes: HookEnvironmentChange[],
  live: ReadonlySet<string>,
): { vars: Vars; refused: HookEnvironmentChange[] } {
  let next = new Map(
    Object.entries(vars).filter(([, entry]) => live.has(entry.hook)),
  );
  const refused: HookEnvironmentChange[] = [];
  for (const change of changes) {
    const candidate = new Map(next);
    for (const [name, value] of Object.entries(change.env))
      if (value === null) candidate.delete(name);
      else
        candidate.set(name, { value, hook: change.hook, label: change.label });
    const text = render([...candidate].map(([name, v]) => [name, v.value]));
    if (candidate.size > MAX_VARIABLES || Buffer.byteLength(text) > MAX_TEXT)
      refused.push(change);
    else next = candidate;
  }
  return { vars: Object.fromEntries(next), refused };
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
