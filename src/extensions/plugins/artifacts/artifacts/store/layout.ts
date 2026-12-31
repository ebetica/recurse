// Validate Artifact repository paths and keep bounded reads and atomic writes in one place.
import {
  gitMissing,
  flockExclusive,
  TreeLifecycleBusy,
  type RemoteFiles,
} from "recurse/files";
import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import { constants as fsConstants, type Stats } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  rename as renamePath,
  stat,
  unlink,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { timed } from "recurse/utils";

const GIT_TIMEOUT = 30;
const TITLE_MAX = 200;
const MAX_DEPTH = 16;

export const FULL_SHA_RE = /^[0-9a-f]{40}$/u;
export const OWNER_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u;
export const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,159}$/u;
const PYTHON_WHITESPACE =
  /[\u0009-\u000d\u001c-\u0020\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]/u;
const DIRECTORY = fsConstants.O_DIRECTORY ?? 0;
export const DIRECTORY_FLAGS = fsConstants.O_RDONLY | DIRECTORY;
export const MAX_MARKER_BYTES = 4 * 1024;

export interface ArtifactHome extends Pick<
  RemoteFiles,
  | "list"
  | "read"
  | "load"
  | "append"
  | "ensureDir"
  | "rename"
  | "remove"
  | "kind"
  | "connected"
  | "run"
> {
  readonly label: string;
  readonly dataDir: string | null;
  readonly install: { bun: string; root: string } | null;
}

export interface ArtifactContext {
  readonly artifactsDir: string;
  readonly trashDir: string;
  /** The remote default environment, when the repositories live there. */
  readonly home?: () => ArtifactHome | null;
  // Return one 32-character hexadecimal id; defaults to a cryptographic UUID.
  readonly ids?: () => string;
  /** Supply the UTC clock used for Git commit dates. */
  readonly now?: () => Date;
  // Shorten the Git deadline only; never extend it.
  readonly gitTimeoutMs?: number;
  // Permit legacy tree shapes for replay tests.
  readonly anyKind?: boolean;
  readonly checkMarkdown?: (bytes: ArrayLike<number>) => Promise<string | null>;
}

export type ResolvedContext = ArtifactContext & {
  ids: () => string;
  now: () => Date;
  gitTimeoutMs: number;
  /** Set when Git and files go through a remote home, never node:fs. */
  onHome?: ArtifactHome;
};
export type RecordValue = Record<string, unknown>;
type SystemError = Error & { code?: string; path?: string };
type FileBytes = Uint8Array<ArrayBuffer>;

export function ownedBytes(value: ArrayLike<number>): FileBytes {
  return Uint8Array.from(value);
}

/** Base class for safe, user-presentable artifact failures. */
export class ArtifactError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
  }
}
export class ArtifactNotFound extends ArtifactError {}
export class ArtifactConflict extends ArtifactError {}
export class ArtifactLimit extends ArtifactError {}
export class ArtifactInvalid extends ArtifactError {}
export class ArtifactCorrupt extends ArtifactError {}
/** Git was stopped or could not run, which says nothing about the repository. */
export class ArtifactGitStopped extends ArtifactCorrupt {}
/** File errors a broken repository causes; any other is the server's. */
const BROKEN_CODES = ["ENOENT", "ENOTDIR", "ELOOP", "ENAMETOOLONG"];
/** Whether the error says this one Artifact is broken, not Git or the server. */
export const isBrokenArtifact = (error: unknown): error is ArtifactError =>
  !(error instanceof ArtifactGitStopped) &&
  (error instanceof ArtifactCorrupt ||
    error instanceof ArtifactInvalid ||
    error instanceof ArtifactLimit) &&
  (error.cause === undefined ||
    BROKEN_CODES.includes(errorCode(error.cause) ?? ""));
/** No working git is installed; Artifacts are Git repositories. */
export class ArtifactGitMissing extends ArtifactError {
  constructor() {
    super(gitMissing("Artifacts"));
  }
}
/** The remote default environment holding the Artifacts is not answering. */
export class ArtifactUnavailable extends ArtifactError {}

