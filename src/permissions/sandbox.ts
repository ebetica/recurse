// Folder and command policy for the local machine. The plugin supplies the command wrapper.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../config";
import type { PermissionSet } from "./sets";
import { realTarget } from "./folders";
import type { Points } from "../shared/extension_points/points";
import { Type as T } from "typebox";
import { point } from "../shared/extension_points";

const wrap = point("command.sandbox", "sandbox", {
  refuse: true,
  schema: T.Object({
    argv: T.Array(T.String(), { minItems: 1 }),
    env: T.Record(T.String(), T.String()),
    refusal: T.Function([], T.Unknown()),
  }),
  error: "The sandbox supplied no command.",
});

export const sandboxCommand: Points["command.sandbox"] = async (command) =>
  wrap(command);

export function sandboxOn(
  config: Pick<Config, "pluginSwitches" | "loadingPlugins">,
) {
  const { sandbox } = config.pluginSwitches();
  if (
    config.loadingPlugins ||
    (sandbox !== undefined && typeof sandbox !== "boolean")
  )
    throw new Error(
      "Cannot read the Sandbox switch in config/plugins.json. The command didn't run.",
    );
  return sandbox === true;
}

/** A folder allowed by name may have since been replaced by a symlink. */
export async function writableFolders(
  folders: string[],
  allowed: PermissionSet,
) {
  for (const folder of allowed.folders ?? [])
    if ((await realTarget(folder)) === folder) folders.push(folder);
  return folders;
}

/** Refuse a set with a limit that this computer can't keep. */
export async function checkLimits(
  config: Pick<Config, "pluginSwitches" | "paths" | "env">,
  { websites, memory, processes, cores }: PermissionSet,
): Promise<void> {
  if (!(websites || memory || processes || cores) || !sandboxOn(config)) return;
  const scratch = await mkdtemp(join(tmpdir(), "sandbox-check-"));
  try {
    await sandboxCommand({
      dataDir: config.paths.DATA_DIR,
      scratch,
      folders: [],
      websites,
      memory,
      processes,
      cores,
      env: config.env as Record<string, string>,
    });
  } catch (error) {
    throw Object.assign(new Error((error as Error).message), {
      name: "ValueError",
    });
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
