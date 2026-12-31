// Artifact Git commands run asynchronously with bounded output and deadlines.
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { slowSpan, timed } from "recurse/utils";
import * as startupMetrics from "recurse/utils";
import { findGit, CHECKOUT_ROOT } from "recurse/files";
import {
  ArtifactCorrupt,
  ArtifactGitMissing,
  ArtifactGitStopped,
  ArtifactError,
  ArtifactLimit,
  FULL_SHA_RE,
  errorCode,
  homeUnavailable,
  pinRepositoryGitDir,
  type ArtifactHome,
  type ResolvedContext,
} from "./layout";

export const GIT_OUTPUT_MAX = 2 * 1024 * 1024;
export const GIT_NAME = "recurse-artifacts";
export const GIT_EMAIL = "recurse-artifacts@localhost";
export type GitResult = {
  readonly returncode: number;
  readonly stdout: Uint8Array;
  readonly stderr: Uint8Array;
};

function gitDate(ctx: ResolvedContext): string {
  return ctx
    .now()
    .toISOString()
    .replace(/\.\d{3}Z$/u, "Z");
}

function gitEnv(ctx: ResolvedContext): Record<string, string> {
  const date = gitDate(ctx);
  return {
    PATH: "/usr/bin:/bin",
    HOME: "/nonexistent",
    LANG: "C",
    LC_ALL: "C",
    TZ: "UTC",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_NOGLOBAL: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_ATTR_NOSYSTEM: "1",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ALLOW_PROTOCOL: "file",
    GIT_AUTHOR_NAME: GIT_NAME,
    GIT_AUTHOR_EMAIL: GIT_EMAIL,
    GIT_COMMITTER_NAME: GIT_NAME,
    GIT_COMMITTER_EMAIL: GIT_EMAIL,
    GIT_AUTHOR_DATE: date,
    GIT_COMMITTER_DATE: date,
  };
}

// Invariant: never the server PATH (agent-writable); a remote home uses its own.
const SYSTEM_GIT_DIRS = [
  "/usr/bin",
  "/bin",
  "/usr/local/bin",
  "/opt/homebrew/bin",
];
let gitDirs: readonly string[] = SYSTEM_GIT_DIRS;

/** Test seam: search `dirs` instead of the system directories. */
export function searchArtifactGitIn(dirs: readonly string[] = SYSTEM_GIT_DIRS) {
  gitDirs = dirs;
}

function inside(path: string, root: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (!rel.startsWith("..") && !rel.startsWith("/"));
}

/** First working git in gitDirs whose real path is outside checkout/data. */
async function artifactGit(ctx: ResolvedContext): Promise<string | null> {
  const refused = await Promise.all(
    [CHECKOUT_ROOT, dirname(ctx.artifactsDir)].map((root) =>
      realpath(root).catch(() => resolve(root)),
    ),
  );
  for (const dir of gitDirs) {
    const real = await realpath(join(dir, "git")).catch(() => null);
    if (real === null || refused.some((root) => inside(real, root))) continue;
    if ((await findGit({ PATH: dir })) !== null) return real;
  }
  return null;
}

function killProcessGroup(
  pid: number,
  signal: "SIGKILL" | "SIGTERM" = "SIGKILL",
): void {
  try {
    // Invariant: Bun's detached child is the group leader. A negative pid kills
    // Git and any helper it started, not just the immediate Git process.
    process.kill(-pid, signal);
  } catch (error) {
    if (errorCode(error) !== "ESRCH") return;
  }
}

async function readBounded(
  stream: ReadableStream<Uint8Array>,
  limit: number,
  onLimit: () => void,
): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (length + value.byteLength > limit) {
        onLimit();
        throw new ArtifactLimit("artifact Git output exceeds the limit");
      }
      chunks.push(value);
      length += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  const output = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