export function homeUnavailable(home: { label: string }): ArtifactUnavailable {
  return new ArtifactUnavailable(
    `Artifacts are in the default environment ${home.label}, which is unavailable`,
  );
}

/** Move `path` on the remote home into its trash with a same-filesystem
 * rename; false when `path` was already gone. */
export async function retireOnHome(
  ctx: ResolvedContext,
  home: ArtifactHome,
  path: string,
): Promise<boolean> {
  if (!(await home.ensureDir(ctx.trashDir))) throw homeUnavailable(home);
  const into = join(ctx.trashDir, randomUUID().replaceAll("-", ""));
  if (await home.rename(path, into)) return true;
  if (!home.connected) throw homeUnavailable(home);
  const gone = await home.list(dirname(path), 1024);
  if (gone === null) throw homeUnavailable(home);
  if (gone.some((entry) => entry.name === basename(path)))
    throw new ArtifactCorrupt("artifact folder could not be retired");
  return false;
}

/** Write `bytes` to `path` on the remote home through a fresh temporary
 * file and a rename, so readers never see a partial file. */
export async function replaceOnHome(
  home: ArtifactHome,
  path: string,
  bytes: Uint8Array,
): Promise<void> {
  const temporary = join(dirname(path), `.${randomUUID()}.tmp`);
  if (
    !(await home.append(temporary, bytes, true)) ||
    !(await home.rename(temporary, path))
  ) {
    await home.remove(temporary);
    throw homeUnavailable(home);
  }
}

/** Refuse work not yet done through a remote home, rather than touch the
 * server's disk. */
export function localOnly(ctx: ResolvedContext, what: string): void {
  if (ctx.onHome)
    throw new ArtifactInvalid(
      `${what} is not supported yet while Artifacts are in the default environment ${ctx.onHome.label}`,
    );
}

/** An app failed to build; the message carries the end of Bun's output. */
export class ArtifactBuild extends ArtifactError {}

export function context(value: ArtifactContext): ResolvedContext {
  const gitTimeoutMs = value.gitTimeoutMs ?? GIT_TIMEOUT * 1000;
  if (
    !Number.isSafeInteger(gitTimeoutMs) ||
    gitTimeoutMs < 1 ||
    gitTimeoutMs > GIT_TIMEOUT * 1000
  ) {
    throw new ArtifactInvalid("invalid artifact Git timeout");
  }
  const resolved = {
    ...value,
    ids: value.ids ?? (() => randomUUID().replaceAll("-", "")),
    now: value.now ?? (() => new Date()),
    gitTimeoutMs,
  };
  const home = value.home?.() ?? null;
  if (home === null) return resolved;
  const data = home.dataDir;
  if (data === null) throw homeUnavailable(home);
  return {
    ...resolved,
    artifactsDir: join(data, "artifact_repos"),
    // The environment's minute sweep drains this folder in bounded batches.
    trashDir: join(dirname(data), ".trash"),
    onHome: home,
  };
}

export function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return undefined;
  }
  const code = (error as SystemError).code;
  return typeof code === "string" ? code : undefined;
}

export function isMissing(error: unknown): boolean {
  return errorCode(error) === "ENOENT";
}

