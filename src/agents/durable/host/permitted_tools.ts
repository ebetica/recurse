// A Registry offers only its set's tools; calls on environments outside it
// (settings files here, Artifacts on home) or widening settings from a narrowed
// set are refused. Without the shell tools, write, edit and copy refuse hook and
// plugin folders (any environment).
import { resolve } from "node:path";
import {
  createRegistry,
  defineExtension,
  hook,
  type Extension,
  type JsonObject,
  ToolTask,
  type Registry,
} from "@earendil-works/pi-durable";
import {
  allowsEnvironment,
  allowsTool,
  expandTools,
  inFolders,
  isNarrowed,
  placementRefusal,
  refusal,
  PERMISSIONS_TRACE,
  settingsActions,
  within,
  WRITE_TARGETS,
  type PermissionRecord,
  type PermissionSet,
  piToolPath,
} from "../../../permissions";
import { modelStep } from "../../../utils";
import { extensionOn } from "../../../extensions/plugins";
import { pluginEntry } from "../../../extensions/plugins/own";
import type { Places } from "./places";
import { expandPath, type HomeData } from "./data_paths.ts";

type Snapshot = ReturnType<Registry["snapshot"]>;

async function writesCode(folders: string[], cwd: string, path: unknown) {
  const value = typeof path === "string" ? piToolPath(path) : undefined;
  if (value === undefined) return true;
  const target = resolve(cwd, value);
  return (
    folders.some((folder) => within(folder, target)) ||
    inFolders(folders, target)
  );
}

/** The environment a call reads or writes outside its arguments; null: none. */
function implicitEnvironment(
  call: { name: string; arguments: Record<string, unknown> },
  home: string | null,
): string | null {
  if (call.name === "artifact") return home;
  if (
    call.name === "recurse_settings" &&
    (call.arguments.path !== undefined || call.arguments.css_path !== undefined)
  )
    return "local";
  return null;
}

/** Path arguments and their environment argument (null: the current one). */
const PATH_FIELDS: Record<string, [string, string | null][]> = {
  read: [["path", "environment"]],
  env_vars: [["path", null]],
  write: [WRITE_TARGETS.write!],
  edit: [WRITE_TARGETS.edit!],
  grep: [["path", "environment"]],
  find: [["path", "environment"]],
  copy: [["from", "fromEnvironment"], WRITE_TARGETS.copy!],
  artifact: [
    ["from_file", null],
    ["set_file", null],
  ],
};

const ENVIRONMENT_TOOLS = new Set([
  "read",
  "write",
  "edit",
  "grep",
  "find",
  "bash",
  "chdir",
]);

/** A call's environment arguments; none for tools without an environment. */
const environmentKeys = (name: string) =>
  name === "copy"
    ? ["fromEnvironment", "toEnvironment"]
    : ENVIRONMENT_TOOLS.has(name)
      ? ["environment"]
      : [];