export async function spawnGit(
  ctx: ResolvedContext,
  argv: readonly string[],
  limit = GIT_OUTPUT_MAX,
  env: Readonly<Record<string, string>> = {},
  input?: string,
): Promise<GitResult> {
  const controller = new AbortController();
  let timedOut = false;
  let tooLarge = false;
  const bin = await artifactGit(ctx);
  if (bin === null) throw new ArtifactGitMissing();
  startupMetrics.count("artifact_git_subprocesses");
  const child = slowSpan("artifact_git_spawn", undefined, () =>
    Bun.spawn([bin, ...argv], {
      cwd: "/",
      env: { ...gitEnv(ctx), ...env },
      stdin: input === undefined ? "ignore" : new TextEncoder().encode(input),
      stdout: "pipe",
      stderr: "pipe",
      detached: true,
      signal: controller.signal,
    }),
  );
  let cleanup: Promise<void> | undefined;
  const timer = setTimeout(() => {
    timedOut = true;
    // Let Git release its locks before killing any stragglers.
    killProcessGroup(child.pid, "SIGTERM");
    cleanup = Bun.sleep(250).then(() => killProcessGroup(child.pid));
  }, ctx.gitTimeoutMs);
  const cancel = () => {
    tooLarge = true;
    controller.abort();
    killProcessGroup(child.pid);
  };
  try {
    const stdout = child.stdout;
    const stderr = child.stderr;
    if (!stdout || !stderr)
      throw new ArtifactCorrupt("artifact Git operation failed");
    const [out, err, returncode] = await Promise.all([
      readBounded(stdout, limit, cancel),
      readBounded(stderr, limit, cancel),
      child.exited,
    ]);
    if (timedOut)
      throw new ArtifactGitStopped("artifact Git operation timed out");
    if (child.signalCode)
      throw new ArtifactGitStopped("artifact Git operation was killed");
    return { returncode, stdout: out, stderr: err };
  } catch (error) {
    if (!timedOut) {
      killProcessGroup(child.pid);
      controller.abort();
    }
    try {
      await child.exited;
    } catch {
      // Invariant: The bounded runner's public errors do not depend on the
      // child status.
    }
    if (error instanceof ArtifactError) throw error;
    if (timedOut)
      throw new ArtifactGitStopped("artifact Git operation timed out");
    if (tooLarge)
      throw new ArtifactLimit("artifact Git output exceeds the limit");
    throw new ArtifactGitStopped("artifact Git operation failed");
  } finally {
    clearTimeout(timer);
    await cleanup;
    // Invariant: A Git command that leaves a descendant behind is not allowed
    // to leak it.
    if (child.exitCode === null) killProcessGroup(child.pid);
  }
}

export function decode(bytes: Uint8Array): string {
  // Invariant: Python UTF-8 decoding preserves a leading U+FEFF instead of
  // stripping it.
  return new TextDecoder("utf-8", { fatal: false, ignoreBOM: true }).decode(
    bytes,
  );
}

export function decodeStrict(bytes: Uint8Array): string {
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
    bytes,
  );
}

/** For failures whose public error drops what Git said. */
export function logGitFailure(args: readonly string[], result: GitResult) {
  const stderr = decode(result.stderr);
  // A held index lock is a concurrent edit, reported to the user as such.
  if (stderr.includes("index.lock")) return;
  console.error("artifact_git_failed", {
    command: args.find((arg) => !arg.startsWith("-")),
    code: result.returncode,
    stderr: stderr.slice(0, 300),
  });
}

export function git(...args: Parameters<typeof runGit>): Promise<GitResult> {
  return timed("artifact_git", () => runGit(...args));
}

