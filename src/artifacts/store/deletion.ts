// Write the receipt before displacing a repository; startup resumes unfinished deletions.
import type { ArtifactDeletion } from "../../shared/artifact_records";
import { Buffer } from "node:buffer";
import {
  lstat,
  readdir,
  rename as renamePath,
  stat,
  unlink,
} from "node:fs/promises";
import { join } from "node:path";
import { retirePath } from "../../utils/trash-sweep";
import {
  ArtifactConflict,
  ArtifactCorrupt,
  ArtifactError,
  ArtifactNotFound,
  ID_RE,
  OWNER_RE,
  changed,
  context,
  homeUnavailable,
  localOnly,
  deletionReceiptName,
  isMissing,
  normalizedId,
  normalizedOwner,
  ownedBytes,
  ownerRoot,
  pathExists,
  readMarker,
  readMarkerOnHome,
  replaceOnHome,
  retireOnHome,
  withOwnerLock,
  writeFileAtomic,
  type ArtifactContext,
  type ArtifactHome,
  type ResolvedContext,
  type RecordValue,
} from "./layout";
import { expectVersion, published, repoTitle } from "./refs";

const MAX_LISTED = 10_000;

function deletionResult(
  value: RecordValue,
  already: boolean,
): ArtifactDeletion {
  // Spec: parseMarker and the written receipt keep id, owner_agent_id,
  // version and deletion_id strings.
  return {
    id: value.id as string,
    owner_agent_id: value.owner_agent_id as string,
    title: value.title,
    version: value.version as string,
    deletion_id: value.deletion_id as string,
    deleted: true,
    already_deleted: already,
    notification_pending: Boolean(value.notification_pending ?? true),
  };
}

export async function deleteArtifact(
  value: ArtifactContext,
  ownerValue: string,
  idValue: string,
  expected: string,
  signal?: AbortSignal,
): Promise<ArtifactDeletion> {
  signal?.throwIfAborted();
  const ctx = context(value);
  const owner = normalizedOwner(ownerValue);
  const artifactId = normalizedId(idValue);
  if (ctx.onHome)
    return deleteOnHome(ctx, ctx.onHome, owner, artifactId, expected);
  const root = await ownerRoot(ctx, owner);
  const markerFile = join(root, deletionReceiptName(artifactId));
  const repo = join(root, artifactId);
  const done = await withOwnerLock(root, async () => {
    const marker = await readMarker(markerFile, owner, artifactId);
    const exists = await pathExists(repo);
    if (marker !== null && !exists) return { result: marker, already: true };
    const current = exists ? await published(ctx, repo, false) : null;
    expectVersion(current, expected);
    const valueToWrite: RecordValue = {
      owner_agent_id: owner,
      id: artifactId,
      title: exists ? await repoTitle(ctx, repo, artifactId) : artifactId,
      version: current ?? "",
      deletion_id: marker?.deletion_id || ctx.ids(),
      notification_pending: marker?.notification_pending ?? true,
    };
    await writeFileAtomic(
      ctx,
      markerFile,
      ownedBytes(Buffer.from(JSON.stringify(valueToWrite), "utf8")),
      signal,
    );
    const displaced = join(root, `.deleted-${artifactId}`);
    if (exists) {
      try {
        const info = await lstat(displaced);
        if (!info.isDirectory())
          throw new ArtifactCorrupt("artifact deletion path is unsafe");
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
      try {
        await renamePath(repo, displaced);
      } catch (error) {
        // Both paths share a parent; ENOENT means the repository is gone.
        if (!isMissing(error))
          throw new ArtifactCorrupt("artifact deletion could not be completed");
      }
    }
    return { result: valueToWrite, already: false };
  });
  if (done.already) return deletionResult(done.result, true);
  await changed(ctx, owner);
  return deletionResult(done.result, false);
}

/** Delete on the remote home: write the receipt there, then rename the
 * repository into home's trash, but only while the receipt still names this
 * deletion. With no owner lock there, a later publish finds no repository; a
 * racing restore can leave an older receipt version. */
async function deleteOnHome(
  ctx: ResolvedContext,
  home: ArtifactHome,
  owner: string,
  artifactId: string,
  expected: string,
): Promise<ArtifactDeletion> {
  const root = join(ctx.artifactsDir, owner);
  const markerFile = join(root, deletionReceiptName(artifactId));
  const repo = join(root, artifactId);
  const rootKind = await home.kind(root);
  if (rootKind === null) throw homeUnavailable(home);
  if (rootKind === "missing") throw new ArtifactNotFound("artifact not found");
  if (rootKind !== "directory")
    throw new ArtifactCorrupt("artifact owner folder is not a folder");
  const marker = await readMarkerOnHome(home, markerFile, owner, artifactId);
  const listed = await home.list(join(repo, ".git"), 1);
  if (listed === null) throw homeUnavailable(home);
  const exists = listed.length > 0;
  if (marker !== null && !exists) return deletionResult(marker, true);
  if (!exists && marker === null)
    throw new ArtifactNotFound("artifact not found");
  const current = await published(ctx, repo, false);
  expectVersion(current, expected);
  const receipt: RecordValue = {
    owner_agent_id: owner,
    id: artifactId,
    title: await repoTitle(ctx, repo, artifactId),
    version: current ?? "",
    deletion_id: marker?.deletion_id || ctx.ids(),
    notification_pending: marker?.notification_pending ?? true,
  };
  await replaceOnHome(home, markerFile, encodeRecord(receipt));
  const kept = await readMarkerOnHome(home, markerFile, owner, artifactId);
  if (kept?.deletion_id !== receipt.deletion_id)
    throw new ArtifactConflict("artifact changed while it was being deleted");
  await retireOnHome(ctx, home, repo);
  await changed(ctx, owner);
  return deletionResult(receipt, false);
}

function encodeRecord(value: RecordValue): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(value));
}

