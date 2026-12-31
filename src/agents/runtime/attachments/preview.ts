// Read-only validated attachment download and public metadata projection.
// Pinned no-follow blob open rejects path/symlink swaps; the opened
// descriptor outlives the collection fd.
import { createHash } from "node:crypto";
import { constants, type Stats } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { lstatAt, openAt } from "../../../utils/dir_fd";
import {
  AttachmentNotFound,
  FILE_ID_REGEX,
  MAX_FILE_BYTES,
  SOURCE_PUBLICATION,
  type Manifest,
  manifestBlob,
} from "./base";
import { homeBlob, openHomeBlob } from "./home_blobs";
import {
  collectionIdentityMatches,
  openCollection,
  readManifest,
} from "./store";

// Handles openIn vouched for; see verifiedRead.
const verified = new WeakSet<FileHandle>();
// Local blobs last hashed in full, by dev:ino, with the stamp they had then.
const hashedStamps = new Map<string, string>();
const MAX_HASHED_STAMPS = 4096;
// Local handles whose successful hash should record their stamp.
const unstamped = new WeakMap<FileHandle, { key: string; stamp: string }>();
// Whole-blob hashes running now, by dev:ino and stamp.
const hashing = new Map<string, Promise<void>>();
let fullHashes = 0;
/** Whole-blob hashes run so far in this process. */
export const fullHashCount = (): number => fullHashes;
async function blobStamp(blob: FileHandle, sha256: unknown) {
  const st = await blob.stat({ bigint: true });
  return {
    key: `${st.dev}:${st.ino}`,
    stamp: `${st.size}:${st.mtimeNs}:${st.ctimeNs}:${String(sha256)}`,
  };
}
/** Whether a full hash already vouched for this open local blob. */
export const isHashed = (blob: FileHandle): boolean => verified.has(blob);
function remember(key: string, stamp: string): void {
  hashedStamps.delete(key);
  hashedStamps.set(key, stamp);
  if (hashedStamps.size > MAX_HASHED_STAMPS)
    hashedStamps.delete(hashedStamps.keys().next().value!);
}
/** Record a stored local blob whose bytes were hashed as they were written, so
 * the first open does not read them all again. Best effort. */
export async function noteHashed(
  collection: string,
  fd: FileHandle,
  manifest: Manifest,
): Promise<void> {
  const name = manifestBlob(manifest);
  let blob: FileHandle | undefined;
  try {
    if (homeBlob(collection, name)) return;
    blob = await openAt(
      fd.fd,
      name,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
    );
    const { key, stamp } = await blobStamp(blob, manifest.sha256);
    remember(key, stamp);
  } catch {
  } finally {
    await blob?.close();
  }
}
const same = (a: Stats, b: Stats): boolean =>
  a.dev === b.dev && a.ino === b.ino;
export async function openIn(
  fd: FileHandle,
  owner: string,
  id: string,
  maxBytes: number | null,
  collection?: string,
  hash = true,
): Promise<{ manifest: Manifest; blob: FileHandle }> {
  if (!FILE_ID_REGEX.test(id)) throw new AttachmentNotFound();
  const manifest = await readManifest(fd, owner, id);
  if (!manifest || !manifest.published) throw new AttachmentNotFound();
  const remote =
    collection === undefined
      ? null
      : homeBlob(collection, manifestBlob(manifest));
  if (remote) {
    const blob = await openHomeBlob(
      remote.home,
      remote.path,
      manifest,
      maxBytes,
      hash,
    );
    if (hash) verified.add(blob);
    return { manifest, blob };
  }
  let blob: FileHandle | undefined;
  try {
    const name = manifestBlob(manifest);
    const before = await lstatAt(fd.fd, name);
    if (!before.isFile()) throw new AttachmentNotFound();
    blob = await openAt(
      fd.fd,
      name,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
    );
    const opened = await blob.stat();
    const after = await lstatAt(fd.fd, name);
    if (
      !opened.isFile() ||
      !after.isFile() ||
      !same(before, opened) ||
      !same(before, after) ||
      opened.size !== manifest.size ||
      (maxBytes !== null && opened.size > Math.max(Math.trunc(maxBytes), 0))
    )
      throw new AttachmentNotFound();
    const stamp = await blobStamp(blob, manifest.sha256);
    if (hashedStamps.get(stamp.key) === stamp.stamp) {
      remember(stamp.key, stamp.stamp);
      verified.add(blob);
    } else unstamped.set(blob, stamp);
    return { manifest, blob };
  } catch {
    await blob?.close();
    throw new AttachmentNotFound();
  }
}
/** Caller owns and closes the returned blob descriptor. A blob on home is
 * hashed first unless `hash` is false, for callers that hash what they read. */