/** Make `registry` offer only the tools the agent may use now. */
export function permitTools(
  registry: Registry,
  permissions: () => PermissionRecord,
  cid: string,
  hooks: {
    dataDir: string;
    piAgentDir?: string;
    cwd: () => Promise<string>;
    environment: () => string;
    /** Whether tools take an `environment` argument (more than one environment). */
    environmentArguments: () => boolean;
    /** The remote default environment holding the data folder; null: this one. */
    home: () => string | null;
    /** Home and the agent's scratch folders; absent: paths are never expanded. */
    homeData?: () => HomeData;
    places: Places;
  },
): Registry {
  // Calls between their pin and their result, and a chdir moving the agent
  // to another environment: while one runs the other is refused, so no call is
  // reviewed on one environment and run on another. afterTool ends every call,
  // blocked, failed or aborted; only a call replayed after a restart is missed.
  const running = new Set<string>();
  let moving: string | null = null;
  // Invariant: installed first, always, so user hooks, safety review and
  // the tool all see the environment pinned here.
  registry.install(
    defineExtension({
      name: "recurse-permissions-environments",
      hooks: [
        hook(ToolTask, {
          beforeTool: (call) => {
            const current = hooks.environment();
            const keys = environmentKeys(call.name);
            const own = (id: string) =>
              call.id === id || call.id.startsWith(`${id}/`);
            if (moving !== null && !own(moving))
              return {
                block:
                  "the agent is moving to another environment; retry this call",
              };
            const target = call.arguments.environment;
            if (
              call.name === "chdir" &&
              typeof target === "string" &&
              target !== current
            ) {
              if ([...running].some((id) => !own(id)))
                return {
                  block:
                    "chdir to another environment is refused while other tool calls run: finish other calls first",
                };
              moving = call.id;
            }
            // Invariant: an omitted environment is pinned to the one checked
            // here, so a chdir racing this call can't move where it runs.
            const pinned = { ...call.arguments };
            for (const key of keys) pinned[key] ??= current;
            running.add(call.id);
            const end = (block: string) => {
              running.delete(call.id);
              if (moving === call.id) moving = null;
              return { block };
            };
            const fields = PATH_FIELDS[call.name] ?? [];
            const data =
              fields.length && hooks.environmentArguments() && hooks.homeData
                ? hooks.homeData()
                : null;
            if (data)
              for (const [field, key] of fields) {
                const value = pinned[field];
                if (typeof value !== "string") continue;
                const where =
                  key === null || typeof pinned[key] !== "string"
                    ? current
                    : (pinned[key] as string);
                try {
                  pinned[field] = expandPath(value, where, data, call.name);
                } catch (error) {
                  return end(
                    `${call.name} is refused: ${error instanceof Error ? error.message : String(error)}`,
                  );
                }
              }
            const environments = keys.map((key) => {
              const value = pinned[key];
              return typeof value === "string" ? value : current;
            });
            const record = permissions();
            const load =
              call.name === "env_vars" && call.arguments.action === "load";
            if (load && !allowsTool(record.set, "read"))
              return end(refusal(record, "env_vars load requires read"));
            const implicit = load
              ? current
              : implicitEnvironment(call, hooks.home());
            const targets = [
              ...environments,
              ...(implicit === null ? [] : [implicit]),
            ];
            const refused = targets.find(
              (environment) =>
                !allowsEnvironment(
                  record.set,
                  environment,
                  hooks.places.launcherOf(environment),
                ),
            );
            if (refused !== undefined)
              return end(placementRefusal(record, refused));
            for (const label of targets) {
              const reason = hooks.places.refusal(label);
              if (reason) return end(reason);
            }
            for (const environment of environments.length
              ? environments
              : [hooks.environment()])
              modelStep("Permissions", "ToolCall", PERMISSIONS_TRACE, {
                params: [cid, call.name, environment],
              });
            return (keys.length && hooks.environmentArguments()) ||
              Object.keys(pinned).some(
                (field) => pinned[field] !== call.arguments[field],
              )
              ? { arguments: pinned as JsonObject }
              : undefined;
          },
          afterTool: (call, result) => {
            running.delete(call.id);
            if (moving === call.id) moving = null;
            return result;
          },
        }),
      ],
    }),
  );
  registry.install(
    defineExtension({
      name: "recurse-permissions-settings",
      hooks: [
        hook(ToolTask, {
          beforeTool: (call) => {
            if (call.name !== "recurse_settings") return;
            const record = permissions();
            const settings = settingsActions(record.set);
            if (
              !isNarrowed(record.set) ||
              settings.has(String(call.arguments.action))
            )
              return;
            return {
              block: refusal(
                record,
                `settings ${String(call.arguments.action)} (yours: ${[...settings].join(", ") || "none"})`,
              ),
            };
          },
        }),
      ],
    }),
  );
  registry.install(
    defineExtension({
      name: "recurse-permissions-hooks",
      hooks: [
        hook(ToolTask, {
          beforeTool: async (call) =>
            (call.name === "write" ||
              call.name === "edit" ||
              call.name === "copy") &&
            !allowsTool(permissions().set, "bash") &&
            (await writesCode(
              [
                resolve(hooks.dataDir, "hooks"),
                resolve(hooks.dataDir, "plugins"),
                resolve(hooks.dataDir, "plugin_builds"),
                ...(hooks.piAgentDir === undefined
                  ? []
                  : [resolve(hooks.piAgentDir, "launchers")]),
              ],
              await hooks.cwd(),
              // A copy's `to` is resolved locally, whatever its environment:
              // refusing a remote target too is the safe side.
              call.name === "copy" ? call.arguments.to : call.arguments.path,
            ))
              ? {
                  block: `${call.name} is refused: without the shell tools this agent can't write hooks, plugins or environment launchers, which run as code.`,
                }
              : undefined,
        }),
      ],
    }),
  );
  // Read for every request and call, so a changed set counts from the next one.
  const snapshot = registry.snapshot.bind(registry);
  let offered:
    | { from: Snapshot; tools: string; snapshot: Snapshot }
    | undefined;
  registry.snapshot = () => {
    const from = snapshot();
    const { set } = permissions();
    if (set.tools === undefined) return from;
    const tools = set.tools.join();
    if (offered?.from !== from || offered.tools !== tools) {
      const permitted = createRegistry();
      for (const extension of from.installed())
        permitted.install(permittedTools(extension, set));
      offered = { from, tools, snapshot: permitted.snapshot() };
    }
    return offered.snapshot;
  };
  return registry;
}

export function mcpServer(extension: Extension, tool: object) {
  return extension.name === "recurse-mcp" &&
    "server" in tool &&
    typeof tool.server === "string"
    ? tool.server
    : undefined;
}

export function permittedTools(
  extension: Extension,
  set: PermissionSet,
): Extension {
  const plugin = pluginEntry(extension);
  // A set names Recurse's tools: a plugin it doesn't list can't change them.
  if (plugin)
    return allowsTool(set, plugin)
      ? extension
      : {
          ...extension,
          tools: [],
          wraps: extension.wraps?.filter(({ kind }) => kind !== "tool"),
        };
  if (!extension.tools?.length) return extension;
  return {
    ...extension,
    tools: extension.tools.filter((tool) => {
      const server = mcpServer(extension, tool);
      return allowsTool(set, server ? "mcp:" + server : tool.name);
    }),
  };
}

/** What to list in a set for the tool `name`, unless it names a group: a plugin's needs its plugin. */
export function toolEntry(
  all: Snapshot,
  switches: Record<string, unknown>,
  name: string,
): string {
  if (!expandTools([name]).has(name)) return name;
  const entries = all
    .tools()
    .filter(
      ({ tool, extension }) =>
        tool.name === name && extensionOn(extension.name, switches),
    )
    .map(({ extension, tool }) => {
      const server = mcpServer(extension, tool);
      return server ? "mcp:" + server : pluginEntry(extension);
    });
  return entries.every(Boolean) ? (entries.at(-1) ?? name) : name;
}
