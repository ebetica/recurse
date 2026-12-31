// Atomic attachment admission and committed removal.
// Temporary blobs are not fsynced; the manifest writer closes and renames
// without fsync, and neither module fsyncs the directory.
// Files are pinned through collection descriptors and source file handles.
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open, unlink } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { basename, extname, join, resolve } from "node:path";
import { lstatAt, openAt, renameAt, unlinkAt } from "../../../utils/dir_fd";
import {
  AttachmentError,
  AttachmentNotFound,
  AttachmentUnavailable,
  FILE_ID_REGEX,
  RUN_ID_REGEX,
  CALL_ID_REGEX,
  SOURCE_PUBLICATION,
  SOURCE_UPLOAD,
  UPLOAD_LIMITS,
  VERSION,
  displayName,
  inlineRasterMediaType,
  intentDigest,
  livePublication,
  manifestBlob,
  mediaType,
  type Manifest,
  type OwnerLimits,
} from "./base";
import {
  isHashed,
  noteHashed,
  openIn,
  publicMetadata,
  verifiedRead,
} from "./preview";
import { homeBlob, renameHomeBlob, writeHomeBlob } from "./home_blobs";
import {
  CropConflict,
  MAX_CROP_OPERATIONS,
  cropBarrier,
  cropId,
  cropMarkers,
  cropOperation,
  recordCropCancellation,
  type CropOperation,
} from "./crop";
import {
  blobName,
  cleanupDebris,
  iterManifests,
  manifestName,
  openCollection,
  readManifest,
  STAGED_UPLOAD_SUFFIX,
  withLockedCollection,
  writeAll,
  writeManifestJson,
} from "./store";

const defaultId = (): string => randomUUID().replaceAll("-", "");
interface PublishOptions {
  limits?: OwnerLimits;
  now?: number;
  ids?: () => string;
  crop?: CropOperation;
}
function baseManifest(
  id: string,
  owner: string,
  display: string,
  size: number,
  sha256: string,
  prefix: Uint8Array,
  source: string,
  now?: number,
): Manifest {
  return {
    version: VERSION,
    id,
    owner,
    name: display,
    size,
    media_type: mediaType(display),
    inline_media_type: inlineRasterMediaType(prefix),
    sha256,
    created_at: now ?? Date.now() / 1000,
    blob: blobName(id),
    source,
  };
}
/** The lowercase extension an upload's name gives, else "". */
export function fileExtension(filename: string): string {
  const original = Array.from(basename(filename || ""))
    .slice(0, 255)
    .join("");
  return extname(original)
    .replace(/^\./, "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "")
    .slice(0, 16);
}
/** A failure removes its temporary blob, not a renamed final blob. */
async function writeTmpBlob(
  collection: string,
  fd: FileHandle,
  id: string,
  readChunk: () => Uint8Array | Promise<Uint8Array>,
  maxBytes: number,
  ids: () => string,
  tooLargeMessage = `file is too large (max ${sizeLimitText(maxBytes)})`,
  suffix = "tmp",
): Promise<{ tmp: string; size: number; sha256: string; prefix: Uint8Array }> {
  const tmp = `.${blobName(id)}.${ids()}.${suffix}`;
  const remote = homeBlob(collection, tmp);
  if (remote)
    return {
      tmp,
      ...(await writeHomeBlob(
        remote.home,
        remote.path,
        readChunk,
        maxBytes,
        tooLargeMessage,
      )),
    };
  const output = await openAt(
    fd.fd,
    tmp,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
    0o600,
  );
  const digest = createHash("sha256");
  const prefix = new Uint8Array(16);
  let size = 0,
    prefixSize = 0;
  try {
    for (;;) {
      const chunk = await readChunk();
      if (!chunk.length) break;
      size += chunk.length;
      if (size > maxBytes) throw new AttachmentError(tooLargeMessage);
      digest.update(chunk);
      const take = Math.min(16 - prefixSize, chunk.length);
      prefix.set(chunk.subarray(0, take), prefixSize);
      prefixSize += take;
      await writeAll(output, chunk);
    }
  } catch (error) {
    await output.close();
    await unlinkAt(fd.fd, tmp).catch(() => {});
    throw error;
  }
  await output.close();
  return {
    tmp,
    size,
    sha256: digest.digest("hex"),
    prefix: prefix.subarray(0, prefixSize),
  };
}
async function activeCrops(
  fd: FileHandle,
  owner: string,
  markers: Map<string, number>,
  except?: string,
): Promise<number> {
  const manifests = await iterManifests(fd, owner);
  const now = Date.now();
  return manifests.filter(
    ([, manifest]) =>
      manifest.id !== except &&
      !markers.has(String(manifest.id)) &&
      typeof manifest.crop_expires === "number" &&
      manifest.crop_expires > now,
  ).length;
}

export type UploadSource = Uint8Array | ReadableStream<Uint8Array>;

/** The size cap in an error message, in whole GB or MB. */
function sizeLimitText(bytes: number): string {
  const gib = 1024 * 1024 * 1024;
  return bytes >= gib && bytes % gib === 0
    ? `${bytes / gib} GB`
    : `${Math.floor(bytes / (1024 * 1024))} MB`;
}

export function uploadChunks(data: UploadSource): {
  read: () => Promise<Uint8Array>;
  stop: () => Promise<void>;
} {
  if (data instanceof Uint8Array) {
    let offset = 0;
    return {
      read: async () => {
        const chunk = data.subarray(offset, offset + 64 * 1024);
        offset += chunk.length;
        return chunk;
      },
      stop: async () => {},
    };
  }
  const reader = data.getReader();
  return {
    read: async () => {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return new Uint8Array();
        if (value.length) return value;
      }
    },
    stop: () => reader.cancel().catch(() => {}),
  };
}

