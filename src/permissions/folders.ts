// An agent's own folders, and whether a path is in some folders. The
// check stops accidents, not a process that swaps in a link during a write.
import { readlink, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
} from "node:path";

/** The arguments naming where each file tool writes: path, environment. */
export const WRITE_TARGETS: Readonly<Record<string, [string, string]>> = {
  write: ["path", "environment"],
  edit: ["path", "environment"],
  copy: ["to", "toEnvironment"],
};

interface FolderPaths {
  DATA_DIR: string;
  WORKTREES: string;
  ARTIFACTS_DIR: string;
  AGENT_TEMP_INSTANCE_DIR: string;
}

/** Whether `path` is `folder` or below it, by name alone. */
export function within(folder: string, path: string): boolean {
  const rel = relative(folder, path);
  return rel === "" || (rel.split("/")[0] !== ".." && !isAbsolute(rel));
}

/** `path` with every link in it followed, also a link to nothing yet. */
export async function realTarget(path: string): Promise<string> {
  let head = path;
  let tail = "";
  for (let links = 0; ; ) {
    try {
      return join(await realpath(head), tail);
    } catch {
      const link = await readlink(head).catch(() => null);
      if (link !== null && ++links <= 40) {
        head = resolve(await realTarget(dirname(head)), link);
        continue;
      }
      if (link !== null || dirname(head) === head) return path;
      tail = join(basename(head), tail);
      head = dirname(head);
    }
  }
}

/** Whether `path` is in one of `folders`, by where both really are. */
export async function inFolders(
  folders: readonly string[],
  path: string,
): Promise<boolean> {
  const target = await realTarget(path);
  for (const folder of folders)
    if (within(await realTarget(folder), target)) return true;
  return false;
}

/** The agent's own folders, which it may write to without asking. */
export function agentFolders(
  paths: FolderPaths,
  conv: Record<string, unknown>,
): string[] {
  const memories = join(paths.DATA_DIR, "memories");
  return [
    ...(typeof conv.workdir === "string" && conv.workdir ? [conv.workdir] : []),
    paths.WORKTREES,
    paths.ARTIFACTS_DIR,
    paths.AGENT_TEMP_INSTANCE_DIR,
    tmpdir(),
    "/tmp",
    join(memories, "agents", String(conv.id)),
    join(memories, "trees"),
    join(memories, "global"),
  ];
}