export function isObject(value: unknown): value is RecordValue {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function pythonInt(value: number | null): number | null {
  return Number.isInteger(value) ? value : null;
}

function pythonStrip(value: string): string {
  const points = Array.from(value);
  let start = 0;
  let end = points.length;
  while (start < end && PYTHON_WHITESPACE.test(points[start]!)) start += 1;
  while (end > start && PYTHON_WHITESPACE.test(points[end - 1]!)) end -= 1;
  return points.slice(start, end).join("");
}

function pythonCasefold(value: string): string {
  return value.replaceAll("ı", "i").replaceAll("ſ", "s").toLowerCase();
}

export function normalizedOwner(value: string | null | undefined): string {
  const owner = String(value || "");
  if (!OWNER_RE.test(owner))
    throw new ArtifactInvalid("invalid artifact owner");
  return owner;
}

export function normalizedId(value: string): string {
  const id = String(value || "");
  if (!ID_RE.test(id) || id.startsWith(".") || id.includes("..")) {
    throw new ArtifactInvalid("invalid artifact id");
  }
  return id;
}

export function normalizedTitle(value: string): string {
  const title = pythonStrip(String(value || ""));
  if (
    !title ||
    Array.from(title).length > TITLE_MAX ||
    Array.from(title).some((char) => char.codePointAt(0)! < 32)
  ) {
    throw new ArtifactInvalid(
      `title must be 1-${TITLE_MAX} printable characters`,
    );
  }
  return title;
}

/** Normalize a displayable, non-hidden POSIX file path. */
export function safeRel(value: string): string {
  if (
    typeof value !== "string" ||
    !value ||
    value.includes("\0") ||
    value.includes("\\") ||
    Array.from(value).some((char) => char.codePointAt(0)! < 32)
  ) {
    throw new ArtifactInvalid("invalid artifact path");
  }
  const parts = value.split("/").filter((part) => part !== "" && part !== ".");
  if (
    value.startsWith("/") ||
    parts.some((part) => part === "..") ||
    parts.length > MAX_DEPTH ||
    Buffer.byteLength(value, "utf8") > 240
  ) {
    throw new ArtifactInvalid(
      parts.length > MAX_DEPTH || Buffer.byteLength(value, "utf8") > 240
        ? "artifact path is too deep"
        : "invalid artifact path",
    );
  }
  for (const part of parts) {
    if (part.startsWith(".") || pythonCasefold(part).startsWith(".git")) {
      throw new ArtifactInvalid("hidden and .git paths are not allowed");
    }
  }
  return parts.length ? parts.join("/") : ".";
}

async function regular(path: string, limit?: number): Promise<Stats> {
  let info;
  try {
    info = await lstat(path);
  } catch (error) {
    if (isMissing(error)) throw new ArtifactNotFound("artifact not found");
    throw new ArtifactInvalid("artifact file is unavailable", { cause: error });
  }
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) {
    throw new ArtifactInvalid("artifact file is unsafe");
  }
  if (limit !== undefined && info.size > limit) {
    throw new ArtifactLimit("artifact file is too large");
  }
  return info;
}

export function readFileBounded(path: string, limit: number): Promise<Buffer> {
  return timed("artifact_read_file", () => readStoredFile(path, limit));
}

async function readStoredFile(path: string, limit: number): Promise<Buffer> {
  const before = await regular(path, limit);
  let handle;
  try {
    handle = await open(path, fsConstants.O_RDONLY);
    const data = new Uint8Array(new ArrayBuffer(before.size));
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await handle.read(
        data,
        offset,
        data.length - offset,
        offset,
      );
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    return Buffer.from(
      offset === data.length ? data : data.subarray(0, offset),
    );
  } catch (error) {
    if (error instanceof ArtifactError) throw error;
    if (isMissing(error)) throw new ArtifactNotFound("artifact not found");
    throw new ArtifactInvalid("artifact file is unavailable", { cause: error });
  } finally {
    await handle?.close();
  }
}

async function ensureParent(path: string): Promise<void> {
  try {
    await mkdir(dirname(path), { mode: 0o700, recursive: true });
  } catch {
    throw new ArtifactCorrupt("artifact directory cannot be created");
  }
}

export async function writeFileAtomic(
  ctx: ResolvedContext,
  path: string,
  data: FileBytes,
  signal?: AbortSignal,
  mode?: number,
): Promise<void> {
  await ensureParent(path);
  try {
    await lstat(path);
    await regular(path);
  } catch (error) {
    if (!isMissing(error) && !(error instanceof ArtifactNotFound)) throw error;
  }
  const temp = join(dirname(path), `.${basename(path)}.${ctx.ids()}.tmp`);
  let handle;
  try {
    handle = await open(temp, "wx", mode ?? 0o666);
    await handle.writeFile(data);
    if (mode !== undefined) await handle.chmod(mode);
    await handle.sync();
    await handle.close();
    handle = undefined;
    signal?.throwIfAborted();
    await renamePath(temp, path);
    // Invariant: A best-effort parent-directory fsync follows the rename.
    try {
      const directory = await open(dirname(path), DIRECTORY_FLAGS);
      try {
        await directory.sync();
      } finally {
        await directory.close();
      }
    } catch {
      // Invariant: Directory durability is best effort; failure is ignored.
    }
  } catch (error) {
    await handle?.close().catch(() => undefined);
    await unlink(temp).catch(() => undefined);
    if (
      error instanceof ArtifactError ||
      (signal?.aborted && error === signal.reason)
    )
      throw error;
    throw new ArtifactCorrupt("artifact file cannot be written");
  }
}

