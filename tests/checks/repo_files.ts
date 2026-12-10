// Every static stage lists repository files here: tracked files plus new
// untracked ones that .gitignore does not exclude, so a check run before
// `git add` still sees new files. Tracked files deleted from disk are skipped.
import { lstatSync } from "node:fs";

/** Paths matching git pathspecs, relative to the repository root. */
export function repoFiles(...specs: string[]): string[] {
  const listed = Bun.spawnSync([
    "git",
    "ls-files",
    "-z",
    "--cached",
    "--others",
    "--exclude-standard",
    "--",
    ...specs,
  ]);
  if (listed.exitCode !== 0) throw new Error(listed.stderr.toString());
  return [...new Set(listed.stdout.toString().split("\0"))].filter(
    (file) => file && lstatSync(file, { throwIfNoEntry: false }),
  );
}