export async function hasDeletionReceipt(
  value: ArtifactContext,
  owner: string,
  id: string,
): Promise<boolean> {
  if (!ID_RE.test(id)) return false;
  try {
    const ctx = context(value);
    if (ctx.onHome) {
      const owned = normalizedOwner(owner);
      const path = join(ctx.artifactsDir, owned, deletionReceiptName(id));
      return (await readMarkerOnHome(ctx.onHome, path, owned, id)) !== null;
    }
    const root = await ownerRoot(ctx, owner);
    return (
      (await readMarker(join(root, deletionReceiptName(id)), owner, id)) !==
      null
    );
  } catch (error) {
    if (error instanceof ArtifactNotFound) return false;
    throw error;
  }
}

export async function finalizeDelete(
  value: ArtifactContext,
  ownerValue: string,
  idValue: string,
  deletionId: string,
): Promise<boolean> {
  const ctx = context(value);
  const owner = normalizedOwner(ownerValue);
  const artifactId = normalizedId(idValue);
  if (ctx.onHome) {
    const markerFile = join(
      ctx.artifactsDir,
      owner,
      deletionReceiptName(artifactId),
    );
    const home = ctx.onHome;
    const marker = await readMarkerOnHome(home, markerFile, owner, artifactId);
    if (marker === null || marker.finalized) return false;
    if (marker.deletion_id !== deletionId) return false;
    marker.notification_pending = false;
    marker.finalized = true;
    await replaceOnHome(home, markerFile, encodeRecord(marker));
    return true;
  }
  const root = await ownerRoot(ctx, owner);
  const markerFile = join(root, deletionReceiptName(artifactId));
  const marker = await readMarker(markerFile, owner, artifactId);
  if (marker === null || marker.finalized) return false;
  if (marker.deletion_id !== deletionId) return false;
  const displaced = join(root, `.deleted-${artifactId}`);
  if (await pathExists(displaced)) {
    try {
      await retirePath(displaced, ctx.trashDir);
    } catch {
      throw new ArtifactCorrupt("artifact cleanup is pending");
    }
  }
  marker.notification_pending = false;
  marker.finalized = true;
  await writeFileAtomic(
    ctx,
    markerFile,
    ownedBytes(Buffer.from(JSON.stringify(marker), "utf8")),
  );
  return true;
}

