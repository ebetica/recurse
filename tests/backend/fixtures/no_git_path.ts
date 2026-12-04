// A PATH directory with every command from the current PATH except git, so a
// subprocess sees a machine without git. `stub` adds a git that exits 1, as
// macOS's /usr/bin/git does before the Command Line Tools are installed.
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";

export function noGitPath(dir: string, stub = false): string {
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  const linked = new Set<string>();
  const dirs = [
    dirname(process.execPath),
    ...(process.env.PATH ?? "").split(":"),
  ];
  for (const source of dirs) {
    if (!source || !existsSync(source)) continue;
    for (const name of readdirSync(source)) {
      if (name.startsWith("git") || linked.has(name)) continue;
      linked.add(name);
      symlinkSync(join(source, name), join(bin, name));
    }
  }
  if (stub) {
    writeFileSync(join(bin, "git"), "#!/bin/sh\nexit 1\n");
    chmodSync(join(bin, "git"), 0o755);
  }
  if (!linked.has(basename(process.execPath)))
    symlinkSync(process.execPath, join(bin, basename(process.execPath)));
  return bin;
}
