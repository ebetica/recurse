// Install Recurse's Artifact post-commit hook without replacing custom hooks.
import { Buffer } from "node:buffer";
import {
  constants,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { CHECKOUT_ROOT } from "recurse/files";
import { timed } from "recurse/utils";
import { decode, git } from "./git";
import {
  ArtifactConflict,
  ArtifactCorrupt,
  ArtifactError,
  ArtifactLimit,
  ArtifactNotFound,
  ID_RE,
  OWNER_RE,
  context,
  homeUnavailable,
  isMissing,
  localOnly,
  openRepository,
  ownedBytes,
  ownerRoot,
  replaceOnHome,
  withOwnerLock,
  writeFileAtomic,
  type ArtifactContext,
  type ArtifactHome,
  type ResolvedContext,
} from "./layout";

export function openRepositoryWithHook(
  ctx: ResolvedContext,
  ownerValue: string,
  idValue: string,
): Promise<string> {
  return timed("artifact_ensure", async () => {
    const repo = await openRepository(ctx, ownerValue, idValue);
    if (ctx.onHome) return repo;
    try {
      await timed("artifact_hook", () => installCommitHook(ctx, repo));
      return repo;
    } catch (error) {
      if (error instanceof ArtifactError) throw error;
      if (isMissing(error)) throw new ArtifactNotFound("artifact not found");
      throw new ArtifactCorrupt("artifact repository is invalid");
    }
  });
}

/** Refresh existing repositories once after the commit publisher moved. */
export async function migrateCommitHooks(
  value: ArtifactContext,
): Promise<void> {
  const ctx = context(value);
  localOnly(ctx, "Refreshing Artifact hooks");
  await mkdir(ctx.artifactsDir, { recursive: true });
  const marker = join(ctx.artifactsDir, ".commit-hooks-publish-commit-v1");
  try {
    await lstat(marker);
    return;
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
  for (const owner of await readdir(ctx.artifactsDir, {
    withFileTypes: true,
  })) {
    if (!owner.isDirectory() || !OWNER_RE.test(owner.name)) continue;
    const root = await ownerRoot(ctx, owner.name);
    for (const repo of await readdir(root, { withFileTypes: true })) {
      if (!repo.isDirectory() || !ID_RE.test(repo.name)) continue;
      try {
        await openRepositoryWithHook(ctx, owner.name, repo.name);
      } catch (error) {
        if (!(error instanceof ArtifactNotFound)) throw error;
      }
    }
  }
  await writeFileAtomic(ctx, marker, ownedBytes(Buffer.from("1\n")));
}

const MAX_HOOK_BYTES = 64 * 1024;
const UNSAFE_HOOK =
  "Artifact post-commit hook is not a small regular file; preserve it before enabling automatic publication";

/** A missing hook reads as ""; only small regular files are read, never via a symlink. */
async function readHook(path: string): Promise<string> {
  const handle = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  ).catch((error) => {
    if (isMissing(error)) return null;
    if (error?.code === "ELOOP") return undefined;
    throw error;
  });
  if (handle === null) return "";
  try {
    const info = await handle?.stat();
    if (!handle || !info?.isFile() || info.size > MAX_HOOK_BYTES)
      throw new ArtifactConflict(UNSAFE_HOOK);
    const buffer = new Uint8Array(MAX_HOOK_BYTES + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > MAX_HOOK_BYTES) throw new ArtifactConflict(UNSAFE_HOOK);
    return new TextDecoder().decode(buffer.subarray(0, bytesRead));
  } finally {
    await handle?.close();
  }
}

const HOOK_MARKER = "#!/bin/sh\n# Recurse Artifact: commit = publish.\n";

/** The post-commit hook: publish with `bun` and the install at `root`. */
export function commitHook(bun: string, root: string): string {
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  return `${HOOK_MARKER}if [ "$RECURSE_ARTIFACT_COMMIT" != 1 ]; then\n  exec ${quote(bun)} ${quote(join(root, "src/artifacts/publish_commit.ts"))} .\nfi\n`;
}

async function installCommitHook(
  ctx: ResolvedContext,
  repo: string,
): Promise<void> {
  const path = join(repo, ".git", "hooks", "post-commit");
  const hook = commitHook(process.execPath, CHECKOUT_ROOT);
  if ((await readHook(path)) === hook) return;
  await withOwnerLock(repo, async () => {
    const current = await readHook(path);
    if (current === hook) return;
    if (current && !current.startsWith(HOOK_MARKER))
      throw new ArtifactConflict(
        "Artifact post-commit hook already exists; preserve it before enabling automatic publication",
      );
    const configured = await git(
      ctx,
      repo,
      ["config", "--local", "--get", "core.hooksPath"],
      { check: false },
    );
    if (
      configured.returncode !== 0 ||
      decode(configured.stdout) !== ".git/hooks\n"
    )
      await git(ctx, repo, ["config", "core.hooksPath", ".git/hooks"]);
    await excludeInstalls(ctx, repo);
    await writeFileAtomic(
      ctx,
      path,
      ownedBytes(Buffer.from(hook)),
      undefined,
      0o700,
    );
  });
}

/** Installed packages are build input, never Artifact history. */
export async function excludeInstalls(
  ctx: ResolvedContext,
  repo: string,
): Promise<void> {
  const path = join(repo, ".git", "info", "exclude");
  const home = ctx.onHome;
  const text = home
    ? await readOnHome(home, path)
    : await readFile(path, "utf8").catch(() => "");
  if (text.split("\n").includes("node_modules/")) return;
  const next = `${text.replace(/\n?$/u, "\n")}node_modules/\n`;
  if (home) return replaceOnHome(home, path, new TextEncoder().encode(next));
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, next);
}

const EXCLUDE_MAX = 64 * 1024;

/** The exclude file on home; empty when missing, unavailable when home is. */
async function readOnHome(home: ArtifactHome, path: string): Promise<string> {
  const read = await home.load(path, EXCLUDE_MAX);
  if (read === "missing") return "";
  if (read === null) throw homeUnavailable(home);
  if (read.size > EXCLUDE_MAX)
    throw new ArtifactLimit("artifact exclude file is too large");
  return new TextDecoder().decode(read.bytes);
}