export interface StagedUpload {
  readonly collection: string;
  /** Folder holding the bytes, as `tmp`. */
  readonly dir: string;
  readonly tmp: string;
  readonly id: string;
  readonly ext: string;
  readonly display: string;
  readonly size: number;
  readonly sha256: string;
  readonly prefix: Uint8Array;
}

/** Stream, hash and cap upload bytes into a hidden file in the collection;
 * takes no lock, so callers hold no owner lease while bytes arrive. */
export async function stageUpload(
  collection: string,
  owner: string,
  data: UploadSource,
  filename: string,
  options: PublishOptions = {},
): Promise<StagedUpload> {
  const { limits = UPLOAD_LIMITS, ids = defaultId } = options;
  const source = uploadChunks(data);
  try {
    if (data instanceof Uint8Array && !data.length)
      throw new AttachmentError("attachment upload is empty");
    const tooLarge = `file is too large (max ${sizeLimitText(limits.maxFileBytes)})`;
    if (data instanceof Uint8Array && data.length > limits.maxFileBytes)
      throw new AttachmentError(tooLarge);
    const display = displayName(basename(filename || ""));
    const ext = fileExtension(filename);
    const id = options.crop
      ? cropId(owner, options.crop)
      : ext
        ? `${ids()}.${ext}`
        : ids();
    const fd = await openCollection(collection);
    try {
      const staged = await writeTmpBlob(
        collection,
        fd,
        id,
        source.read,
        limits.maxFileBytes,
        ids,
        tooLarge,
        STAGED_UPLOAD_SUFFIX,
      );
      if (!staged.size) {
        await removeBlob(collection, fd, staged.tmp);
        throw new AttachmentError("attachment upload is empty");
      }
      return { ...staged, collection, dir: collection, id, ext, display };
    } finally {
      await fd.close();
    }
  } catch (error) {
    await source.stop();
    throw error;
  }
}

/** Remove a staged file that was not committed; a no-op after commit. */
export async function discardUpload(staged: StagedUpload): Promise<void> {
  const remote = homeBlob(staged.dir, staged.tmp);
  if (remote) await remote.home.remove(remote.path).catch(() => false);
  else await unlink(join(staged.dir, staged.tmp)).catch(() => {});
}

