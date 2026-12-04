// Stage frontend builds; two renames publish only a successful current build.
// Failures/source changes keep the last good UI; restart restores killed-swap
// backups. One build per checkout at a time publishes one stamp for HEAD/dirty.
import {
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
} from "node:fs/promises";
import { join } from "node:path";
import * as buildStamp from "../build_stamp.cli";
import type { SourceState } from "../build_stamp.cli";
import { entrypointEnv, subprocessEnv } from "./environment";
export { entrypointEnv, subprocessEnv } from "./environment";
import { installRipgrep, managedDependencyRoot } from "../local_dependencies";
import { detail, logError, run, say, type RunResult } from "./system";
import { flockExclusive } from "../utils/flock";

/** Seconds scripts/bun.sh may take to download and unpack a Bun release. */
const BUN_DOWNLOAD_SECONDS = 600;

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/** The Bun a checkout runs on: the release its .bun-version pins, which its
 * scripts/bun.sh downloads and verifies on first use. This Bun serves when it
 * is that release or the checkout pins none (releases up to 0.7.1). */
export async function checkoutBun(codeDir: string): Promise<string> {
  const pinned = await readFile(join(codeDir, ".bun-version"), "utf8").then(
    (text) => text.trim(),
    () => null,
  );
  if (pinned === null || pinned === Bun.version) return process.execPath;
  const result = await run(
    [Bun.which("bash") ?? "bash", join(codeDir, "scripts/bun.sh")],
    {
      cwd: codeDir,
      env: entrypointEnv(),
      timeoutSeconds: BUN_DOWNLOAD_SECONDS,
      killDescendants: true,
    },
  );
  if (result.returncode !== 0)
    throw new Error(`could not install Bun ${pinned}: ${detail(result)}`);
  return result.stdout.trim();
}

/** Recover the previous frontend when a kill orphaned its backup name. */
async function restoreDistBackup(webDir: string, dist: string): Promise<void> {
  if (await exists(dist)) return;
  let names: string[];
  try {
    names = await readdir(webDir);
  } catch {
    return;
  }
  const backups: [number, string][] = [];
  for (const name of names) {
    if (!name.startsWith(".recurse-dist-backup-")) continue;
    try {
      const info = await stat(join(webDir, name), { bigint: true });
      backups.push([Number(info.mtimeNs), join(webDir, name)]);
    } catch {}
  }
  backups.sort((left, right) => right[0] - left[0]);
  if (backups[0]) await rename(backups[0][1], dist).catch(() => {});
}

/** Atomically replace the live frontend, rolling back on interruption. */
async function publishStagedFrontend(
  staging: string,
  dist: string,
  backup: string,
): Promise<void> {
  if (await exists(backup)) await rm(backup, { recursive: true, force: true });
  if (await exists(dist)) await rename(dist, backup);
  try {
    await rename(staging, dist);
  } catch (error) {
    if ((await exists(backup)) && !(await exists(dist)))
      await rename(backup, dist);
    throw error;
  }
  await rm(backup, { recursive: true, force: true }).catch(() => {});
}

interface BuildDeps {
  readonly run: typeof run;
  readonly bun: (codeDir: string) => Promise<string>;
}

const BUILD_DEPS: BuildDeps = { run, bun: checkoutBun };

class CommandFailed extends Error {
  override name = "CalledProcessError";
  constructor(readonly result: RunResult) {
    super(`command failed with return code ${result.returncode}`);
  }
}

async function check(
  deps: BuildDeps,
  argv: string[],
  cwd: string,
  timeoutSeconds?: number,
): Promise<void> {
  const result = await deps.run(argv, {
    cwd,
    env: subprocessEnv(),
    timeoutSeconds,
  });
  if (result.returncode !== 0) throw new CommandFailed(result);
}

/**
 * Build into staging, then publish only a complete, current frontend.
 * `beforePublish` validates that sources did not change during the build.
 */
