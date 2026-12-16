// A permission set is a short list of limits; a missing field means no limit.
// Children get the field-wise stricter of their creator's set and the one they
// ask for (the meet), and the result is copied into the agent's record.
import { isEffortLevel } from "../shared/effort_levels";
import { RENAMED_TOOLS } from "./renamed_tools";

const MESSAGE_LEVELS = ["family", "tree", "all"] as const;
export type MessageLevel = (typeof MESSAGE_LEVELS)[number];
type SubagentLimit = "none" | { maxEffort?: number; remote?: boolean };
export interface PermissionSet {
  tools?: string[];
  /** Environment labels, `local` included; labels need not exist yet. */
  environments?: string[];
  messages?: MessageLevel;
  subagents?: SubagentLimit;
  /** recurse_settings actions or groups (SETTINGS_GROUPS). */
  settings?: string[];
}

export interface PermissionRecord {
  name: string;
  set: PermissionSet;
  narrowed?: string[];
}

export const PERMISSIVE = "permissive";
export const CUSTOM = "custom";
const TOOL_GROUPS: Readonly<Record<string, readonly string[]>> = {
  files: ["read", "write", "edit", "grep", "find", "copy"],
  shell: ["bash", "wait"],
  settings: ["recurse_settings"],
  artifact: ["artifact"],
  publish: ["publish"],
  ...Object.fromEntries(
    Object.entries(RENAMED_TOOLS).map(([old, name]) => [old, [name]]),
  ),
};
/** recurse_settings actions by group; narrowed sets must list those after share. */
export const SETTINGS_GROUPS = {
  read: [
    "list_remotes",
    "list_environments",
    "levels",
    "themes",
    "sidebar_script",
    "list_permissions",
  ],
  appearance: [
    "set_name",
    "reset_name",
    "set_icon",
    "reset_icon",
    "select_theme",
    "add_theme",
    "remove_theme",
  ],
  share: ["share_link"],
  sidebar: [
    "set_sidebar_script",
    "undo_sidebar_script",
    "reset_sidebar_script",
  ],
  remotes: ["add_remote"],
  levels: ["set_level"],
  permissions: [
    "set_permissions",
    "remove_permissions",
    "set_default_permissions",
  ],
  environments: ["add_environment", "remove_environment"],
} as const satisfies Record<string, readonly string[]>;
type SettingsGroup = keyof typeof SETTINGS_GROUPS;
const SETTINGS_ACTIONS: ReadonlySet<string> = new Set(
  Object.values(SETTINGS_GROUPS).flat(),
);
/** What a narrowed set without a settings field allows. */
const IMPLIED_SETTINGS = ["read", "appearance", "share"];

const BUILT_IN_SETS: Readonly<Record<string, PermissionSet>> = {
  [PERMISSIVE]: {},
  "read-only": {
    tools: ["read", "grep", "find", "wait"],
    messages: "family",
    subagents: "none",
    settings: ["read"],
  },
};

/** Whether `name` is a built-in set, which Settings can't edit or remove. */
export const isBuiltIn = (name: string): boolean => name in BUILT_IN_SETS;

const SET_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const TOOL_RE = /^(?:mcp:[A-Za-z0-9_.-]{1,64}|[a-z][a-z0-9_]{0,63})$/;
const ENVIRONMENT_RE = /^(?:new:[a-z0-9][a-z0-9-]{0,29}|[A-Za-z0-9_.-]{1,64})$/;

function invalid(message: string): Error {
  const error = new Error(message);
  error.name = "ValueError";
  return error;
}

