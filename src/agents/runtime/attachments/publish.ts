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
  FILE_ID_REGEX,
  RUN_ID_REGEX,
  CALL_ID_REGEX,
  MEDIA_TYPE_REGEX,
  SOURCE_PUBLICATION,
  SOURCE_UPLOAD,
  SOURCES,
  UPLOAD_LIMITS,
  PUBLICATION_LIMITS,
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
import { openIn, publicMetadata, verifiedRead } from "./preview";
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
function mintUploadId(filename: string, ids: () => string): [string, string] {
  const original = Array.from(basename(filename || ""))
    .slice(0, 255)
    .join("");
  const ext = extname(original)
    .replace(/^\./, "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "")
    .slice(0, 16);
  const id = ids();
  return [ext ? `${id}.${ext}` : id, ext];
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
function activeCrops(
  manifests: Manifest[],
  markers: Map<string, number>,
  except?: string,
): number {
  const now = Date.now();
  return manifests.filter(
    (manifest) =>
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

function uploadChunks(data: UploadSource): {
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
    const [randomId, ext] = mintUploadId(filename, ids);
    const id = options.crop ? cropId(owner, options.crop) : randomId;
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
      return { ...staged, collection, id, ext, display };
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
  const remote = homeBlob(staged.collection, staged.tmp);
  if (remote) await remote.home.remove(remote.path).catch(() => false);
  else await unlink(join(staged.collection, staged.tmp)).catch(() => {});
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

/** Rename staged `tmp` to blob `name`, here or on home. */
async function placeBlob(
  collection: string,
  fd: FileHandle,
  tmp: string,
  name: string,
): Promise<void> {
  const from = homeBlob(collection, tmp);
  if (from)
    await renameHomeBlob(
      from.home,
      from.path,
      homeBlob(collection, name)!.path,
    );
  else await renameAt(fd.fd, tmp, fd.fd, name);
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
    const manifests = await cleanupDebris(fd, owner);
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
      if (crop.expires <= Date.now())
        throw new CropConflict("crop operation expired");
      if (await cropBarrier(fd))
        throw new AttachmentError("crop operation limit reached");
      if (markers.size + activeCrops(manifests, markers) >= MAX_CROP_OPERATIONS)
        throw new AttachmentError("crop operation limit reached");
    }
    await placeBlob(staged.collection, fd, tmp, blobName(id));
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
    const manifests = await cleanupDebris(fd, owner);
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
      activeCrops(manifests, markers, id),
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
interface ImportRequest {
  fileId: string;
  name: string;
  size: number;
  sha256: string;
  created: number;
  source: string;
  published: boolean;
  readChunk: () => Uint8Array | Promise<Uint8Array>;
  runId?: string | null;
  toolCallId?: string | null;
  intentSha256?: string;
  mediaType?: string | null;
  inlineMediaType?: string | null;
  ids?: () => string;
}
function importRequest(req: ImportRequest): {
  display: string;
  media: string;
  inline: string | null;
  binding: Manifest;
} {
  if (!FILE_ID_REGEX.test(req.fileId || ""))
    throw new AttachmentError("attachment id is invalid");
  if (!SOURCES.has(req.source))
    throw new AttachmentError("attachment source is invalid");
  const display = displayName(req.name);
  if (
    (typeof req.size !== "boolean" && !Number.isInteger(req.size)) ||
    Number(req.size) <= 0
  )
    throw new AttachmentError("attachment size is invalid");
  if (typeof req.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(req.sha256))
    throw new AttachmentError("attachment checksum is invalid");
  if (
    (typeof req.created !== "number" && typeof req.created !== "boolean") ||
    !Number.isFinite(Number(req.created))
  )
    throw new AttachmentError("attachment timestamp is invalid");
  let binding: Manifest;
  if (req.source === SOURCE_PUBLICATION) {
    if (
      typeof req.runId !== "string" ||
      !RUN_ID_REGEX.test(req.runId) ||
      typeof req.toolCallId !== "string" ||
      !CALL_ID_REGEX.test(req.toolCallId)
    )
      throw new AttachmentError("attachments require a valid Pi tool call");
    if (!/^[0-9a-f]{64}$/.test(req.intentSha256 ?? ""))
      throw new AttachmentError("attachment intent is invalid");
    binding = {
      intent_sha256: req.intentSha256!,
      run_id: req.runId!,
      tool_call_id: req.toolCallId!,
    };
  } else {
    if ((req.intentSha256 ?? "") !== "")
      throw new AttachmentError("attachment intent is invalid");
    binding = { intent_sha256: "", run_id: null, tool_call_id: null };
  }
  const media =
    req.mediaType && MEDIA_TYPE_REGEX.test(req.mediaType)
      ? req.mediaType
      : mediaType(display);
  const inline =
    req.inlineMediaType &&
    Object.values({
      png: "image/png",
      jpeg: "image/jpeg",
      gif: "image/gif",
      webp: "image/webp",
    }).includes(req.inlineMediaType)
      ? req.inlineMediaType
      : null;
  return { display, media, inline, binding };
}
/** Import an existing file, resuming by (id, checksum). */
export async function importFile(
  collection: string,
  owner: string,
  req: ImportRequest,
): Promise<Manifest> {
  const { display, media, inline, binding } = importRequest(req);
  return withLockedCollection(collection, async (fd) => {
    await cleanupDebris(fd, owner);
    let present = false;
    try {
      await lstatAt(fd.fd, manifestName(req.fileId));
      present = true;
    } catch {}
    const existing = await readManifest(fd, owner, req.fileId);
    if (existing) {
      if (
        Number(existing.size) === Number(req.size) &&
        existing.sha256 === req.sha256 &&
        (existing.source ?? SOURCE_PUBLICATION) === req.source
      )
        return publicMetadata(existing);
      throw new AttachmentError("attachment id already exists");
    }
    if (present) throw new AttachmentError("attachment manifest is corrupt");
    const staged = await writeTmpBlob(
      collection,
      fd,
      req.fileId,
      req.readChunk,
      Number(req.size),
      req.ids ?? defaultId,
      "attachment source exceeds its recorded size",
    );
    let tmp = staged.tmp;
    try {
      if (staged.size !== Number(req.size) || staged.sha256 !== req.sha256)
        throw new AttachmentError("attachment bytes failed verification");
      await placeBlob(collection, fd, tmp, blobName(req.fileId));
      tmp = "";
      const manifest = {
        ...baseManifest(
          req.fileId,
          owner,
          display,
          staged.size,
          staged.sha256,
          staged.prefix,
          req.source,
          Number(req.created),
        ),
        media_type: media,
        inline_media_type: inline,
        ...binding,
        published: req.source === SOURCE_PUBLICATION ? !!req.published : true,
      };
      await writeManifestJson(fd, manifestName(req.fileId), manifest, req.ids);
      const stored = await readManifest(fd, owner, req.fileId);
      if (!stored || stored.sha256 !== req.sha256)
        throw new AttachmentError("attachment bytes failed verification");
      return publicMetadata(stored);
    } finally {
      if (tmp) await removeBlob(collection, fd, tmp);
    }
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
/** Refuse a publication over the per-minute limit, counted from manifests. */
function admitPublishRate(
  manifests: Manifest[],
  limits: OwnerLimits,
  now: number,
): void {
  const limit = limits.publishesPerMinute;
  if (limit === undefined) return;
  let recent = 0;
  for (const manifest of manifests)
    if (
      (manifest.source ?? SOURCE_PUBLICATION) === SOURCE_PUBLICATION &&
      Number(manifest.created_at) > now - 60
    )
      recent += 1;
  if (recent >= limit)
    throw new AttachmentError(
      `publish limit reached: at most ${limit} files per minute per conversation; try again in a minute`,
    );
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
  const { limits = PUBLICATION_LIMITS, now, ids = defaultId } = options;
  const [display, sourceIntent] = stageRequest(source, options.name);
  const path = resolve(workdir, source);
  const prefix = options.environment
    ? await options.environment.prefix(path)
    : await sourcePrefix(path);
  return await withLockedCollection(collection, async (fd) => {
    const manifests = await cleanupDebris(fd, owner);
    const old = manifests.find(
      (manifest) =>
        manifest.run_id === runId &&
        manifest.tool_call_id === toolCallId &&
        (!options.manyPerCall || manifest.intent_sha256 === sourceIntent),
    );
    if (old) return publicMetadata(old);
    const created = now ?? Date.now() / 1000;
    admitPublishRate(manifests, limits, created);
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
