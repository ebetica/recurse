// Permission sets: a missing field means no limit; for folders, none beyond its
// own. Children get a copy of the field-wise stricter of their creator's set
// and the one they ask for (the meet). What the user always allows changes it.
import { isEffortLevel } from "../shared/effort_levels";
import { realTarget, within } from "./folders";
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
  /** Folders it may write to beyond its own; missing means none. */
  folders?: string[];
  /** Host names its commands may open, or *.name for every host below one. */
  websites?: string[];
  /** What each command may use at most, like 512M or 4G. */
  memory?: string;
  processes?: number;
  cores?: number;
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
import { SETTINGS_GROUPS } from "./settings_actions";
export { SETTINGS_GROUPS };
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
export const isBuiltIn = (name: string): boolean =>
  Object.hasOwn(BUILT_IN_SETS, name);

const SET_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const TOOL_RE =
  /^(?:mcp:[A-Za-z0-9_.-]{1,64}|plugin:[a-z][a-z0-9-]{0,39}|[a-z][a-z0-9_]{0,63})$/;
const WEBSITE_RE = /^(?:\*|[a-z0-9_-]+)(?:\.[a-z0-9_-]+)+$/;
const ENVIRONMENT_RE = /^(?:new:[a-z0-9][a-z0-9-]{0,29}|[A-Za-z0-9_.-]{1,64})$/;

function invalid(message: string): Error {
  const error = new Error(message);
  error.name = "ValueError";
  return error;
}

const FIELDS = [
  "tools",
  "environments",
  "machines",
  "messages",
  "subagents",
  "settings",
  "folders",
  "websites",
  "memory",
  "processes",
  "cores",
];

const isDict = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Validate a set someone wrote; a ValueError names the first problem, also an unknown field. */
export const validSet = (value: unknown, label = "permission set") =>
  parseSet(value, label, true);

/** A saved set: what a newer version may have added to it is ignored. */
const savedSet = (value: unknown, label = "permission set") =>
  parseSet(value, label, false);

function parseSet(
  value: unknown,
  label: string,
  strict: boolean,
): PermissionSet {
  if (!isDict(value)) throw invalid(`${label} must be a JSON object`);
  const onlyFields = (dict: object, fields: string[]) => {
    const unknown = Object.keys(dict).find((key) => !fields.includes(key));
    if (strict && unknown !== undefined)
      throw invalid(`${label}: unknown field ${unknown}`);
  };
  const list = (
    entries: unknown,
    known: (entry: string) => boolean,
    problem: string,
  ) => {
    const strings =
      Array.isArray(entries) &&
      entries.length <= 200 &&
      entries.every((entry) => typeof entry === "string");
    if (!strings || (strict && !entries.every(known)))
      throw invalid(`${label}: ${problem}`);
    return [...new Set(entries.filter(known))];
  };
  const set: PermissionSet = {};
  onlyFields(value, FIELDS);
  // Compatibility: sets written before the rename (permissions.json, agent
  // records, revision-12 peers' grants) name environments `machines`. Both
  // names at once is refused, so neither can be dropped as "no limit".
  if ("environments" in value && "machines" in value)
    throw invalid(`${label}: use environments, not also machines`);
  const environments =
    "machines" in value ? value.machines : value.environments;
  if (value.tools !== undefined)
    set.tools = list(
      value.tools,
      (tool) => TOOL_RE.test(tool),
      "tools must be a list of tool names, groups, mcp:<server> or plugin:<name>",
    );
  if (environments !== undefined)
    set.environments = list(
      environments,
      (environment) => ENVIRONMENT_RE.test(environment),
      "environments must be a list of environment labels or new:<launcher>",
    );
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
      (subagents.maxEffort !== undefined &&
        !isEffortLevel(subagents.maxEffort)) ||
      (subagents.remote !== undefined && typeof subagents.remote !== "boolean")
    )
      throw invalid(
        `${label}: subagents must be "none" or { "maxEffort": 1-6, "remote": true|false }`,
      );
    onlyFields(subagents, ["maxEffort", "remote"]);
    set.subagents = {
      ...(subagents.maxEffort !== undefined && {
        maxEffort: subagents.maxEffort as number,
      }),
      ...(subagents.remote !== undefined && {
        remote: subagents.remote as boolean,
      }),
    };
  }
  if (value.settings !== undefined)
    set.settings = list(
      value.settings,
      (entry) =>
        Object.hasOwn(SETTINGS_GROUPS, entry) || SETTINGS_ACTIONS.has(entry),
      `settings must be a list of recurse_settings actions or groups (${Object.keys(SETTINGS_GROUPS).join(", ")})`,
    );
  if (value.folders !== undefined)
    set.folders = list(
      value.folders,
      (folder) => /^\/\P{Cc}*$/u.test(folder),
      "folders must be a list of absolute paths",
    );
  if (value.websites !== undefined)
    set.websites = list(
      value.websites,
      (site) => WEBSITE_RE.test(site),
      "websites must be a list of names like github.com or *.github.com, in lowercase and without https://",
    );
  if (value.memory !== undefined) {
    if (
      typeof value.memory !== "string" ||
      !/^[1-9]\d{0,6}[MG]$/.test(value.memory)
    )
      throw invalid(`${label}: memory must be like 512M or 4G`);
    set.memory = value.memory;
  }
  for (const field of ["processes", "cores"] as const) {
    const most = value[field];
    if (most === undefined) continue;
    if (!Number.isSafeInteger(most) || (most as number) < 1)
      throw invalid(`${label}: ${field} must be a whole number above 0`);
    set[field] = most as number;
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
      sets[name] = savedSet(set, `set ${name}`);
    }
  }
  const fallback = value.default ?? initial;
  if (typeof fallback !== "string" || !Object.hasOwn(sets, fallback))
    throw invalid("permissions.json: default must name a set");
  return { default: fallback, sets };
}

