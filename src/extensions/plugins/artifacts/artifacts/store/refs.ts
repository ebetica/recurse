// Artifact versions are immutable refs; publication updates its ref by compare-and-set.
import { Buffer } from "node:buffer";
import { chmod, lstat, mkdir, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import * as startupMetrics from "recurse/utils";
import {
  GIT_EMAIL,
  GIT_NAME,
  GIT_OUTPUT_MAX,
  decode,
  decodeStrict,
  git,
  logGitFailure,
  spawnGit,
  type GitResult,
} from "./git";
import {
  ArtifactConflict,
  ArtifactCorrupt,
  ArtifactGitMissing,
  ArtifactInvalid,
  ArtifactLimit,
  ArtifactNotFound,
  FULL_SHA_RE,
  deletionReceiptName,
  pathExists,
  openRepository,
  withOwnerLock,
  normalizedTitle,
  safeRel,
  type ResolvedContext,
} from "./layout";

export const GIT_REF = "refs/recurse/published";
const GIT_VERSIONS = "refs/recurse/versions/";
/** refs/recurse/builds/<version> names the built app page blob of a version. */
export const GIT_BUILDS = "refs/recurse/builds/";
const CREATE_REF_ATTEMPTS = 20;
const GIT_TREE_MAX = 4 * 1024 * 1024;
export const HISTORY_MAX = 100;
const MAX_ENTRIES = 10_000;
const NULL_SHA = "0".repeat(40);
export const TITLE_CONFIG_KEY = "recurse.title";
export type TreeRow = readonly [name: string, sha: string, mode: string];

export async function initRepo(
  ctx: ResolvedContext,
  repo: string,
): Promise<void> {
  try {
    await mkdir(repo, { mode: 0o700, recursive: true });
  } catch {
    throw new ArtifactCorrupt("artifact repository could not be created");
  }
  let result: GitResult;
  try {
    result = await spawnGit(ctx, ["init", "--quiet", repo]);
  } catch (error) {
    if (error instanceof ArtifactGitMissing) throw error;
    console.error("artifact_git_failed", { command: "init", error });
    throw new ArtifactCorrupt("artifact repository could not be created");
  }
  if (result.returncode !== 0) {
    logGitFailure(["init"], result);
    throw new ArtifactCorrupt("artifact repository could not be created");
  }
  for (const [key, value] of [
    ["user.name", GIT_NAME],
    ["user.email", GIT_EMAIL],
    ["core.logAllRefUpdates", "true"],
  ] as const) {
    await git(ctx, repo, ["config", key, value]);
  }
  await chmod(repo, 0o700);
}

export async function head(
  ctx: ResolvedContext,
  repo: string,
): Promise<string | null> {
  const result = await git(ctx, repo, ["rev-parse", "--verify", "HEAD"], {
    check: false,
  });
  const value = decode(result.stdout).trim();
  if (result.returncode !== 0 || !FULL_SHA_RE.test(value)) return null;
  return value;
}

export async function published(
  ctx: ResolvedContext,
  repo: string,
  required = true,
): Promise<string | null> {
  try {
    if (!ctx.onHome && !(await stat(join(repo, ".git"))).isDirectory())
      throw new Error("not a Git directory");
  } catch {
    if (required)
      throw new ArtifactCorrupt("artifact repository has no Git metadata");
    return null;
  }
  const result = await git(
    ctx,
    repo,
    ["rev-parse", "--verify", `${GIT_REF}^{commit}`],
    { check: false },
  );
  const value = decode(result.stdout).trim();
  if (result.returncode !== 0) {
    if (required)
      throw new ArtifactCorrupt("artifact has no published version");
    return null;
  }
  if (!FULL_SHA_RE.test(value))
    throw new ArtifactCorrupt("artifact published ref is invalid");
  return value;
}

export async function commit(
  ctx: ResolvedContext,
  repo: string,
  message: string,
): Promise<string | null> {
  const status = await git(
    ctx,
    repo,
    ["status", "--porcelain=v1", "--untracked-files=all"],
    { limit: GIT_TREE_MAX },
  );
  if (!status.stdout.byteLength) return head(ctx, repo);
  try {
    await git(ctx, repo, ["add", "--all"]);
    const result = await git(ctx, repo, ["commit", "--quiet", "-m", message], {
      check: false,
      env: { RECURSE_ARTIFACT_COMMIT: "1" },
    });
    if (result.returncode !== 0) {
      if (decode(result.stderr).includes("index.lock")) {
        throw new ArtifactConflict(
          "artifact is being modified; refresh and retry",
        );
      }
      logGitFailure(["commit"], result);
      throw new ArtifactCorrupt("artifact workspace commit failed");
    }
  } catch (error) {
    if (error instanceof ArtifactCorrupt) {
      try {
        await lstat(join(repo, ".git", "index.lock"));
        throw new ArtifactConflict(
          "artifact is being modified; refresh and retry",
        );
      } catch (inner) {
        if (inner instanceof ArtifactConflict) throw inner;
      }
    }
    throw error;
  }
  return head(ctx, repo);
}

export async function tree(
  ctx: ResolvedContext,
  repo: string,
  sha: string,
  maxBytes?: number,
): Promise<TreeRow[]> {
  const result = await git(
    ctx,
    repo,
    [
      "ls-tree",
      "-r",
      "-z",
      "--full-tree",
      ...(maxBytes === undefined ? [] : ["-l"]),
      sha,
    ],
    { limit: GIT_TREE_MAX },
  );
  const rows: TreeRow[] = [];
  let bytes = 0;
  let output: string;
  try {
    output = decodeStrict(result.stdout);
  } catch {
    throw new ArtifactCorrupt("artifact Git tree is invalid");
  }
  for (const record of output.split("\0")) {
    if (!record) continue;
    const separator = record.indexOf("\t");
    if (separator < 0)
      throw new ArtifactCorrupt("artifact Git tree is invalid");
    const headText = record.slice(0, separator);
    const name = record.slice(separator + 1);
    const [mode, kind, shaValue, size] = headText.split(/ +/u);
    if (
      !mode ||
      !kind ||
      !shaValue ||
      !["100644", "100755"].includes(mode) ||
      kind !== "blob" ||
      !FULL_SHA_RE.test(shaValue)
    ) {
      throw new ArtifactInvalid(
        "artifact tree contains a symlink or submodule",
      );
    }
    if (maxBytes !== undefined) {
      bytes += Number(size);
      if (!Number.isSafeInteger(bytes) || bytes > maxBytes)
        throw new ArtifactLimit(
          `Adding images would exceed the ${maxBytes / 1024 ** 2} MiB Doc limit`,
        );
    }
    if (name !== ".artifact.json") safeRel(name);
    rows.push([name, shaValue, mode]);
    if (rows.length > MAX_ENTRIES)
      throw new ArtifactLimit("artifact contains too many files");
  }
  return rows;
}

// Invariant: at most MAX_BLOB_READS blob buffers; a release hands its slot on.
const MAX_BLOB_READS = 4;
let blobReads = 0;
const blobWaiters: (() => void)[] = [];

export async function blob(
  ctx: ResolvedContext,
  repo: string,
  sha: string,
  limit: number,
): Promise<Buffer> {
  const queued = performance.now();
  if (blobReads < MAX_BLOB_READS) blobReads++;
  else await new Promise<void>((resolve) => blobWaiters.push(resolve));
  const waitMs = performance.now() - queued;
  if (waitMs >= 5) console.error("artifact_blob_wait", { repo, waitMs });
  try {
    const result = await git(ctx, repo, ["cat-file", "blob", sha], {
      limit: limit + 1,
    });
    if (result.stdout.byteLength > limit)
      throw new ArtifactLimit("artifact file is too large");
    return Buffer.from(result.stdout);
  } finally {
    const next = blobWaiters.shift();
    if (next) next();
    else blobReads--;
  }
}

export async function resolveVersion(
  ctx: ResolvedContext,
  repo: string,
  version: string,
): Promise<string> {
  if (typeof version !== "string" || !FULL_SHA_RE.test(version)) {
    throw new ArtifactInvalid("version must be a full immutable SHA");
  }
  const result = await git(
    ctx,
    repo,
    ["rev-parse", "--verify", `${GIT_VERSIONS}${version}^{commit}`],
    { check: false },
  );
  if (result.returncode !== 0 || decode(result.stdout).trim() !== version) {
    throw new ArtifactInvalid("unknown artifact version");
  }
  return version;
}

export function expectVersion(
  actual: string | null,
  expected: string | null | undefined,
): void {
  if (expected === null || expected === undefined) return;
  // "" expects an Artifact that was never published.
  if (expected === "" && actual === null) return;
  if (
    expected !== "" &&
    (typeof expected !== "string" || !FULL_SHA_RE.test(expected))
  ) {
    throw new ArtifactInvalid("expected version must be a full immutable SHA");
  }
  if (actual !== expected) {
    throw new ArtifactConflict(
      "artifact changed; refresh and retry with the current version",
    );
  }
}

// Create an immutable ref; a race refusal succeeds if the ref appears
// after a brief bounded retry while the other publisher finishes.
export async function createRef(
  ctx: ResolvedContext,
  repo: string,
  ref: string,
  sha: string,
  recorded: () => Promise<boolean>,
): Promise<boolean> {
  for (let attempt = 0; attempt < CREATE_REF_ATTEMPTS; attempt += 1) {
    if (attempt) await Bun.sleep(50);
    const created = await git(
      ctx,
      repo,
      ["update-ref", "--no-deref", ref, sha, NULL_SHA],
      { check: false },
    );
    if (created.returncode === 0 || (await recorded())) return true;
  }
  return false;
}

export async function isAncestor(
  ctx: ResolvedContext,
  repo: string,
  older: string,
  newer: string,
): Promise<boolean> {
  const result = await git(
    ctx,
    repo,
    ["merge-base", "--is-ancestor", older, newer],
    { check: false },
  );
  if (result.returncode === 1) return false;
  if (result.returncode !== 0)
    throw new ArtifactCorrupt("cannot compare artifact versions");
  return true;
}

export async function publishRef(
  ctx: ResolvedContext,
  repo: string,
  sha: string,
  expected?: string | null,
  options: {
    requireHead?: boolean;
    forwardOnly?: boolean;
    afterPublish?: () => Promise<void>;
  } = {},
): Promise<string> {
  const root = dirname(repo);
  // A deleted repository on the remote home was renamed into its trash, so
  // Git there finds no repository and the ref never moves.
  if (ctx.onHome) {
    await openRepository(ctx, basename(root), basename(repo));
    return moveRef(ctx, repo, sha, expected, options);
  }
  return withOwnerLock(root, async () => {
    if (await pathExists(join(root, deletionReceiptName(basename(repo)))))
      throw new ArtifactNotFound("artifact not found");
    const published = await moveRef(ctx, repo, sha, expected, options);
    await options.afterPublish?.();
    return published;
  });
}

async function moveRef(
  ctx: ResolvedContext,
  repo: string,
  sha: string,
  expected: string | null | undefined,
  {
    requireHead,
    forwardOnly,
  }: { requireHead?: boolean; forwardOnly?: boolean },
): Promise<string> {
  const old = await published(ctx, repo, false);
  if (expected !== undefined) expectVersion(old, expected);
  if (old === sha && !forwardOnly && !requireHead) return sha;
  let target = sha;
  if (forwardOnly && old && old !== sha) {
    if (await isAncestor(ctx, repo, sha, old)) target = old;
    else if (!(await isAncestor(ctx, repo, old, sha)))
      throw new ArtifactConflict("Doc history has diverged");
  }
  const versionRef = `${GIT_VERSIONS}${sha}`;
  const recorded = () =>
    git(ctx, repo, ["rev-parse", "--verify", `${versionRef}^{commit}`], {
      check: false,
    }).then((result) => result.returncode === 0);
  // Git resolves symbolic HEAD while locking both HEAD and its branch;
  // a detached HEAD is locked directly. Never dereference publication refs.
  const input = [
    "start",
    ...(requireHead ? [`verify HEAD ${sha}`] : []),
    ...((await recorded())
      ? []
      : ["option no-deref", `create ${versionRef} ${sha}`]),
    "option no-deref",
    target === old
      ? `verify ${GIT_REF} ${old}`
      : `update ${GIT_REF} ${target} ${old ?? NULL_SHA}`,
    "prepare",
    "commit",
    "",
  ].join("\n");
  const result = await git(ctx, repo, ["update-ref", "--stdin"], {
    check: false,
    input,
  });
  if (result.returncode !== 0) {
    throw new ArtifactConflict(
      "artifact changed; refresh and retry with the current version",
    );
  }
  return target;
}

// Git runs with TZ=UTC. Git 2.55 prints that zero offset as "Z" in strict ISO
// dates and Git 2.39 as "+00:00"; always report "+00:00".
function isoStrictDate(date: string): string {
  return date.endsWith("Z") ? `${date.slice(0, -1)}+00:00` : date;
}

export async function commitDate(
  ctx: ResolvedContext,
  repo: string,
  sha: string,
): Promise<string> {
  const result = await git(
    ctx,
    repo,
    ["show", "-s", "--no-ext-diff", "--no-textconv", "--format=%cI", sha],
    {
      check: false,
    },
  );
  return result.returncode === 0
    ? isoStrictDate(decode(result.stdout).trim())
    : "";
}

export async function oldestVersionDate(
  ctx: ResolvedContext,
  repo: string,
): Promise<string> {
  startupMetrics.count("artifact_history_lookups");
  const result = await git(
    ctx,
    repo,
    [
      "for-each-ref",
      "--sort=creatordate",
      "--count=1",
      "--format=%(creatordate:iso-strict)",
      GIT_VERSIONS,
    ],
    { check: false },
  );
  return result.returncode === 0
    ? isoStrictDate(decode(result.stdout).trim())
    : "";
}

export async function repoTitle(
  ctx: ResolvedContext,
  repo: string,
  artifactId: string,
): Promise<string> {
  const result = await git(ctx, repo, ["config", "--get", TITLE_CONFIG_KEY], {
    check: false,
  });
  const value = decode(result.stdout);
  try {
    return normalizedTitle(value);
  } catch {
    return artifactId;
  }
}

export async function versionMetadata(
  ctx: ResolvedContext,
  repo: string,
  current: string,
): Promise<Record<string, readonly [string, string, boolean]>> {
  const metadata: Record<string, readonly [string, string, boolean]> = {};
  async function load(ref: string) {
    const result = await git(
      ctx,
      repo,
      [
        "for-each-ref",
        "--format=%(refname)%00%(committerdate:iso-strict)%00%(subject)%00%(trailers:key=Recurse-Edit-Key,valueonly)%00%(parent)%00",
        "--sort=-creatordate",
        `--count=${HISTORY_MAX}`,
        ref,
      ],
      { limit: GIT_OUTPUT_MAX },
    );
    const fields = decode(result.stdout).split("\0");
    for (let index = 0; index < fields.length - 4; index += 5) {
      const version = fields[index]!.trim().split("/").at(-1) ?? "";
      if (FULL_SHA_RE.test(version)) {
        metadata[version] = [
          isoStrictDate(fields[index + 1]!),
          fields[index + 2]!,
          Boolean(fields[index + 3]!.trim()) ||
            (fields[index + 2] === "Merge Doc edit" &&
              fields[index + 4]!.includes(" ")),
        ];
      }
    }
  }
  await load(GIT_VERSIONS);
  if (!metadata[current]) await load(GIT_VERSIONS + current);
  return metadata;
}