const isDict = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Validate one set; throws a ValueError naming the first problem. */
export function validSet(
  value: unknown,
  label = "permission set",
): PermissionSet {
  if (!isDict(value)) throw invalid(`${label} must be a JSON object`);
  const set: PermissionSet = {};
  for (const key of Object.keys(value))
    if (
      ![
        "tools",
        "environments",
        "machines",
        "messages",
        "subagents",
        "settings",
      ].includes(key)
    )
      throw invalid(`${label}: unknown field ${key}`);
  // Compatibility: sets written before the rename (permissions.json, agent
  // records, revision-12 peers' grants) name environments `machines`. Both
  // names at once is refused, so neither can be dropped as "no limit".
  if ("environments" in value && "machines" in value)
    throw invalid(`${label}: use environments, not also machines`);
  const environments =
    "machines" in value ? value.machines : value.environments;
  if (value.tools !== undefined) {
    const tools = value.tools;
    if (
      !Array.isArray(tools) ||
      tools.length > 200 ||
      tools.some((tool) => typeof tool !== "string" || !TOOL_RE.test(tool))
    )
      throw invalid(
        `${label}: tools must be a list of tool names, groups or mcp:<server>`,
      );
    set.tools = [...new Set(tools as string[])];
  }
  if (environments !== undefined) {
    if (
      !Array.isArray(environments) ||
      environments.length > 200 ||
      environments.some(
        (environment) =>
          typeof environment !== "string" || !ENVIRONMENT_RE.test(environment),
      )
    )
      throw invalid(
        `${label}: environments must be a list of environment labels or new:<launcher>`,
      );
    set.environments = [...new Set(environments as string[])];
  }
  if (value.messages !== undefined) {
    if (!MESSAGE_LEVELS.includes(value.messages as MessageLevel))
      throw invalid(`${label}: messages must be family, tree or all`);
    set.messages = value.messages as MessageLevel;
  }
  const subagents = value.subagents;
  if (subagents === "none") set.subagents = "none";
  else if (subagents !== undefined) {
    if (
      !isDict(subagents) ||
      Object.keys(subagents).some(
        (key) => !["maxEffort", "remote"].includes(key),
      ) ||
      (subagents.maxEffort !== undefined &&
        !isEffortLevel(subagents.maxEffort)) ||
      (subagents.remote !== undefined && typeof subagents.remote !== "boolean")
    )
      throw invalid(
        `${label}: subagents must be "none" or { "maxEffort": 1-6, "remote": true|false }`,
      );
    set.subagents = {
      ...(subagents.maxEffort !== undefined && {
        maxEffort: subagents.maxEffort as number,
      }),
      ...(subagents.remote !== undefined && {
        remote: subagents.remote as boolean,
      }),
    };
  }
  if (value.settings !== undefined) {
    const settings = value.settings;
    if (
      !Array.isArray(settings) ||
      settings.some(
        (entry) =>
          typeof entry !== "string" ||
          !(entry in SETTINGS_GROUPS || SETTINGS_ACTIONS.has(entry)),
      )
    )
      throw invalid(
        `${label}: settings must be a list of recurse_settings actions or groups (${Object.keys(SETTINGS_GROUPS).join(", ")})`,
      );
    set.settings = [...new Set(settings as string[])];
  }
  return set;
}

export interface Definitions {
  default: string;
  sets: Record<string, PermissionSet>;
}

/** The built-in set RECURSE_DEFAULT_PERMISSIONS defines. */
export const DEPLOYMENT = "deployment";

/**
 * Validate config/permissions.json over the built-in sets. A `deployment` set
 * is built in too and becomes the default when the file names none.
 */
export function validDefinitions(
  value: unknown,
  deployment?: PermissionSet,
): Definitions {
  const sets: Record<string, PermissionSet> = { ...BUILT_IN_SETS };
  if (deployment !== undefined) sets[DEPLOYMENT] = deployment;
  const initial = deployment === undefined ? PERMISSIVE : DEPLOYMENT;
  if (value === undefined) return { default: initial, sets };
  if (!isDict(value)) throw invalid("permissions.json must be a JSON object");
  for (const key of Object.keys(value))
    if (!["default", "sets"].includes(key))
      throw invalid(`permissions.json: unknown field ${key}`);
  if (value.sets !== undefined) {
    if (!isDict(value.sets))
      throw invalid("permissions.json: sets must be an object");
    for (const [name, set] of Object.entries(value.sets)) {
      if (!SET_NAME_RE.test(name) || name === CUSTOM)
        throw invalid(`permissions.json: invalid set name ${name}`);
      if (
        name === PERMISSIVE ||
        (deployment !== undefined && name === DEPLOYMENT)
      )
        throw invalid(`permissions.json: ${name} can't be redefined`);
      sets[name] = validSet(set, `set ${name}`);
    }
  }
  const fallback = value.default ?? initial;
  if (typeof fallback !== "string" || !(fallback in sets))
    throw invalid("permissions.json: default must name a set");
  return { default: fallback, sets };
}