export async function buildFrontend(
  codeDir: string,
  options: {
    force?: boolean;
    beforePublish?: () => Promise<boolean>;
    deps?: BuildDeps;
  } = {},
): Promise<boolean> {
  const deps = options.deps ?? BUILD_DEPS;
  const webDir = join(codeDir, "web");
  try {
    if (!(await stat(webDir)).isDirectory()) return true;
  } catch {
    return true;
  }
  const dist = join(webDir, "dist");
  await restoreDistBackup(webDir, dist);
  if (!options.force && buildStamp.matches(codeDir)) return true;
  const bun = await deps.bun(codeDir);
  say(
    `[supervisor] building frontend (${options.force ? "rebuild" : "initial"})…`,
  );
  let staging: string | null = null;
  const backup = join(webDir, `.recurse-dist-backup-${process.pid}`);
  try {
    staging = await mkdtemp(join(webDir, ".recurse-dist-"));
    // Invariant: installs have no deadline; a cold-cache install on NFS
    // can take well over 5 minutes.
    await check(
      deps,
      (await managedDependencyRoot(codeDir)) === null
        ? [bun, "install", "--frozen-lockfile"]
        : [bun, join(codeDir, "src/launcher/dependencies.ts")],
      codeDir,
    );
    await check(
      deps,
      [bun, "src/launcher/frontend_assets.ts", "--bundle", "--out", staging],
      codeDir,
      300,
    );
    // Invariant: checkouts older than `--bundle` only copy assets; never
    // publish a staged frontend without its bundle.
    if (!(await exists(join(staging, "app.js"))))
      throw new Error("frontend build wrote no app.js");
    if (options.beforePublish && !(await options.beforePublish())) {
      say(
        "[supervisor] sources changed during frontend build; " +
          "discarding staged output",
      );
      return false;
    }
    await publishStagedFrontend(staging, dist, backup);
    staging = null;
    say("[supervisor] frontend build complete");
    return true;
  } catch (error) {
    logError("supervisor_frontend_build_failed", error);
    const text =
      error instanceof CommandFailed
        ? detail(error.result)
        : (error instanceof Error ? error.message : String(error)).slice(-400);
    say(`[supervisor] frontend build failed (${text}); keeping existing dist`);
    return false;
  } finally {
    if (staging !== null)
      await rm(staging, { recursive: true, force: true }).catch(() => {});
  }
}

interface GenerationDeps {
  readonly run: typeof run;
  readonly buildFrontend: typeof buildFrontend;
  readonly matches: (root: string) => boolean;
  readonly sourceState: (root: string) => SourceState | null;
  readonly writeStamp: (root: string, expected: SourceState) => boolean;
}

const GENERATION_DEPS: GenerationDeps = {
  run,
  buildFrontend,
  matches: (root) => buildStamp.matches(root),
  sourceState: (root) => buildStamp.sourceState(root),
  writeStamp: (root, expected) => buildStamp.write(root, expected),
};

function sameState(left: SourceState | null, right: SourceState): boolean {
  return left !== null && left[0] === right[0] && left[1] === right[1];
}

/** Build every checkout-owned artifact and publish one generation stamp. */
export async function buildCurrentGeneration(
  codeDir: string,
  options: { managedReady?: boolean; deps?: GenerationDeps } = {},
): Promise<boolean> {
  const deps = options.deps ?? GENERATION_DEPS;
  if (deps.matches(codeDir)) return true;
  // Invariant: Instances serving other data directories from this checkout
  // build one at a time; a waiter reuses the stamp the holder published.
  const path = join(codeDir, ".recurse", "build.lock");
  let unlock: () => void;
  let lock;
  let waited = 0;
  const reportWait = async (outcome: string) =>
    say(
      `[supervisor] ${outcome} ${(waited / 1000).toFixed(1)}s for process ` +
        `${(await readFile(path, "utf8")).trim() || "?"} to build this checkout`,
    );
  try {
    await mkdir(join(codeDir, ".recurse"), { recursive: true });
    lock = await open(path, "a+", 0o600);
    unlock = await flockExclusive(lock.fd, path, {
      timeoutMs: 2_400_000,
      log: ({ waitMs }) => (waited = waitMs),
    });
    if (waited >= 1000) await reportWait("waited");
    await lock.truncate(0);
    await lock.write(String(process.pid));
  } catch (error) {
    if (waited > 0) await reportWait("gave up after waiting").catch(() => {});
    logError("supervisor_build_lock_failed", error);
    await lock?.close();
    return false;
  }
  try {
    return deps.matches(codeDir) || (await buildLocked(codeDir, options, deps));
  } finally {
    unlock();
    await lock.close();
  }
}

async function buildLocked(
  codeDir: string,
  options: { managedReady?: boolean },
  deps: GenerationDeps,
): Promise<boolean> {
  const generation = deps.sourceState(codeDir);
  if (generation === null) {
    say("[supervisor] cannot identify the checkout generation");
    return false;
  }
  // Every generation installs the ripgrep its scripts/ripgrep.sh pins, so a
  // moved pin is in place before the new server runs a message search.
  await installRipgrep(codeDir);
  if (!options.managedReady) {
    say("[supervisor] checking RTK…");
    let result: RunResult;
    try {
      result = await deps.run(
        [Bun.which("bash") ?? "/bin/bash", "./scripts/ensure-rtk.sh"],
        {
          cwd: codeDir,
          env: entrypointEnv(),
          timeoutSeconds: 900,
        },
      );
    } catch (error) {
      logError("supervisor_managed_build_failed", error);
      return false;
    }
    if (result.returncode !== 0) {
      say(`[supervisor] RTK check failed: ${detail(result)}`);
      return false;
    }
  }
  if (
    !(await deps.buildFrontend(codeDir, {
      force: true,
      beforePublish: async () =>
        sameState(deps.sourceState(codeDir), generation),
    }))
  )
    return false;
  if (!deps.writeStamp(codeDir, generation)) {
    say("[supervisor] could not publish the build stamp");
    return false;
  }
  return true;
}