export async function openFile(
  collection: string,
  owner: string,
  id: string,
  maxBytes = MAX_FILE_BYTES,
  hash = true,
): Promise<{ blob: FileHandle; manifest: Manifest } | null> {
  let fd;
  try {
    fd = await openCollection(collection);
  } catch {
    return null;
  }
  try {
    if (!(await collectionIdentityMatches(collection, fd))) return null;
    try {
      return await openIn(fd, owner, id, maxBytes, collection, hash);
    } catch (error) {
      if (error instanceof AttachmentNotFound) return null;
      throw error;
    }
  } finally {
    await fd.close();
  }
}
export async function describe(
  collection: string,
  owner: string,
  id: string,
  maxBytes: number | null = null,
): Promise<Manifest | null> {
  let fd;
  try {
    fd = await openCollection(collection);
  } catch {
    return null;
  }
  try {
    if (!(await collectionIdentityMatches(collection, fd))) return null;
    try {
      const { manifest, blob } = await openIn(
        fd,
        owner,
        id,
        maxBytes,
        collection,
        false,
      );
      await blob.close();
      return publicMetadata(manifest);
    } catch (error) {
      if (error instanceof AttachmentNotFound) return null;
      throw error;
    }
  } finally {
    await fd.close();
  }
}
/** Read the whole blob, checking its hash unless openIn vouched for the handle
 * (`recheck` forces it): home blobs it hashed, or local blobs unchanged since
 * their last full hash (inode, size, mtime, ctime). Opens during a hash share
 * it. Environment bytes are never trusted (#3930). */
export async function verifiedRead(
  blob: FileHandle,
  manifest: Manifest,
  keep: Uint8Array | null,
  recheck = false,
): Promise<void> {
  const trusted = !recheck && verified.has(blob);
  if (keep === null && trusted) return;
  const pending = unstamped.get(blob);
  if (keep !== null || recheck || !pending)
    return readWhole(blob, manifest, keep, trusted);
  const key = `${pending.key}:${pending.stamp}`;
  let run = hashing.get(key);
  if (!run) {
    run = readWhole(blob, manifest, null, false);
    hashing.set(key, run);
    const done = () => void hashing.delete(key);
    run.then(done, done);
  }
  return run;
}
async function readWhole(
  blob: FileHandle,
  manifest: Manifest,
  keep: Uint8Array | null,
  trusted: boolean,
): Promise<void> {
  let remaining = (await blob.stat()).size;
  let position = 0;
  const digest = createHash("sha256");
  const buffer = new Uint8Array(Math.min(1024 * 1024, remaining));
  while (remaining) {
    const chunk =
      keep?.subarray(position, position + Math.min(buffer.length, remaining)) ??
      buffer.subarray(0, Math.min(buffer.length, remaining));
    const { bytesRead } = await blob.read(chunk, 0, chunk.length, position);
    if (!bytesRead) throw new AttachmentNotFound();
    if (!trusted) digest.update(chunk.subarray(0, bytesRead));
    remaining -= bytesRead;
    position += bytesRead;
  }
  if (keep !== null && position !== keep.length) throw new AttachmentNotFound();
  if (trusted) return;
  fullHashes++;
  if (digest.digest("hex") !== manifest.sha256) throw new AttachmentNotFound();
  const pending = unstamped.get(blob);
  if (!pending) return;
  const now = await blobStamp(blob, manifest.sha256);
  if (now.key !== pending.key || now.stamp !== pending.stamp) return;
  remember(now.key, now.stamp);
}
export async function readDownload(
  collection: string,
  owner: string,
  id: string,
  maxBytes = MAX_FILE_BYTES,
): Promise<[Manifest, Uint8Array]> {
  // A home buffer is hashed itself: what callers get is exactly what was
  // checked.
  const found = await openFile(collection, owner, id, maxBytes, false);
  if (!found) throw new AttachmentNotFound();
  const { blob, manifest } = found;
  try {
    const result = new Uint8Array(Number(manifest.size));
    await verifiedRead(blob, manifest, result);
    return [manifest, result];
  } finally {
    await blob.close();
  }
}

export interface OpenedDownload {
  readonly manifest: Manifest;
  readonly blob: FileHandle;
  readonly size: number;
}
// Like readDownload, but holds no bytes: the blob is checked against its
// manifest a piece at a time and handed back open, to be served from the same
// descriptor.
export async function openDownload(
  collection: string,
  owner: string,
  id: string,
  maxBytes = MAX_FILE_BYTES,
): Promise<OpenedDownload> {
  const found = await openFile(collection, owner, id, maxBytes);
  if (!found) throw new AttachmentNotFound();
  const { blob, manifest } = found;
  try {
    await verifiedRead(blob, manifest, null);
    return { manifest, blob, size: Number(manifest.size) };
  } catch (error) {
    await blob.close();
    throw error;
  }
}
export function publicMetadata(manifest: Manifest): Manifest {
  return {
    id: manifest.id,
    name: manifest.name,
    size: manifest.size,
    media_type: manifest.media_type,
    inline_media_type: manifest.inline_media_type ?? null,
    ...(typeof manifest.source_path === "string"
      ? { source_path: manifest.source_path }
      : {}),
    ...(typeof manifest.path === "string" ? { path: manifest.path } : {}),
    ...(typeof manifest.machine === "string"
      ? { machine: manifest.machine }
      : {}),
    source: Object.hasOwn(manifest, "source")
      ? manifest.source
      : SOURCE_PUBLICATION,
  };
}