/** Config keys `git init`, Recurse and everyday remotes write; none run commands. */
const SAFE_CONFIG_KEY = new RegExp(
  "^(?:" +
    [
      "core\\.(?:repositoryformatversion|filemode|bare|logallrefupdates|hookspath|ignorecase|precomposeunicode|symlinks|autocrlf|safecrlf|eol)",
      "extensions\\.objectformat",
      "user\\.(?:name|email)",
      "recurse\\.[a-z0-9-]+",
      "init\\.defaultbranch",
      "(?:advice|color)\\.[a-z0-9.-]+",
      "gc\\.auto",
      "pull\\.(?:rebase|ff)",
      "push\\.(?:default|autosetupremote)",
      "fetch\\.prune",
      "branch\\..+\\.(?:remote|merge|rebase|pushremote)",
      "remote\\..+\\.(?:url|pushurl|fetch|prune|tagopt)",
    ].join("|") +
    ")$",
  "u",
);
const CONFIG_SECTION = /^\[([A-Za-z0-9-]+)(?: "([^"\\]*)")?\]$/u;
const CONFIG_ENTRY = /^([A-Za-z][A-Za-z0-9-]*)\s*(?:=.*)?$/u;
const CONFIG_MAX = 1024 * 1024;
const COMMAND_OVERRIDES = [
  "core.hooksPath=/dev/null",
  "core.fsmonitor=false",
  "core.sshCommand=false",
  "core.askPass=false",
  "core.editor=false",
  "core.attributesFile=/dev/null",
  "commit.gpgSign=false",
];

/**
 * Refuse repository config that could make server Git run a command (filter or
 * diff drivers, includes, ...): plain lines, allowlisted keys, no continuations.
 */
async function checkRepositoryConfig(path: string): Promise<void> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  let text: string;
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > CONFIG_MAX)
      throw new ArtifactCorrupt("artifact repository config is unsafe");
    text = await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
  let section: string | undefined;
  const unsafe = (detail: string) =>
    new ArtifactCorrupt(
      `artifact repository config is unsafe: ${detail} in .git/config; remove it`,
    );
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    // Invariant: Git joins a line ending in a backslash with the next one,
    // which this line-by-line check would read differently.
    if (line.endsWith("\\")) throw unsafe("a line continuation");
    if (line === "" || line.startsWith("#") || line.startsWith(";")) continue;
    const header = CONFIG_SECTION.exec(line);
    if (header) {
      section =
        header[2] === undefined
          ? header[1]!.toLowerCase()
          : `${header[1]!.toLowerCase()}.${header[2]}`;
      continue;
    }
    const entry = CONFIG_ENTRY.exec(line);
    if (!entry || section === undefined)
      throw unsafe(`the line ${JSON.stringify(line.slice(0, 80))}`);
    const key = `${section}.${entry[1]!.toLowerCase()}`;
    if (!SAFE_CONFIG_KEY.test(key)) throw unsafe(`the key ${key}`);
  }
}

type GitOptions = {
  check?: boolean;
  input?: string;
  limit?: number;
  env?: Readonly<Record<string, string>>;
  /** On a remote home only: run the repository's post-commit hook. */
  hooks?: boolean;
};

async function runGit(
  ctx: ResolvedContext,
  repo: string,
  args: readonly string[],
  options: GitOptions = {},
): Promise<GitResult> {
  const result = ctx.onHome
    ? await runOnHome(ctx, ctx.onHome, repo, args, options)
    : await runLocal(ctx, repo, args, options);
  if ((options.check ?? true) && result.returncode !== 0) {
    logGitFailure(args, result);
    throw new ArtifactCorrupt("artifact Git operation failed");
  }
  return result;
}

const HOME_GIT_MS = 15_000;
const HOME_HOOK_MS = 120_000;
const HOME_CACHE_BYTES = 32 * 1024 * 1024;
const homeCache = new Map<string, Uint8Array>();
let homeCacheBytes = 0;

/** Trees of a commit and blobs, named by full object id, never change. */
function immutable(args: readonly string[]): boolean {
  const [a, b, c, d, e] = args;
  return (
    (args.length === 3 &&
      a === "cat-file" &&
      b === "blob" &&
      FULL_SHA_RE.test(c!)) ||
    (args.length === 5 &&
      a === "ls-tree" &&
      b === "-r" &&
      c === "-z" &&
      d === "--full-tree" &&
      FULL_SHA_RE.test(e!))
  );
}