/** Delete blob or temporary `name` here or on home; errors are ignored. */
async function removeBlob(
  collection: string,
  fd: FileHandle,
  name: string,
): Promise<void> {
  try {
    const remote = homeBlob(collection, name);
    if (remote) await remote.home.remove(remote.path);
    else await unlinkAt(fd.fd, name);
  } catch {}
}

/** Rename `tmp` in folder `dir` to blob `name`, here or on home. */
async function placeBlob(
  dir: string,
  tmp: string,
  collection: string,
  fd: FileHandle,
  name: string,
): Promise<void> {
  const from = homeBlob(dir, tmp);
  if (from)
    return renameHomeBlob(
      from.home,
      from.path,
      homeBlob(collection, name)!.path,
    );
  const source = await openCollection(dir);
  try {
    await renameAt(source.fd, tmp, fd.fd, name);
  } finally {
    await source.close();
  }
}

/** Make a staged upload visible under the collection lock. */
export async function commitUpload(
  staged: StagedUpload,
  owner: string,
  options: PublishOptions = {},
): Promise<Manifest> {
  const { limits = UPLOAD_LIMITS, now, ids = defaultId, crop } = options;
  const { id, ext, display, tmp } = staged;
  return await withLockedCollection(staged.collection, async (fd) => {
    await cleanupDebris(fd);
    if (crop) {
      cropOperation(crop.key, String(crop.expires));
      const markers = await cropMarkers(fd);
      if (markers.has(id)) throw new CropConflict("crop operation cancelled");
      const existing = await readManifest(fd, owner, id);
      if (existing) {
        if (
          existing.source !== SOURCE_UPLOAD ||
          existing.crop_expires !== crop.expires ||
          existing.name !== display ||
          existing.size !== staged.size ||
          existing.sha256 !== staged.sha256
        )
          throw new CropConflict(
            "crop operation conflicts with existing upload",
          );
        try {
          // On home the manifest's hash (compared above) stands in for a
          // re-hash over the tunnel while the lock is held; presence and
          // size are still checked.
          const local = homeBlob(staged.collection, blobName(id)) === null;
          const opened = await openIn(
            fd,
            owner,
            id,
            limits.maxFileBytes,
            staged.collection,
            local,
          );
          try {
            if (local)
              await verifiedRead(opened.blob, opened.manifest, null, true);
          } finally {
            await opened.blob.close();
          }
        } catch {
          throw new CropConflict("crop upload is unavailable");
        }
        return { ...publicMetadata(existing), ext };
      }
      try {
        await lstatAt(fd.fd, manifestName(id));
        throw new CropConflict("crop operation manifest is unavailable");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      const active = await activeCrops(fd, owner, markers);
      if (crop.expires <= Date.now())
        throw new CropConflict("crop operation expired");
      if (await cropBarrier(fd))
        throw new AttachmentError("crop operation limit reached");
      const cancelled = [...markers.values()].filter(
        (expires) => expires > Date.now(),
      ).length;
      if (cancelled + active >= MAX_CROP_OPERATIONS)
        throw new AttachmentError("crop operation limit reached");
    }
    await placeBlob(staged.dir, tmp, staged.collection, fd, blobName(id));
    const manifest = {
      ...baseManifest(
        id,
        owner,
        display,
        staged.size,
        staged.sha256,
        staged.prefix,
        SOURCE_UPLOAD,
        now,
      ),
      ...(crop ? { crop_expires: crop.expires } : {}),
      intent_sha256: "",
      run_id: null,
      tool_call_id: null,
      published: true,
    };
    await writeManifestJson(fd, manifestName(id), manifest, ids);
    await noteHashed(staged.collection, fd, manifest);
    return { ...publicMetadata(manifest), ext };
  });
}

/** Stage then commit one browser upload. */
export async function addUpload(
  collection: string,
  owner: string,
  data: UploadSource,
  filename: string,
  options: PublishOptions = {},
): Promise<Manifest> {
  const staged = await stageUpload(collection, owner, data, filename, options);
  try {
    return await commitUpload(staged, owner, options);
  } finally {
    await discardUpload(staged);
  }
}
/** Record cancellation before removing an admitted crop under the same lock. */
export async function cancelCrop(
  collection: string,
  owner: string,
  crop: CropOperation,
): Promise<void> {
  const id = cropId(owner, crop);
  await withLockedCollection(collection, async (fd) => {
    await cleanupDebris(fd);
    const existing = await readManifest(fd, owner, id);
    if (
      existing &&
      (existing.source !== SOURCE_UPLOAD ||
        existing.crop_expires !== crop.expires)
    )
      throw new CropConflict("crop operation conflicts with existing upload");
    cropOperation(crop.key, String(crop.expires));
    const markers = await cropMarkers(fd);
    await recordCropCancellation(
      fd,
      id,
      crop.expires,
      await activeCrops(fd, owner, markers, id),
      !existing,
    );
    if (
      existing &&
      (await removeCommittedLocked(
        collection,
        fd,
        id,
        manifestBlob(existing),
      )) === "record-failed"
    )
      throw new AttachmentError("crop cancellation unavailable");
    if (existing) await fd.sync();
  });
}

/** Manifest unlink is the commit; a stuck blob remains for later cleanup. */
export async function removeFile(
  collection: string,
  owner: string,
  id: string,
): Promise<boolean> {
  if (!FILE_ID_REGEX.test(id || "")) return false;
  try {
    return await withLockedCollection(collection, async (fd) => {
      const manifest = await readManifest(fd, owner, id);
      if (!manifest) return false;
      if (manifest.crop_expires !== undefined) {
        if (typeof manifest.crop_expires !== "number")
          throw new AttachmentError("invalid crop operation expiry");
        await recordCropCancellation(fd, id, manifest.crop_expires);
      }
      const result = await removeCommittedLocked(
        collection,
        fd,
        id,
        blobName(id),
      );
      if (result === "record-failed") return false;
      if (manifest.crop_expires !== undefined) await fd.sync();
      return true;
    });
  } catch (error) {
    if (error instanceof AttachmentError) return false;
    throw error;
  }
}
async function removeCommittedLocked(
  collection: string,
  fd: FileHandle,
  id: string,
  blob: string,
): Promise<"removed" | "record-failed" | "blob-stuck"> {
  try {
    await unlinkAt(fd.fd, manifestName(id));
  } catch (error) {
    console.warn("attachment record removal failed:", String(error));
    return "record-failed";
  }
  const remote = homeBlob(collection, blob);
  if (remote)
    return (await remote.home.remove(remote.path).catch(() => false))
      ? "removed"
      : "blob-stuck";
  try {
    await unlinkAt(fd.fd, blob);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      console.warn("attachment blob cleanup failed:", String(error));
      return "blob-stuck";
    }
  }
  try {
    await lstatAt(fd.fd, blob);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "removed";
    throw error;
  }
  console.warn("attachment blob persists after unlink");
  return "blob-stuck";
}
/** Take over another collection's upload by renaming its bytes; false when it
 * is missing. The new record is written first and stays when home did not confirm
 * the rename, which may still happen. */
