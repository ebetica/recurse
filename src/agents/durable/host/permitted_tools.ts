// A Registry offers only its set's tools (MCP as recurse-mcp:<name>); calls on
// environments outside it (settings files here, Artifacts on home) or widening
// settings from a narrowed set are refused. Without the shell tools, write,
// edit and copy refuse hooks/ (any environment).
import { realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  defineExtension,
  hook,
  type JsonObject,
  ToolTask,
  type Registry,
} from "@earendil-works/pi-durable";
import {
  allowsEnvironment,
  allowsTool,
  isNarrowed,
  placementRefusal,
  refusal,
  PERMISSIONS_TRACE,
  settingsActions,
  type PermissionRecord,
} from "../../../permissions";
import { modelStep } from "../../../utils";
import { piToolPath } from "../../../extensions/core/safety";
import { expandPath, type HomeData } from "./data_paths.ts";

const MCP_PREFIX = "recurse-mcp:";

const inside = (dir: string, path: string) => {
  const rel = relative(dir, path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};

/** `path` with its deepest existing ancestor's links resolved. */
async function realTarget(path: string): Promise<string> {
  let head = path;
  let tail = "";
  for (;;) {
    try {
      return join(await realpath(head), tail);
    } catch {
      if (dirname(head) === head) return path;
      tail = join(head.slice(dirname(head).length + 1), tail);
      head = dirname(head);
    }
  }
}

async function writesCode(folders: string[], cwd: string, path: unknown) {
  const value = typeof path === "string" ? piToolPath(path) : undefined;
  if (value === undefined) return true;
  const target = resolve(cwd, value);
  const real = await realTarget(target);
  for (const folder of folders)
    if (inside(folder, target) || inside(await realTarget(folder), real))
      return true;
  return false;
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
  write: [["path", "environment"]],
  edit: [["path", "environment"]],
  grep: [["path", "environment"]],
  find: [["path", "environment"]],
  copy: [
    ["from", "fromEnvironment"],
    ["to", "toEnvironment"],
  ],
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

/** Make `registry` drop every disallowed tool from what it installs. */
export function permitTools(
  registry: Registry,
  record: PermissionRecord,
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
    launcherOf?: (label: string) => string | undefined;
  },
): Registry {
  const { set } = record;
  // Calls between their pin and their result, and a chdir moving the agent
  // to another environment: while one runs the other is refused, so no call is
  // reviewed on one environment and run on another. afterTool ends every call,
  // blocked, failed or aborted; only a call replayed after a restart is missed.
  const running = new Set<string>();
  let moving: string | null = null;
  // Invariant: installed first, always, so operator hooks, safety review and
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
                  pinned[field] = expandPath(value, where, data);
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
            const implicit = implicitEnvironment(call, hooks.home());
            const refused = [
              ...environments,
              ...(implicit === null ? [] : [implicit]),
            ].find(
              (environment) =>
                !allowsEnvironment(
                  set,
                  environment,
                  hooks.launcherOf?.(environment),
                ),
            );
            if (refused !== undefined)
              return end(placementRefusal(record, refused));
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
  const settings = settingsActions(set);
  if (isNarrowed(set))
    registry.install(
      defineExtension({
        name: "recurse-permissions-settings",
        hooks: [
          hook(ToolTask, {
            beforeTool: (call) =>
              call.name === "recurse_settings" &&
              !settings.has(String(call.arguments.action))
                ? {
                    block: refusal(
                      record,
                      `settings ${String(call.arguments.action)} (yours: ${[...settings].join(", ") || "none"})`,
                    ),
                  }
                : undefined,
          }),
        ],
      }),
    );
  if (set.tools === undefined) return registry;
  if (!allowsTool(set, "bash"))
    registry.install(
      defineExtension({
        name: "recurse-permissions-hooks",
        hooks: [
          hook(ToolTask, {
            beforeTool: async (call) =>
              (call.name === "write" ||
                call.name === "edit" ||
                call.name === "copy") &&
              (await writesCode(
                [
                  resolve(hooks.dataDir, "hooks"),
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
                    block: `${call.name} is refused: without the shell tools this agent can't write hooks or environment launchers, which run as code.`,
                  }
                : undefined,
          }),
        ],
      }),
    );
  const install = registry.install.bind(registry);
  registry.install = (extension) => {
    if (!extension.tools?.length) return install(extension);
    const server = extension.name.startsWith(MCP_PREFIX)
      ? extension.name.slice(MCP_PREFIX.length)
      : undefined;
    install({
      ...extension,
      tools: extension.tools.filter((tool) =>
        allowsTool(set, tool.name, server),
      ),
    });
  };
  return registry;
}