/** Git on the remote home, with fixed argv and no shell; immutable objects
 * are cached here by home environment, repository and object id. */
async function runOnHome(
  ctx: ResolvedContext,
  home: ArtifactHome,
  repo: string,
  args: readonly string[],
  options: GitOptions,
): Promise<GitResult> {
  const key = immutable(args)
    ? `${home.label}\0${repo}\0${args.join("\0")}`
    : null;
  const cached = key === null ? undefined : homeCache.get(key);
  if (key !== null && cached !== undefined) {
    homeCache.delete(key);
    homeCache.set(key, cached);
    return { returncode: 0, stdout: cached, stderr: new Uint8Array() };
  }
  const env: Record<string, string> = {
    ...gitEnv(ctx),
    GIT_CEILING_DIRECTORIES: dirname(repo),
    ...options.env,
  };
  delete env.PATH;
  const overrides = options.hooks
    ? COMMAND_OVERRIDES.filter(
        (setting) => !setting.startsWith("core.hooksPath"),
      )
    : COMMAND_OVERRIDES;
  const ran = await home.run(
    [
      "git",
      "-C",
      repo,
      ...overrides.flatMap((setting) => ["-c", setting]),
      "--no-pager",
      ...args,
    ],
    env,
    options.limit ?? GIT_OUTPUT_MAX,
    options.hooks ? HOME_HOOK_MS : Math.min(ctx.gitTimeoutMs, HOME_GIT_MS),
    options.input,
  );
  if (ran === null) throw homeUnavailable(home);
  if (ran === "over")
    throw new ArtifactLimit("artifact Git output exceeds the limit");
  if (
    key !== null &&
    ran.code === 0 &&
    ran.stdout.length <= HOME_CACHE_BYTES / 4
  ) {
    homeCache.set(key, ran.stdout);
    homeCacheBytes += ran.stdout.length;
    for (const [old, bytes] of homeCache) {
      if (homeCacheBytes <= HOME_CACHE_BYTES) break;
      homeCache.delete(old);
      homeCacheBytes -= bytes.length;
    }
  }
  return { returncode: ran.code, stdout: ran.stdout, stderr: ran.stderr };
}

async function runLocal(
  ctx: ResolvedContext,
  repo: string,
  args: readonly string[],
  options: GitOptions,
): Promise<GitResult> {
  let gitDir: Awaited<ReturnType<typeof pinRepositoryGitDir>>;
  try {
    const info = await lstat(repo);
    if (!info.isDirectory() || info.isSymbolicLink()) {
      throw new ArtifactCorrupt("artifact repository is unavailable");
    }
    gitDir = await pinRepositoryGitDir(repo);
    try {
      await checkRepositoryConfig(join(gitDir.path, "config"));
    } catch (error) {
      await gitDir.close();
      throw error;
    }
  } catch (error) {
    if (error instanceof ArtifactError) throw error;
    throw new ArtifactCorrupt("artifact repository is unavailable", {
      cause: error,
    });
  }
  let result: GitResult;
  try {
    result = await timed(`artifact_git_${args[0]!.replaceAll("-", "_")}`, () =>
      spawnGit(
        ctx,
        [
          "-C",
          repo,
          `--git-dir=${gitDir.path}`,
          `--work-tree=${repo}`,
          // Invariant: Hooks and command keys live in the agent-writable
          // checkout; these win over it (agent commits still run the hook).
          ...COMMAND_OVERRIDES.flatMap((setting) => ["-c", setting]),
          "--no-pager",
          ...args,
        ],
        options.limit ?? GIT_OUTPUT_MAX,
        options.env,
        options.input,
      ),
    );
  } catch (error) {
    if (error instanceof ArtifactError) throw error;
    throw new ArtifactGitStopped("artifact Git operation failed");
  } finally {
    await gitDir.close();
  }
  return result;
}