export function ownerRoot(
  ctx: ResolvedContext,
  ownerValue: string,
  create = false,
): Promise<string> {
  return timed("artifact_owner_root", () =>
    resolveOwnerRoot(ctx, ownerValue, create),
  );
}

async function resolveOwnerRoot(
  ctx: ResolvedContext,
  ownerValue: string,
  create = false,
): Promise<string> {
  localOnly(ctx, "This Artifact operation");
  const owner = normalizedOwner(ownerValue);
  const root = join(ctx.artifactsDir, owner);
  if (create) {
    try {
      await mkdir(ctx.artifactsDir, { recursive: true, mode: 0o777 });
      await mkdir(root, { mode: 0o700, recursive: true });
    } catch {
      throw new ArtifactCorrupt("artifact owner root is invalid");
    }
  }
  let info;
  try {
    info = await lstat(root);
  } catch (error) {
    if (isMissing(error)) throw new ArtifactNotFound("artifact not found");
    throw new ArtifactCorrupt("artifact owner root is invalid", {
      cause: error,
    });
  }
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw new ArtifactCorrupt("artifact owner root is invalid");
  }
  return root;
}

/** Best-effort mutation stamp; malformed storage remains the pane's error. */
export async function revision(
  value: ArtifactContext,
  owner: string,
): Promise<string | null> {
  try {
    const ctx = context(value);
    if (ctx.onHome) {
      const read = await ctx.onHome.read(
        join(ctx.artifactsDir, normalizedOwner(owner), ".revision"),
        64,
      );
      return read === null ? null : Buffer.from(read.bytes).toString("utf8");
    }
    const root = await ownerRoot(ctx, owner);
    return (await readFileBounded(join(root, ".revision"), 64)).toString(
      "utf8",
    );
  } catch (error) {
    if (error instanceof ArtifactError) return null;
    throw error;
  }
}

export async function changed(
  ctx: ResolvedContext,
  owner: string,
): Promise<void> {
  if (ctx.onHome) {
    const path = join(ctx.artifactsDir, normalizedOwner(owner), ".revision");
    const stamp = new TextEncoder().encode(randomUUID());
    if (!(await ctx.onHome.append(path, stamp, true)))
      throw homeUnavailable(ctx.onHome);
    return;
  }
  await writeFileAtomic(
    { ...ctx, ids: () => randomUUID() },
    join(await ownerRoot(ctx, owner), ".revision"),
    ownedBytes(Buffer.from(randomUUID(), "utf8")),
  );
}

// Invariant: Published-ref updates and deletions hold this lock on the owner
// directory, so no publish lands between a deletion's version check and its
// rename, and none lands after its receipt.
export async function withOwnerLock<T>(
  root: string,
  work: () => Promise<T>,
): Promise<T> {
  const handle = await open(root, DIRECTORY_FLAGS | fsConstants.O_NOFOLLOW);
  try {
    let unlock: () => void;
    try {
      unlock = await flockExclusive(handle.fd, `${root}:artifact-refs`);
    } catch (error) {
      if (error instanceof TreeLifecycleBusy)
        throw new ArtifactConflict("artifact is busy; retry shortly");
      throw error;
    }
    try {
      return await work();
    } finally {
      unlock();
    }
  } finally {
    await handle.close();
  }
}

export function deletionReceiptName(artifactId: string): string {
  return `.deleted-${artifactId}.json`;
}

export async function readMarker(
  path: string,
  owner: string,
  artifactId: string,
): Promise<RecordValue | null> {
  try {
    await lstat(path);
  } catch (error) {
    if (isMissing(error)) return null;
    throw new ArtifactCorrupt("artifact deletion marker is unsafe", {
      cause: error,
    });
  }
  let text: string;
  try {
    text = (await readFileBounded(path, MAX_MARKER_BYTES)).toString("utf8");
  } catch (error) {
    throw new ArtifactCorrupt("artifact deletion marker is unsafe", {
      cause: error instanceof ArtifactError ? error.cause : error,
    });
  }
  return parseMarker(text, owner, artifactId);
}