/** Group names expanded to tool names; mcp:<server> entries stay as they are. */
export function expandTools(tools: readonly string[]): Set<string> {
  return new Set(tools.flatMap((tool) => TOOL_GROUPS[tool] ?? [tool]));
}

/** Whether `set` allows the tool `name`, or the MCP server `server`'s tools. */
export function allowsTool(
  set: PermissionSet,
  name: string,
  server?: string,
): boolean {
  if (set.tools === undefined) return true;
  const allowed = expandTools(set.tools);
  return server !== undefined
    ? allowed.has(`mcp:${server}`)
    : allowed.has(name);
}

/** Whether `set` limits anything. */
export const isNarrowed = (set: PermissionSet): boolean =>
  Object.values(set).some((field) => field !== undefined);

/**
 * The recurse_settings actions `set` allows. Without a settings field an
 * unnarrowed set allows every action and a narrowed one only the implied groups.
 */
export function settingsActions(set: PermissionSet): Set<string> {
  const entries =
    set.settings ??
    (isNarrowed(set) ? IMPLIED_SETTINGS : Object.keys(SETTINGS_GROUPS));
  return new Set(
    entries.flatMap(
      (entry) => SETTINGS_GROUPS[entry as SettingsGroup] ?? [entry],
    ),
  );
}

export const allowsEnvironment = (
  set: PermissionSet,
  label: string,
  launcher?: string,
): boolean =>
  set.environments === undefined ||
  set.environments.includes(label) ||
  (launcher !== undefined && set.environments.includes(`new:${launcher}`));

/** Why an agent with `record` can't be placed on environment `label`. */
export const placementRefusal = (record: PermissionRecord, label: string) =>
  refusal(
    record,
    `environment ${label} (yours: ${record.set.environments?.join(", ") || "none"})`,
  );

const levelRank = (level: MessageLevel | undefined) =>
  level === undefined ? MESSAGE_LEVELS.length : MESSAGE_LEVELS.indexOf(level);

/** The field-wise stricter of two sets. */
export function meet(a: PermissionSet, b: PermissionSet): PermissionSet {
  const set: PermissionSet = {};
  if (a.tools !== undefined || b.tools !== undefined) {
    const left = a.tools === undefined ? null : expandTools(a.tools);
    const right = b.tools === undefined ? null : expandTools(b.tools);
    set.tools = [...(left ?? right!)].filter(
      (tool) => right === null || right.has(tool),
    );
  }
  if (a.environments !== undefined || b.environments !== undefined)
    set.environments = (a.environments ?? b.environments!).filter(
      (environment) => allowsEnvironment(b, environment),
    );
  const messages =
    levelRank(a.messages) <= levelRank(b.messages) ? a.messages : b.messages;
  if (messages !== undefined) set.messages = messages;
  if (a.settings !== undefined || b.settings !== undefined) {
    const right = settingsActions(b);
    set.settings = [...settingsActions(a)].filter((action) =>
      right.has(action),
    );
  }
  if (a.subagents === "none" || b.subagents === "none") set.subagents = "none";
  else if (a.subagents !== undefined || b.subagents !== undefined) {
    const efforts = [a.subagents?.maxEffort, b.subagents?.maxEffort].filter(
      (value) => value !== undefined,
    );
    const remotes = [a.subagents?.remote, b.subagents?.remote].filter(
      (value) => value !== undefined,
    );
    set.subagents = {
      ...(efforts.length && { maxEffort: Math.min(...efforts) }),
      ...(remotes.length && { remote: remotes.every(Boolean) }),
    };
  }
  return set;
}