/** Group names expanded to tool names; mcp: and plugin: entries stay as they are. */
export function expandTools(tools: readonly string[]): Set<string> {
  return new Set(tools.flatMap((tool) => TOOL_GROUPS[tool] ?? [tool]));
}

/** What tool_search loads (extensions/plugins); each needs allowing too. */
const ON_DEMAND_TOOLS = [
  "artifact",
  "extend_permissions",
  "recurse_settings",
] as const;

export const listsPlugin = ({ tools }: PermissionSet): boolean =>
  !!tools?.some((tool) => tool.startsWith("plugin:"));

/** Whether `set` allows a tool, or the tools of `mcp:<server>` or `plugin:<name>`. */
export function allowsTool(set: PermissionSet, name: string): boolean {
  if (set.tools === undefined) return true;
  const allowed = expandTools(set.tools);
  if (name === "tool_search")
    return (
      ON_DEMAND_TOOLS.some((tool) => allowed.has(tool)) || listsPlugin(set)
    );
  return allowed.has(name);
}

/** Whether `set` limits more than what commands may write, open and use. */
export const isNarrowed = (set: PermissionSet): boolean =>
  [set.tools, set.environments, set.messages, set.subagents, set.settings].some(
    (field) => field !== undefined,
  );

/**
 * The recurse_settings actions `set` allows. Without a settings field an
 * unnarrowed set allows every action and a narrowed one only the implied groups.
 */
