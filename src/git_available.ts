// Whether a working git is installed (`git --version` exits 0, which rules out
// macOS's stub), and the one "Install git to use <feature>." wording. A found
// git is cached; a missing one is re-probed after a minute, so installing git
// needs no restart. No server imports: the launcher and CLIs import it.

type Env = Readonly<Record<string, string | undefined>>;

const RECHECK_MISSING_MS = 60_000;
const probes = new Map<string, { git: string | null; at: number }>();

/** The feature name for a Git URL or local Git repository target. */
export const GIT_TARGET = "a Git repository target";

/** The only wording for a feature that needs git. */
export function gitMissing(feature: string): string {
  return `Install git to use ${feature}.`;
}

/** Thrown where a feature needs git and none is installed. */
export class GitMissing extends Error {
  constructor(feature: string) {
    super(gitMissing(feature));
    this.name = "GitMissing";
  }
}

function cached(path: string): string | null | undefined {
  const probe = probes.get(path);
  if (probe === undefined) return undefined;
  if (probe.git !== null) return probe.git;
  return Date.now() - probe.at < RECHECK_MISSING_MS ? null : undefined;
}

function remember(path: string, git: string | null): string | null {
  probes.set(path, { git, at: Date.now() });
  return git;
}

/** Absolute path of a working git on `env.PATH`, or null. */
export async function findGit(env: Env = process.env): Promise<string | null> {
  const path = env.PATH ?? "";
  const hit = cached(path);
  if (hit !== undefined) return hit;
  const git = Bun.which("git", { PATH: path });
  if (git === null) return remember(path, null);
  try {
    const proc = Bun.spawn([git, "--version"], {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
    return remember(path, (await proc.exited) === 0 ? git : null);
  } catch {
    return remember(path, null);
  }
}