const subagentText = (limit: SubagentLimit | undefined) =>
  limit === "none"
    ? "none"
    : [
        `maxEffort ${limit?.maxEffort ?? "any"}`,
        ...(limit?.remote === undefined ? [] : [`remote ${limit.remote}`]),
      ].join(", ");

/** One line per field of `requested` that `yours` doesn't allow. */
export function droppedParts(
  requested: PermissionSet,
  yours: PermissionSet,
): string[] {
  const lines: string[] = [];
  if (yours.tools !== undefined) {
    const kept = expandTools(yours.tools);
    const asked =
      requested.tools === undefined ? null : [...expandTools(requested.tools)];
    const dropped = asked?.filter((tool) => !kept.has(tool));
    if (asked === null)
      lines.push(`tools: all (yours: ${[...kept].join(", ")})`);
    else if (dropped!.length)
      lines.push(`tools: ${dropped!.join(", ")} (not in yours)`);
  }
  if (yours.environments !== undefined) {
    const dropped = requested.environments?.filter(
      (environment) => !yours.environments!.includes(environment),
    );
    if (dropped === undefined)
      lines.push(
        `environments: all (yours: ${yours.environments.join(", ") || "none"})`,
      );
    else if (dropped.length)
      lines.push(`environments: ${dropped.join(", ")} (not in yours)`);
  }
  if (levelRank(requested.messages) > levelRank(yours.messages))
    lines.push(
      `messages: ${requested.messages ?? "all"} (yours: ${yours.messages})`,
    );
  {
    const kept = settingsActions(yours);
    const dropped = [...settingsActions(requested)].filter(
      (action) => !kept.has(action),
    );
    if (dropped.length)
      lines.push(`settings: ${dropped.join(", ")} (not in yours)`);
  }
  const mine = yours.subagents;
  const asked = requested.subagents;
  if (mine === "none") {
    if (asked !== "none")
      lines.push(`subagents: ${subagentText(asked)} (yours: none)`);
  } else if (mine !== undefined && asked !== "none") {
    if (
      mine.maxEffort !== undefined &&
      (asked?.maxEffort ?? Infinity) > mine.maxEffort
    )
      lines.push(
        `subagents: maxEffort ${asked?.maxEffort ?? "any"} (yours: ${mine.maxEffort})`,
      );
    if (mine.remote === false && asked?.remote !== false)
      lines.push("subagents: remote true (yours: false)");
  }
  return lines;
}

/** Whether two sets allow the same. */
export function sameSet(a: PermissionSet, b: PermissionSet): boolean {
  return !droppedParts(a, b).length && !droppedParts(b, a).length;
}

/** The warning a creator sees when its request was narrowed. */
export function narrowingWarning(
  name: string,
  yours: string,
  dropped: readonly string[],
): string[] {
  return [
    `Warning: "${name}" asks for more than your permissions (${yours}) allow; those parts were not applied:`,
    ...dropped.map((line) => `  ${line}`),
  ];
}

/** A stored record, or permissive for agents created before sets existed. */
export function storedPermissions(value: unknown): PermissionRecord {
  if (!isDict(value) || typeof value.name !== "string")
    return { name: PERMISSIVE, set: {} };
  try {
    return {
      name: value.name,
      set: validSet(value.set),
      ...(Array.isArray(value.narrowed) && {
        narrowed: value.narrowed.filter((line) => typeof line === "string"),
      }),
    };
  } catch {
    // Invariant: an unreadable stored set fails closed to no tools at all.
    return {
      name: value.name,
      set: { tools: [], messages: "family", subagents: "none" },
    };
  }
}

/** One-line reason a refused call returns. */
export function refusal(record: PermissionRecord, detail: string): string {
  return `not permitted by ${record.name}: ${detail}`;
}