/** The deletion receipt at `path` on the remote home; null when missing. */
export async function readMarkerOnHome(
  home: ArtifactHome,
  path: string,
  owner: string,
  artifactId: string,
): Promise<RecordValue | null> {
  const read = await home.load(path, MAX_MARKER_BYTES);
  if (read === "missing") return null;
  if (read === null) throw homeUnavailable(home);
  if (read.size > MAX_MARKER_BYTES)
    throw new ArtifactCorrupt("artifact deletion marker is unsafe");
  return parseMarker(
    Buffer.from(read.bytes).toString("utf8"),
    owner,
    artifactId,
  );
}

function parseMarker(
  text: string,
  owner: string,
  artifactId: string,
): RecordValue {
  let loaded: unknown;
  try {
    loaded = JSON.parse(text);
  } catch {
    throw new ArtifactCorrupt("artifact deletion marker is unsafe");
  }
  if (!isObject(loaded))
    throw new ArtifactCorrupt("artifact deletion marker is invalid");
  if (
    loaded.owner_agent_id !== owner ||
    loaded.id !== artifactId ||
    // An empty version: the Artifact was never published.
    typeof loaded.version !== "string" ||
    (loaded.version !== "" && !FULL_SHA_RE.test(loaded.version)) ||
    typeof loaded.deletion_id !== "string"
  ) {
    throw new ArtifactCorrupt("artifact deletion marker is invalid");
  }
  return loaded;
}

export async function openRepository(
  ctx: ResolvedContext,
  ownerValue: string,
  idValue: string,
): Promise<string> {
  const owner = normalizedOwner(ownerValue);
  const artifactId = normalizedId(idValue);
  if (ctx.onHome) {
    const repo = join(ctx.artifactsDir, owner, artifactId);
    const listed = await ctx.onHome.list(join(repo, ".git"), 1);
    if (listed === null) throw homeUnavailable(ctx.onHome);
    if (listed.length === 0) throw new ArtifactNotFound("artifact not found");
    return repo;
  }
  const root = await ownerRoot(ctx, owner);
  const marker = await readMarker(
    join(root, deletionReceiptName(artifactId)),
    owner,
    artifactId,
  );
  if (marker !== null) throw new ArtifactNotFound("artifact not found");
  const repo = join(root, artifactId);
  try {
    const repoInfo = await lstat(repo);
    if (repoInfo.isSymbolicLink() || !repoInfo.isDirectory()) {
      throw new ArtifactCorrupt("artifact repository is invalid");
    }
    await (await pinRepositoryGitDir(repo)).close();
    return repo;
  } catch (error) {
    if (error instanceof ArtifactError) throw error;
    if (isMissing(error)) throw new ArtifactNotFound("artifact not found");
    throw new ArtifactCorrupt("artifact repository is invalid", {
      cause: error,
    });
  }
}

/** Metadata files that would send Git to objects, refs or config elsewhere. */
const REDIRECTING_GIT_FILES = ["commondir", "objects/info/alternates"];

/**
 * Open the repo's own `.git` without following links; on Linux return the open
 * descriptor's /proc path so swapping `.git` after the check cannot redirect Git.
 */
export async function pinRepositoryGitDir(
  repo: string,
): Promise<{ path: string; close: () => Promise<void> }> {
  const handle = await open(
    join(repo, ".git"),
    fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW,
  );
  try {
    const procPath = `/proc/${process.pid}/fd/${handle.fd}`;
    const path = (await pathExists(procPath)) ? procPath : join(repo, ".git");
    for (const name of REDIRECTING_GIT_FILES) {
      const found = await lstat(join(path, name)).then(
        () => true,
        (error: unknown) => {
          if (isMissing(error)) return false;
          throw error;
        },
      );
      if (found) throw new ArtifactCorrupt("artifact repository is invalid");
    }
    return { path, close: () => handle.close() };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

export async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}