export async function recoverableDeletions(
  value: ArtifactContext,
): Promise<ArtifactDeletion[]> {
  const ctx = context(value);
  if (ctx.onHome) return deletionsOnHome(ctx, ctx.onHome);
  const rows: ArtifactDeletion[] = [];
  let rootInfo;
  try {
    rootInfo = await stat(ctx.artifactsDir);
  } catch (error) {
    if (isMissing(error)) return rows;
    throw error;
  }
  if (!rootInfo.isDirectory()) return rows;
  for (const owner of await readdir(ctx.artifactsDir)) {
    if (!OWNER_RE.test(owner)) continue;
    let ownerInfo;
    try {
      ownerInfo = await lstat(join(ctx.artifactsDir, owner));
    } catch {
      continue;
    }
    if (!ownerInfo.isDirectory() || ownerInfo.isSymbolicLink()) continue;
    for (const name of await readdir(join(ctx.artifactsDir, owner))) {
      if (!name.startsWith(".deleted-") || !name.endsWith(".json")) continue;
      const id = name.slice(".deleted-".length, -".json".length);
      try {
        const marker = await readMarker(
          join(ctx.artifactsDir, owner, name),
          owner,
          id,
        );
        if (marker !== null && !marker.finalized)
          rows.push(deletionResult(marker, false));
      } catch (error) {
        if (!(error instanceof ArtifactError)) throw error;
      }
    }
  }
  return rows;
}

/** Unfinished deletion receipts on the remote home; none while it is
 * unreachable, so the next connection retries. */
async function deletionsOnHome(
  ctx: ResolvedContext,
  home: ArtifactHome,
): Promise<ArtifactDeletion[]> {
  const rows: ArtifactDeletion[] = [];
  const owners = (await home.list(ctx.artifactsDir, MAX_LISTED)) ?? [];
  for (const owner of owners) {
    if (owner.kind !== "directory" || !OWNER_RE.test(owner.name)) continue;
    const root = join(ctx.artifactsDir, owner.name);
    for (const entry of (await home.list(root, MAX_LISTED)) ?? []) {
      const name = entry.name;
      if (!name.startsWith(".deleted-") || !name.endsWith(".json")) continue;
      const id = name.slice(".deleted-".length, -".json".length);
      try {
        const marker = await readMarkerOnHome(
          home,
          join(root, name),
          owner.name,
          id,
        );
        if (marker !== null && !marker.finalized)
          rows.push(deletionResult(marker, false));
      } catch (error) {
        if (!(error instanceof ArtifactError)) throw error;
      }
    }
  }
  return rows;
}

export async function cancelStaleDeletion(
  value: ArtifactContext,
  ownerValue: string,
  idValue: string,
  deletionId: string,
): Promise<boolean> {
  const ctx = context(value);
  const owner = normalizedOwner(ownerValue);
  const artifactId = normalizedId(idValue);
  localOnly(ctx, "Cancelling a stale Artifact deletion");
  const root = await ownerRoot(ctx, owner);
  const markerFile = join(root, deletionReceiptName(artifactId));
  const repo = join(root, artifactId);
  const cleared = await withOwnerLock(root, async () => {
    const marker = await readMarker(markerFile, owner, artifactId);
    if (marker === null || marker.deletion_id !== deletionId) return null;
    // Invariant: A receipt whose intact repository reads a different published
    // version is stale; removing it shows the repository again. An unreadable
    // or missing version keeps the receipt.
    const current =
      !marker.finalized && (await pathExists(repo))
        ? await published(ctx, repo, false)
        : null;
    if (current !== null && current !== marker.version) {
      await unlink(markerFile);
      return true;
    }
    marker.notification_pending = false;
    await writeFileAtomic(
      ctx,
      markerFile,
      ownedBytes(Buffer.from(JSON.stringify(marker), "utf8")),
    );
    return false;
  });
  if (cleared === null) return false;
  if (cleared) await changed(ctx, owner);
  return true;
}