export async function adoptFile(
  from: { collection: string; owner: string },
  to: { collection: string; owner: string },
  id: string,
): Promise<boolean> {
  return withLockedCollection(to.collection, async (fd) => {
    await cleanupDebris(fd);
    const source = await openCollection(from.collection);
    let manifest: Manifest;
    let hashed: boolean;
    try {
      const opened = await openIn(
        source,
        from.owner,
        id,
        null,
        from.collection,
        false,
      );
      manifest = opened.manifest;
      hashed = isHashed(opened.blob);
      await opened.blob.close();
    } catch (error) {
      if (error instanceof AttachmentNotFound) return false;
      throw error;
    } finally {
      await source.close();
    }
    const name = manifestName(id);
    const existing = await readManifest(fd, to.owner, id);
    if (existing && existing.sha256 !== manifest.sha256)
      throw new AttachmentError("attachment id already exists");
    if (!existing)
      await writeManifestJson(fd, name, { ...manifest, owner: to.owner });
    const blob = blobName(id);
    try {
      await placeBlob(from.collection, blob, to.collection, fd, blob);
    } catch (error) {
      if (!(error instanceof AttachmentUnavailable))
        await unlinkAt(fd.fd, name).catch(() => {});
      throw error;
    }
    if (hashed) await noteHashed(to.collection, fd, manifest);
    return true;
  });
}
function stageRequest(source: string, name?: string | null): [string, string] {
  if (typeof source !== "string" || !source)
    throw new AttachmentError("attachment path is required");
  const intent = intentDigest(
    name == null ? { path: source } : { path: source, name },
  );
  if (intent === null)
    throw new AttachmentError("attachment parameters are invalid");
  return [displayName(name ?? basename(source)), intent];
}
/** The source's first bytes when it is a regular file, for inline images. */
async function sourcePrefix(source: string): Promise<Uint8Array> {
  let fd: FileHandle;
  try {
    fd = await open(source, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    const reason =
      code === "ENOENT"
        ? "No such file or directory"
        : code === "EACCES"
          ? "Permission denied"
          : code === "EISDIR"
            ? "Is a directory"
            : (error as Error).message;
    throw new AttachmentError(`cannot open ${source}: ${reason}`);
  }
  try {
    if (!(await fd.stat()).isFile())
      throw new AttachmentError("source must be a regular file");
    const prefix = new Uint8Array(16);
    const { bytesRead } = await fd.read(prefix, 0, prefix.length, 0);
    return prefix.subarray(0, bytesRead);
  } finally {
    await fd.close();
  }
}
// Records the source's absolute path; nothing is copied, so the file is
// shown live and moving or deleting it breaks the link. Replays return the
// committed record. Multi-file calls match source intent too, so each
// path/name pair is admitted once per call.
export async function registerFile(
  collection: string,
  owner: string,
  runId: string,
  toolCallId: string,
  source: string,
  workdir: string,
  options: PublishOptions & {
    name?: string | null;
    manyPerCall?: boolean;
    /** The file is on this other environment: its first bytes come from `prefix`. */
    environment?: { label: string; prefix(path: string): Promise<Uint8Array> };
  } = {},
): Promise<Manifest> {
  if (typeof runId !== "string" || !RUN_ID_REGEX.test(runId))
    throw new AttachmentError("attachments require an active agent turn");
  if (typeof toolCallId !== "string" || !CALL_ID_REGEX.test(toolCallId))
    throw new AttachmentError("attachments require a valid Pi tool call");
  const { now, ids = defaultId } = options;
  const [display, sourceIntent] = stageRequest(source, options.name);
  const path = resolve(workdir, source);
  const prefix = options.environment
    ? await options.environment.prefix(path)
    : await sourcePrefix(path);
  // Invariant: a stored manifest never changes, so those read before taking
  // the lock stay valid and uploads wait only for the ones added since.
  const known = await openCollection(collection).then(async (fd) => {
    try {
      return new Map(await iterManifests(fd, owner));
    } finally {
      await fd.close();
    }
  });
  return await withLockedCollection(collection, async (fd) => {
    await cleanupDebris(fd);
    const manifests = (await iterManifests(fd, owner, undefined, known)).map(
      ([, manifest]) => manifest,
    );
    const old = manifests.find(
      (manifest) =>
        manifest.run_id === runId &&
        manifest.tool_call_id === toolCallId &&
        (!options.manyPerCall || manifest.intent_sha256 === sourceIntent),
    );
    if (old) return publicMetadata(old);
    const created = now ?? Date.now() / 1000;
    const id = ids();
    const manifest: Manifest = {
      version: VERSION,
      id,
      owner,
      name: display,
      media_type: mediaType(display),
      inline_media_type: inlineRasterMediaType(prefix),
      created_at: created,
      source: SOURCE_PUBLICATION,
      path,
      intent_sha256: sourceIntent,
      run_id: runId,
      tool_call_id: toolCallId,
      published: true,
      ...(options.environment ? { machine: options.environment.label } : {}),
    };
    if (!livePublication(manifest))
      throw new AttachmentError(`cannot publish ${source}: unsupported path`);
    await writeManifestJson(fd, manifestName(id), manifest, ids);
    return publicMetadata(manifest);
  });
}