export function settingsActions(set: PermissionSet): Set<string> {
  const entries =
    set.settings ??
    (isNarrowed(set) ? IMPLIED_SETTINGS : Object.keys(SETTINGS_GROUPS));
  return new Set(
    entries.flatMap((entry) =>
      Object.hasOwn(SETTINGS_GROUPS, entry)
        ? SETTINGS_GROUPS[entry as SettingsGroup]
        : [entry],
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

/** Whether the list `websites` opens `site`, which may itself be a *.name. */
export const opens = (websites: readonly string[] | undefined, site: string) =>
  !websites ||
  websites.some(
    (known) =>
      known === site ||
      (known.startsWith("*.") && site.endsWith(known.slice(1))),
  );

const megabytes = (memory = "Infinity") =>
  parseFloat(memory) * (memory.endsWith("G") ? 1024 : 1);

const inside = (folders: readonly string[] | undefined, path: string) =>
  !!folders?.some((folder) => within(folder, path));

/** `set` with its folders where they really are, as every record stores them:
 * a link in a creator's folder can't lead a child out of it. */
export async function realFolders(set: PermissionSet): Promise<PermissionSet> {
  return set.folders
    ? { ...set, folders: await Promise.all(set.folders.map(realTarget)) }
    : set;
}

/** `set` with everything `added` lists allowed too. */
export function allowAlso(
  set: PermissionSet,
  added: PermissionSet,
): PermissionSet {
  const both = (a: string[] = [], b: string[] = []) => [
    ...new Set([...a, ...b]),
  ];
  const folders = both(set.folders, added.folders);
  return {
    ...set,
    ...(set.tools && { tools: both(set.tools, added.tools) }),
    ...(set.environments && {
      environments: both(set.environments, added.environments),
    }),
    ...(added.messages &&
      levelRank(added.messages) > levelRank(set.messages) && {
        messages: added.messages,
      }),
    ...(folders.length && { folders }),
    ...(set.websites && { websites: both(set.websites, added.websites) }),
  };
}

/** What `asked` lists and `set` doesn't allow, folders left out. */
export function notAllowed(
  set: PermissionSet,
  asked: PermissionSet,
): PermissionSet {
  const held = set.tools && expandTools(set.tools);
  const tools = asked.tools?.filter(
    (tool) => held && [...expandTools([tool])].some((name) => !held.has(name)),
  );
  const environments = asked.environments?.filter(
    (label) => !allowsEnvironment(set, label),
  );
  const websites = asked.websites?.filter((site) => !opens(set.websites, site));
  return {
    ...(tools?.length && { tools }),
    ...(environments?.length && { environments }),
    ...(websites?.length && { websites }),
    ...(asked.messages &&
      levelRank(asked.messages) > levelRank(set.messages) && {
        messages: asked.messages,
      }),
  };
}

/** `set` without one entry of a list, or with messages one level lower. */
export function takeBack(
  set: PermissionSet,
  field: "tools" | "environments" | "folders" | "messages" | "websites",
  entry?: string,
): PermissionSet {
  if (field === "messages")
    return {
      ...set,
      messages: (set.messages ?? "all") === "all" ? "tree" : "family",
    };
  const { [field]: held, ...rest } = set;
  const left = held?.filter((value) => value !== entry);
  return left && (left.length || field !== "folders")
    ? { ...rest, [field]: left }
    : rest;
}

/** The field-wise stricter of two sets; the folders are `a`'s, the creator's,
 * unless `b` lists some. */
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
  const folders = b.folders
    ? [
        ...(a.folders ?? []).filter((folder) => inside(b.folders, folder)),
        ...b.folders.filter((folder) => inside(a.folders, folder)),
      ]
    : (a.folders ?? []);
  if (folders.length) set.folders = [...new Set(folders)];
  if (a.websites || b.websites)
    set.websites = [
      ...new Set([
        ...(a.websites ?? []).filter((site) => opens(b.websites, site)),
        ...(b.websites ?? []).filter((site) => opens(a.websites, site)),
      ]),
    ];
  const memory =
    megabytes(a.memory) <= megabytes(b.memory) ? a.memory : b.memory;
  if (memory) set.memory = memory;
  for (const field of ["processes", "cores"] as const) {
    const most = Math.min(a[field] ?? Infinity, b[field] ?? Infinity);
    if (most !== Infinity) set[field] = most;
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
  const folders = requested.folders?.filter(
    (folder) => !inside(yours.folders, folder),
  );
  if (folders?.length)
    lines.push(`folders: ${folders.join(", ")} (not in yours)`);
  const websites = requested.websites?.filter(
    (site) => !opens(yours.websites, site),
  );
  if (yours.websites && !websites)
    lines.push(`websites: all (yours: ${yours.websites.join(", ") || "none"})`);
  else if (websites?.length)
    lines.push(`websites: ${websites.join(", ")} (not in yours)`);
  if (megabytes(requested.memory) > megabytes(yours.memory))
    lines.push(`memory: ${requested.memory ?? "any"} (yours: ${yours.memory})`);
  for (const field of ["processes", "cores"] as const)
    if ((requested[field] ?? Infinity) > (yours[field] ?? Infinity))
      lines.push(
        `${field}: ${requested[field] ?? "any"} (yours: ${yours[field]})`,
      );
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
      set: savedSet(value.set),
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

/** What the badge shows of a stored record. */
export function rowPermissions(value: unknown): Required<PermissionRecord> {
  const { name, narrowed = [], set } = storedPermissions(value);
  return { name, narrowed, set };
}

/** What the agent recorded as `conv` may do now, also what is allowed once. */
export function currentPermissions(
  conv: Record<string, unknown>,
): PermissionRecord {
  const record = storedPermissions(conv.permissions);
  return isDict(conv.allowed_once)
    ? { ...record, set: allowAlso(record.set, savedSet(conv.allowed_once)) }
    : record;
}

/** The stored record with its set changed, except for `subagents` and
 * `settings`. Everything this version doesn't know stays as it was. */
export function changedRecord(
  stored: unknown,
  change: (set: PermissionSet) => PermissionSet,
): Record<string, unknown> {
  const { narrowed: _, ...record } = isDict(stored) ? stored : {};
  const saved = { ...(isDict(record.set) && record.set) };
  for (const key of [
    "tools",
    "environments",
    "machines",
    "messages",
    "folders",
    "websites",
  ])
    delete saved[key];
  const next = change(storedPermissions(stored).set);
  return { ...record, name: CUSTOM, set: { ...next, ...saved } };
}

/** One-line reason a refused call returns. */
export function refusal(record: PermissionRecord, detail: string): string {
  return `not permitted by ${record.name}: ${detail}`;
}
