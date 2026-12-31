// Notes that outlive a crash, in the builds folder: which plugins ran when the
// server ended or was blocked, and how often a start ended early.
import fs from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { atomicJson } from "../../../utils";
import { type Saved, masked, recordFailure } from "./state";

interface Start {
  /** Starts in a row that ended early, this one included. */
  tries: number;
  /** The plugin being loaded; null once all are. */
  loading: string | null;
}

export const noteStart = (builds: string, { tries, loading }: Start) =>
  atomicJson(join(builds, "starting.json"), { tries, loading });

/** Record that this start ended as it should. */
export const clearStart = (builds: string) =>
  rm(join(builds, "starting.json"), { force: true });

export function noteEnded(builds: string, plugins: string[], error: string) {
  try {
    const note = { plugins, at: Date.now(), error };
    // oxlint-disable-next-line no-restricted-properties -- known: the server is ending, so an asynchronous write would not finish
    fs.writeFileSync(join(builds, "ended.json"), JSON.stringify(note));
  } catch {} // The error that ends the server is the one to print.
}

/** Find what broke the last run: writes the reasons into `plugins`, and returns
 * which to turn off and this start's `tries`. */
export async function afterCrash(builds: string, plugins: Map<string, Saved>) {
  const read = async <T>(name: string) => {
    try {
      return JSON.parse(await readFile(join(builds, name), "utf8")) as T | null;
    } catch {
      return null;
    }
  };
  const blocked = await read<{
    plugin?: string;
    plugins: string[];
    ms: number;
    at: number;
  }>("blocked.json");
  const ended =
    blocked && !blocked.plugin
      ? {
          plugins: blocked.plugins,
          at: blocked.at,
          error: `Recurse stopped responding for ${blocked.ms / 1000} seconds.`,
        }
      : await read<{ plugins: string[]; at: number; error: string }>(
          "ended.json",
        );
  const start = await read<Start>("starting.json");
  const twice = !blocked?.plugin && start !== null && start.tries >= 2;
  const disabled: string[] = [];
  const off = (name: string, error: string) => {
    const saved = plugins.get(name);
    if (!saved) return;
    saved.error = error;
    recordFailure(saved, saved.build ?? "unknown", "Server crash", error, {
      at: blocked?.at ?? ended?.at,
    });
    if (saved.build) disabled.push(name);
  };
  if (blocked?.plugin)
    off(
      blocked.plugin,
      `Recurse stopped responding for ${blocked.ms / 1000} seconds while this plugin was running, so it restarted with the plugin off.`,
    );
  if (twice)
    for (const [name, { build }] of plugins)
      if (
        build &&
        (blocked
          ? blocked.plugins.includes(name)
          : (start.loading ?? name) === name)
      )
        off(
          name,
          "Recurse stopped twice while starting with this plugin, so it is off.",
        );
  for (const [name, saved] of plugins)
    if (!twice && saved.build && ended?.plugins.includes(name)) {
      const again = ended.at - (saved.endedAt ?? 0) < 3_600_000;
      if (again) disabled.push(name);
      saved.error = masked(
        `Recurse stopped${again ? " twice within an hour" : ""} on an error it couldn't trace while this was on${again ? ", so it is off" : ""}: ${ended.error}`,
      );
      recordFailure(saved, saved.build, "Server crash", saved.error, {
        at: ended.at,
      });
      saved.endedAt = ended.at;
    }
  return {
    disabled,
    changed: Boolean(blocked || twice || ended),
    tries: start && !blocked?.plugin && !twice ? start.tries + 1 : 1,
  };
}

export async function clearNotes(builds: string) {
  for (const old of ["blocked.json", "ended.json", "starting.json"])
    await rm(join(builds, old), { force: true });
}
