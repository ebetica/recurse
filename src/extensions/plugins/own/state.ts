// Recover installed builds and move legacy switches before any plugin code runs.
import { join } from "node:path";
import { readFile, rename } from "node:fs/promises";
import type { Config } from "../../../config";
import { isObject } from "../../../config_files";
import { atomicJson } from "../../../utils";
import { maskCredentialTokens } from "../../../tool_projection";
import { nameTaken, sources } from "../index";

export const NAME = /^[a-z][a-z0-9-]{0,39}$/;
export function masked(
  error: unknown,
  secrets: Iterable<string> = [],
  limit = 2000,
) {
  let detail = error instanceof Error ? error.message : String(error);
  for (const secret of [...secrets].sort((a, b) => b.length - a.length))
    detail = detail.replaceAll(secret, "[redacted]");
  return maskCredentialTokens(detail).slice(0, limit);
}

/** An error as Settings and the log show it. */
export const text = (error: unknown) =>
  (error instanceof Error ? error.message : String(error)).slice(0, 2000);
interface Failure {
  at: number;
  count: number;
  build: string;
  where: string;
  message: string;
  stack?: string;
}

export function recordFailure(
  saved: Saved,
  build: string,
  where: string,
  message: string,
  { stack, at = Date.now() }: { stack?: string; at?: number } = {},
) {
  const recent = saved.errors ?? [];
  const last = recent.find(
    (e) => e.build === build && e.where === where && e.message === message,
  );
  const failure = {
    at,
    count: (last?.count ?? 0) + 1,
    build,
    where,
    message,
    stack: stack || last?.stack,
  };
  saved.errors = [failure, ...recent.filter((e) => e !== last)].slice(0, 10);
}

export interface Saved {
  /** The last build that loaded, or that was made while it was off. */
  build?: string;
  /** The Git address or folder it was installed from. */
  from?: string;
  error?: string;
  errors?: Failure[];
  /** When the server last ended on an error that named no plugin. */
  endedAt?: number;
}

export async function agentOnly(builds: string, name: string, saved: Saved) {
  if (!saved.build) return false;
  const file = Bun.file(join(builds, name, saved.build, "plugin.json"));
  return (await file.json().catch(() => null))?.switch === "agent";
}
export async function migrateSources(
  config: Config,
  log: (event: string, fields: Record<string, unknown>) => void,
) {
  for (const { name, legacySwitch } of sources.values())
    if (legacySwitch)
      await config
        .migrateSwitch(name, legacySwitch)
        .catch((error: unknown) =>
          log("plugin_switch_not_saved", { name, error: String(error) }),
        );
}
export async function restore(
  builds: string,
  config: Config,
  log: (event: string, fields: Record<string, unknown>) => void,
): Promise<Map<string, Saved>> {
  const path = join(builds, "state.json");
  const conflicts: string[] = [];
  let entries: [string, Saved & { on?: boolean }][];
  try {
    const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
    if (!isObject(parsed)) throw new Error("Invalid plugin state");
    entries = [];
    for (const [name, saved] of Object.entries(parsed)) {
      if (
        !NAME.test(name) ||
        !isObject(saved) ||
        ("on" in saved && typeof saved.on !== "boolean") ||
        ("from" in saved && typeof saved.from !== "string") ||
        ("build" in saved && typeof saved.build !== "string")
      ) {
        log("plugin_state_invalid", { name });
        continue;
      }
      if (saved.build && nameTaken(name)) {
        conflicts.push(name);
        if (typeof saved.from === "string")
          entries.push([name, { from: saved.from }]);
        continue;
      }
      if (
        !Array.isArray(saved.errors) ||
        !saved.errors.every(
          (e) =>
            isObject(e) &&
            typeof e.at === "number" &&
            typeof e.count === "number" &&
            typeof e.build === "string" &&
            typeof e.where === "string" &&
            typeof e.message === "string" &&
            (e.stack === undefined || typeof e.stack === "string"),
        )
      )
        delete saved.errors;
      Reflect.deleteProperty(saved, "access");
      entries.push([name, saved]);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Map();
    const aside = join(builds, `state.unreadable-${Date.now()}.json`);
    const kept = await rename(path, aside).then(
      () => aside,
      () => path,
    );
    log("plugin_state_unreadable", { kept, error: String(error) });
    return new Map();
  }
  if (conflicts.length)
    await config.setPluginSwitches((saved) => {
      for (const name of conflicts) delete saved[name];
    });
  const legacy = entries.some(([, saved]) => "on" in saved);
  if (legacy) {
    for (const [name, saved] of entries)
      if (saved.on === false && (await agentOnly(builds, name, saved)))
        delete saved.build;
    // Write the switches first: replaying this merge after a crash makes the same choices.
    const switches = config.pluginSwitches();
    const choices: Record<string, boolean> = {};
    for (const [name, saved] of entries) {
      const { on } = saved;
      delete saved.on;
      if (
        on === undefined ||
        (name in switches && typeof switches[name] !== "boolean")
      )
        continue;
      if (!nameTaken(name)) choices[name] = on;
    }
    await config.migratePluginSwitches(choices);
  }
  if (legacy || conflicts.length)
    await atomicJson(path, JSON.stringify(Object.fromEntries(entries)));

  return new Map(entries);
}
