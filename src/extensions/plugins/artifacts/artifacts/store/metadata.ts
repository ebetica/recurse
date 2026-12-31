// Full and compact Artifact listings share one persisted metadata snapshot.
import { SLIDES_ENTRY, type ArtifactRecord } from "../../protocol";
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { lstat, readdir, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { timed, timingDetail, timingId } from "recurse/utils";
import { hasDeletionReceipt } from "./deletion";
import { codePointCompare, detectEntry, formatFor } from "./formats";
import {
  ArtifactCorrupt,
  ArtifactError,
  ArtifactInvalid,
  ArtifactNotFound,
  ID_RE,
  MAX_MARKER_BYTES,
  OWNER_RE,
  context,
  homeUnavailable,
  isBrokenArtifact,
  isMissing,
  isObject,
  normalizedId,
  normalizedOwner,
  normalizedTitle,
  openRepository,
  ownedBytes,
  readFileBounded,
  writeFileAtomic,
  type ArtifactContext,
  type RecordValue,
  type ResolvedContext,
} from "./layout";
import {
  GIT_REF,
  commitDate,
  head,
  oldestVersionDate,
  published,
  repoTitle,
  resolveVersion,
  tree,
} from "./refs";

/** How many Artifacts a list has unless it asks for another number. */
const LIST_PAGE = 100;
const HOME_ORDER_MAX_BYTES = 4 * 1024 * 1024;

/** Names of folders in `dir` on the remote home matching `re`, sorted. */
async function homeDirectories(
  ctx: ResolvedContext,
  dir: string,
  re: RegExp,
): Promise<string[]> {
  const listed = await ctx.onHome!.list(dir, Infinity);
  if (listed === null) throw homeUnavailable(ctx.onHome!);
  return listed
    .filter((entry) => entry.kind === "directory" && re.test(entry.name))
    .map((entry) => entry.name)
    .sort(codePointCompare);
}

type Located = { owner: string; id: string };

/** Newest first by the time of each repository's published ref; without that file, by its packed refs, or else its creation. Runs no Git. */
async function byPublicationTime(
  ctx: ResolvedContext,
  items: Located[],
): Promise<Located[]> {
  const dated = await Promise.all(
    items.map(async (item) => {
      const gitDir = join(ctx.artifactsDir, item.owner, item.id, ".git");
      let time = 0;
      for (const file of [GIT_REF, "packed-refs", "HEAD"]) {
        const found = await stat(join(gitDir, file)).catch(() => null);
        if (found === null) continue;
        time = found.mtimeMs;
        break;
      }
      return { item, time };
    }),
  );
  return dated.sort((a, b) => b.time - a.time).map(({ item }) => item);
}

/** byPublicationTime on the remote home, in one command there. */
async function byPublicationTimeOnHome(
  ctx: ResolvedContext,
  owner: string | null,
  items: Located[],
): Promise<Located[]> {
  const home = ctx.onHome!;
  const waiting = new Map(
    items.map((item) => [`${item.owner}/${item.id}`, item]),
  );
  if (items.length === 0) return items;
  const script = `cd "$1" || exit
owner=$2
set -- $(for dir in ${owner === null ? "*" : '"$owner"'}/*/.git; do
  for file in ${GIT_REF} packed-refs HEAD; do
    [ -e "$dir/$file" ] && echo "$dir/$file" && break
  done
done)
[ $# -eq 0 ] || ls -dt -- "$@"`;
  const ran = await home.run(
    ["sh", "-c", script, "sh", ctx.artifactsDir, owner ?? ""],
    {},
    HOME_ORDER_MAX_BYTES,
    15_000,
  );
  if (ran === null) throw homeUnavailable(home);
  if (ran === "over" || (ran.code !== 0 && ran.stdout.length === 0))
    console.warn(
      `Artifacts on ${home.label} are listed unsorted: ${ran === "over" ? "too much output" : `exit ${ran.code} ${Buffer.from(ran.stderr).toString("utf8").slice(0, 200)}`}`,
    );
  const sorted: Located[] = [];
  if (ran !== "over")
    for (const line of Buffer.from(ran.stdout).toString("utf8").split("\n")) {
      const key = line.split("/", 2).join("/");
      const item = waiting.get(key);
      if (item === undefined) continue;
      waiting.delete(key);
      sorted.push(item);
    }
  return [...sorted, ...waiting.values()];
}

const warned = new Set<string>();

/** Whether a listing goes on without this Artifact; a broken one is logged once. */
function leftOut(error: unknown, owner: string, id: string): boolean {
  if (error instanceof ArtifactNotFound) return true;
  if (!isBrokenArtifact(error)) return false;
  const key = `${owner}/${id}`;
  if (!warned.has(key))
    console.warn(`Artifact ${key} left out of lists: ${error.message}`);
  warned.add(key);
  return true;
}

/** A checksum per repository of the files its metadata comes from, in one command on the remote home. */
async function stampsOnHome(
  ctx: ResolvedContext,
  items: Located[],
): Promise<Map<string, string>> {
  const home = ctx.onHome!;
  const paths = items.flatMap(({ owner, id }) =>
    ["config", "HEAD", "packed-refs", "refs/heads", GIT_REF].map((file) =>
      join(ctx.artifactsDir, owner, id, ".git", file),
    ),
  );
  const ran = await home.run(
    ["find", ...paths, "-type", "f", "-exec", "cksum", "{}", "+"],
    {},
    HOME_ORDER_MAX_BYTES,
    15_000,
  );
  if (ran === null) throw homeUnavailable(home);
  const stamps = new Map<string, string>();
  if (ran === "over") return stamps;
  for (const line of Buffer.from(ran.stdout).toString("utf8").split("\n")) {
    const at = line.indexOf(`${ctx.artifactsDir}/`);
    if (at < 0) continue;
    const repo = line.slice(at, line.indexOf("/.git/", at));
    stamps.set(repo, `${stamps.get(repo) ?? ""}${line}\n`);
  }
  return stamps;
}

/** info() on the remote home, kept until the repository's checksum changes. */
async function infoOnHome(
  ctx: ResolvedContext,
  { owner, id }: Located,
  stamp: string | undefined,
): Promise<ArtifactRecord> {
  const cacheKey = `${ctx.onHome!.label}\0${join(ctx.artifactsDir, owner, id)}`;
  const known = infoCache.get(cacheKey);
  if (stamp !== undefined && known?.key === stamp) return known.value;
  const repo = await openRepository(ctx, owner, id);
  const item = await info(ctx, owner, id, repo);
  if (stamp !== undefined)
    remember(cacheKey, {
      identity: "",
      key: stamp,
      value: Promise.resolve(item),
      holder: "",
    });
  return item;
}

async function info(
  ctx: ResolvedContext,
  owner: string,
  artifactId: string,
  repo: string,
  knownCreatedAt = "",
  pinned?: { version: string; title?: string },
): Promise<ArtifactRecord> {
  const current = pinned
    ? await resolveVersion(ctx, repo, pinned.version)
    : await published(ctx, repo, false);
  const sha = current ?? (await head(ctx, repo));
  const status = current ? "ready" : "draft";
  let createdAt = "";
  let updatedAt = "";
  let entry: string | null = null;
  if (sha !== null) {
    const rows = await tree(ctx, repo, sha);
    entry = detectEntry(rows);
    updatedAt = await commitDate(ctx, repo, sha);
    createdAt = pinned
      ? updatedAt
      : knownCreatedAt || (await oldestVersionDate(ctx, repo)) || updatedAt;
  }
  return {
    schema: 1,
    id: artifactId,
    owner,
    owner_agent_id: owner,
    title: pinned?.title ?? (await repoTitle(ctx, repo, artifactId)),
    format: entry ? formatFor(entry) : "file",
    ...(entry === SLIDES_ENTRY ? { kind: "slides" as const } : {}),
    status,
    entry,
    filename: entry ? basename(entry) : "",
    created_at: createdAt,
    updated_at: updatedAt,
    version: current,
    current_version: current,
    repo_path: pinned ? "" : repo,
  };
}

const INFO_CACHE_MAX = 10_000;
type InfoCacheEntry = {
  identity: string;
  key: string;
  value: Promise<ArtifactRecord>;
  holder: string;
};
const infoCache = new Map<string, InfoCacheEntry>();

function remember(repo: string, entry: InfoCacheEntry): void {
  infoCache.delete(repo);
  infoCache.set(repo, entry);
  if (infoCache.size > INFO_CACHE_MAX)
    infoCache.delete(infoCache.keys().next().value!);
}

async function refStamp(path: string): Promise<string> {
  try {
    const value = await stat(path);
    return `${value.size}:${value.mtimeMs}`;
  } catch (error) {
    if (isMissing(error)) return "missing";
    throw error;
  }
}

async function contentStamp(
  path: string,
  limit: number,
): Promise<string | null> {
  try {
    return createHash("sha256")
      .update(ownedBytes(await readFileBounded(path, limit)))
      .digest("hex");
  } catch (error) {
    if (error instanceof ArtifactNotFound) return "missing";
    if (isBrokenArtifact(error)) return null;
    throw error;
  }
}

/** Portable ref/config contents validate metadata without spawning Git. */
export async function cachedInfo(
  ctx: ResolvedContext,
  owner: string,
  artifactId: string,
  repo: string,
  pinned?: { version: string; title?: string },
): Promise<ArtifactRecord> {
  if (pinned) return info(ctx, owner, artifactId, repo, "", pinned);
  if (ctx.onHome) return info(ctx, owner, artifactId, repo);
  const gitDir = join(repo, ".git");
  const directory = await stat(gitDir);
  const identity = `${directory.dev}:${directory.ino}`;
  // Invariant: HEAD may name any branch, including nested names; check its tip.
  const headText = (
    await readFileBounded(join(gitDir, "HEAD"), MAX_MARKER_BYTES)
  )
    .toString("utf8")
    .trim();
  const headRef = headText.startsWith("ref: ") ? headText.slice(5) : "HEAD";
  if (
    headRef !== "HEAD" &&
    (!headRef.startsWith("refs/") ||
      headRef.includes("\\") ||
      headRef.includes("\0") ||
      headRef.split("/").some((part) => !part || part === "." || part === ".."))
  ) {
    throw new ArtifactCorrupt("artifact HEAD ref is invalid");
  }
  const [headStamp, publishedStamp, config, packedStamp] = await Promise.all([
    contentStamp(join(gitDir, headRef), MAX_MARKER_BYTES),
    contentStamp(join(gitDir, GIT_REF), MAX_MARKER_BYTES),
    contentStamp(join(gitDir, "config"), 64 * 1024),
    refStamp(join(gitDir, "packed-refs")),
  ]);
  if (headStamp === null || publishedStamp === null || config === null)
    return info(ctx, owner, artifactId, repo);
  const snapshotKey = JSON.stringify([
    headText,
    headStamp,
    publishedStamp,
    config,
    packedStamp,
  ]);
  const key = JSON.stringify([identity, snapshotKey]);
  const previous = infoCache.get(repo);
  if (previous?.key === key) {
    timingDetail("artifact_cache_holder", previous.holder);
    return { ...(await timed("artifact_cache_wait", () => previous.value)) };
  }
  const value = (async () => {
    const snapshot = join(gitDir, "recurse-info.json");
    let savedValue: ArtifactRecord | null = null;
    try {
      const saved: unknown = JSON.parse(
        (await readFileBounded(snapshot, 64 * 1024)).toString("utf8"),
      );
      if (
        isObject(saved) &&
        isObject(saved.value) &&
        saved.value.owner === owner &&
        saved.value.id === artifactId
      ) {
        // Spec: the snapshot holds a record info() wrote for this repo.
        savedValue = {
          ...(saved.value as unknown as ArtifactRecord),
          repo_path: repo,
        };
        if (saved.key === snapshotKey && saved.config === config)
          return savedValue;
      }
    } catch (error) {
      if (!(error instanceof ArtifactNotFound))
        console.warn(
          "Artifact metadata cache could not be read; refreshing",
          repo,
        );
    }
    const old = previous?.identity === identity ? await previous.value : null;
    const result = await info(
      ctx,
      owner,
      artifactId,
      repo,
      String(old?.created_at ?? savedValue?.created_at ?? ""),
    );
    try {
      await writeFileAtomic(
        ctx,
        snapshot,
        ownedBytes(
          Buffer.from(
            JSON.stringify({ key: snapshotKey, config, value: result }),
          ),
        ),
      );
    } catch {
      console.warn("Artifact metadata cache could not be written", repo);
    }
    return result;
  })();
  const entry = { identity, key, value, holder: timingId() ?? "background" };
  remember(repo, entry);
  try {
    return { ...(await value) };
  } catch (error) {
    if (infoCache.get(repo) === entry) infoCache.delete(repo);
    throw error;
  }
}

/** Native listings need titles and paths, not publication refs or history. */
async function compactInfo(
  ctx: ResolvedContext,
  owner: string,
  artifactId: string,
  repo: string,
): Promise<CompactArtifact> {
  const config = await contentStamp(join(repo, ".git", "config"), 64 * 1024);
  const snapshot = join(repo, ".git", "recurse-info.json");
  let saved: RecordValue = {};
  let title: string | null = null;
  try {
    const loaded: unknown = JSON.parse(
      (await readFileBounded(snapshot, 64 * 1024)).toString("utf8"),
    );
    if (isObject(loaded)) saved = loaded;
    const cached = saved.titleSnapshot;
    if (
      config !== null &&
      isObject(cached) &&
      cached.owner === owner &&
      cached.id === artifactId &&
      cached.config === config &&
      typeof cached.title === "string"
    ) {
      title = normalizedTitle(cached.title);
    } else if (
      config !== null &&
      isObject(saved.value) &&
      saved.value.owner === owner &&
      saved.value.id === artifactId &&
      typeof saved.value.title === "string" &&
      saved.config === config
    ) {
      title = normalizedTitle(saved.value.title);
    }
  } catch {
    // Invariant: Invalid/missing metadata only costs a bounded title lookup.
  }
  if (title === null) {
    title = await repoTitle(ctx, repo, artifactId);
    if (config !== null) {
      try {
        await writeFileAtomic(
          ctx,
          snapshot,
          ownedBytes(
            Buffer.from(
              JSON.stringify({
                ...saved,
                titleSnapshot: { owner, id: artifactId, config, title },
              }),
            ),
          ),
        );
      } catch {
        console.warn("Artifact title cache could not be written", repo);
      }
    }
  }
  return { id: artifactId, owner, title, repo_path: repo };
}

export async function resolveOwner(
  value: ArtifactContext,
  idValue: string,
): Promise<string> {
  const ctx = context(value);
  const artifactId = normalizedId(idValue);
  if (ctx.onHome) {
    for (const name of await homeDirectories(ctx, ctx.artifactsDir, OWNER_RE)) {
      try {
        await openRepository(ctx, name, artifactId);
        return name;
      } catch (error) {
        if (!(error instanceof ArtifactNotFound)) throw error;
      }
    }
    throw new ArtifactNotFound("artifact not found");
  }
  let rootInfo;
  try {
    rootInfo = await stat(ctx.artifactsDir);
  } catch (error) {
    if (isMissing(error)) throw new ArtifactNotFound("artifact not found");
    throw error;
  }
  if (!rootInfo.isDirectory()) {
    throw new ArtifactNotFound("artifact not found");
  }
  for (const name of await readdir(ctx.artifactsDir)) {
    if (!OWNER_RE.test(name)) continue;
    const candidate = join(ctx.artifactsDir, name);
    try {
      const ownerInfo = await lstat(candidate);
      if (!ownerInfo.isDirectory() || ownerInfo.isSymbolicLink()) continue;
      const repo = join(candidate, artifactId);
      const repoInfo = await stat(repo);
      if (!repoInfo.isDirectory()) continue;
      await openRepository(ctx, name, artifactId);
      return name;
    } catch (error) {
      if (error instanceof ArtifactError) throw error;
      if (isMissing(error)) continue;
      throw error;
    }
  }
  throw new ArtifactNotFound("artifact not found");
}

const HOLDER_CACHE_MAX = 256;
const HOLDER_MISS_MS = 60_000;
const holders = new Map<string, { holder: string; until: number }>();

/** Names of folders in `dir` matching `re`, wherever the repositories live. */
async function directories(
  ctx: ResolvedContext,
  dir: string,
  re: RegExp,
): Promise<string[]> {
  if (ctx.onHome) return homeDirectories(ctx, dir, re);
  const entries = await readdir(dir, { withFileTypes: true }).catch(
    (error: unknown) => {
      if (isMissing(error)) return [];
      throw error;
    },
  );
  return entries
    .filter((entry) => entry.isDirectory() && re.test(entry.name))
    .map((entry) => entry.name)
    .sort(codePointCompare);
}

/** Newest first. Versions are dated to the second; the published ref's file time orders ties. */
export async function newestFirst(
  value: ArtifactContext,
  rows: ArtifactRecord[],
): Promise<ArtifactRecord[]> {
  const remote = context(value).onHome;
  const dated = await Promise.all(
    rows.map(async (row) => {
      const ref = remote
        ? null
        : await stat(join(row.repo_path, ".git", GIT_REF)).catch(() => null);
      return {
        row,
        updated: Date.parse(row.updated_at) || 0,
        published: ref?.mtimeMs ?? 0,
      };
    }),
  );
  return dated
    .sort((a, b) => b.updated - a.updated || b.published - a.published)
    .map(({ row }) => row);
}

/** Whose folder has the Artifact, or else its deletion receipt; null when nobody's does. */
async function findHolder(
  ctx: ResolvedContext,
  idValue: string,
): Promise<string | null> {
  let deletedFrom: string | null = null;
  for (const owner of await directories(ctx, ctx.artifactsDir, OWNER_RE)) {
    try {
      await openRepository(ctx, owner, idValue);
      return owner;
    } catch (error) {
      if (!(error instanceof ArtifactNotFound)) throw error;
    }
    if (deletedFrom === null && (await hasDeletionReceipt(ctx, owner, idValue)))
      deletedFrom = owner;
  }
  return deletedFrom;
}

/** The agent whose folder holds the Artifact, or its deletion receipt: `named` when it does, else the one that made it. Answers `named` when no agent has it. */
export async function holderOf(
  value: ArtifactContext,
  named: string,
  idValue: string,
): Promise<string> {
  const ctx = context(value);
  const key = JSON.stringify([
    ctx.onHome?.label,
    ctx.artifactsDir,
    named,
    idValue,
  ]);
  // An Artifact never changes folders, and every caller opens the folder itself.
  const known = holders.get(key);
  if (known && Date.now() < known.until) return known.holder;
  let holder: string | null = named;
  try {
    await openRepository(ctx, named, idValue);
  } catch (error) {
    if (!(error instanceof ArtifactError)) throw error;
    if (!(error instanceof ArtifactNotFound)) return named;
    holder = await findHolder(ctx, idValue);
  }
  holders.delete(key);
  holders.set(key, {
    holder: holder ?? named,
    until: holder === null ? Date.now() + HOLDER_MISS_MS : Infinity,
  });
  if (holders.size > HOLDER_CACHE_MAX)
    holders.delete(holders.keys().next().value!);
  return holder ?? named;
}

type CompactArtifact = Pick<
  ArtifactRecord,
  "id" | "owner" | "title" | "repo_path"
>;
type ListedArtifact = ArtifactRecord | CompactArtifact;

type ListOptions = {
  status?: string | null;
  limit?: number;
  compact?: boolean;
  /** Lists only these agents' Artifacts. */
  include?: (owner: string) => boolean;
  /** Starts after this Artifact, the last one of an earlier list. */
  after?: string;
};
type Listing<T> = {
  artifacts: T[];
  /** How many the limit left out, found without reading them. */
  more: number;
  /** How many of those read are broken. */
  unreadable: number;
};

/** The most recently published, up to `limit`: full records, or only id, owner, title and path when `compact`. */
export async function listArtifacts(
  value: ArtifactContext,
  ownerValue: string | null,
  options?: ListOptions & { compact?: false },
): Promise<Listing<ArtifactRecord>>;
export async function listArtifacts(
  value: ArtifactContext,
  ownerValue: string | null,
  options: ListOptions,
): Promise<Listing<ListedArtifact>>;
export async function listArtifacts(
  value: ArtifactContext,
  ownerValue: string | null,
  options: ListOptions = {},
): Promise<Listing<ListedArtifact>> {
  const ctx = context(value);
  const owner = ownerValue === null ? null : normalizedOwner(ownerValue);
  const limit = options.limit ?? LIST_PAGE;
  const status = options.status ?? null;
  if (!Number.isInteger(limit) || limit < 1) {
    throw new ArtifactInvalid("invalid artifact list limit");
  }
  if (status !== null && status !== "draft" && status !== "ready") {
    throw new ArtifactInvalid("invalid artifact status filter");
  }
  const found: Located[] = [];
  for (const selected of owner === null
    ? await directories(ctx, ctx.artifactsDir, OWNER_RE)
    : [owner]) {
    if (options.include?.(selected) === false) continue;
    const root = join(ctx.artifactsDir, selected);
    for (const id of await timed("artifact_scan", () =>
      directories(ctx, root, ID_RE),
    ))
      found.push({ owner: selected, id });
  }
  let ordered = await timed("artifact_order", () =>
    ctx.onHome
      ? byPublicationTimeOnHome(ctx, owner, found)
      : byPublicationTime(ctx, found),
  );
  if (options.after !== undefined) {
    const at = ordered.findIndex(({ id }) => id === options.after);
    if (at < 0) throw new ArtifactNotFound("artifact not found");
    ordered = ordered.slice(at + 1);
  }
  const rows: ListedArtifact[] = [];
  let unreadable = 0;
  let next = 0;
  while (next < ordered.length && rows.length < limit) {
    const batch = ordered.slice(
      next,
      next + Math.min(LIST_PAGE, limit - rows.length),
    );
    next += batch.length;
    const stamps = ctx.onHome ? await stampsOnHome(ctx, batch) : null;
    for (const place of batch) {
      const { owner: selected, id } = place;
      try {
        const item = await timed(
          "artifact_metadata",
          async (): Promise<ListedArtifact> => {
            if (stamps)
              return infoOnHome(
                ctx,
                place,
                stamps.get(join(ctx.artifactsDir, selected, id)),
              );
            const repo = await openRepository(ctx, selected, id);
            return options.compact && status === null
              ? compactInfo(ctx, selected, id, repo)
              : cachedInfo(ctx, selected, id, repo);
          },
        );
        if (status !== null && (item as ArtifactRecord).status !== status)
          continue;
        rows.push(
          options.compact
            ? {
                id: item.id,
                owner: item.owner,
                title: item.title,
                repo_path: item.repo_path,
              }
            : item,
        );
      } catch (error) {
        if (!leftOut(error, selected, id)) throw error;
        if (
          !(error instanceof ArtifactNotFound) ||
          !(await hasDeletionReceipt(ctx, selected, id))
        )
          unreadable++;
      }
    }
  }
  return { artifacts: rows, more: ordered.length - next, unreadable };
}
