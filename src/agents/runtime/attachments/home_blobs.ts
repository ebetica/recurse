// Upload bytes on a remote default environment ("home"). Manifests, locks, quotas
// and ids stay in the server's collection; only each blob lives at the same
// path under home's data folder. Reads hash the whole blob before returning a
// handle, so no unverified byte reaches a client or a model.
import { createHash } from "node:crypto";
import type { FileHandle } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { BinaryReader } from "@earendil-works/pi-durable/env";
import {
  AttachmentError,
  AttachmentNotFound,
  AttachmentUnavailable,
  type Manifest,
} from "./base";

interface UploadHome {
  readonly label: string;
  readonly dataDir: string | null;
  readonly connected: boolean;
  append(path: string, bytes: Uint8Array, fresh?: boolean): Promise<boolean>;
  remove(path: string, recursive?: boolean): Promise<boolean>;
  rename(from: string, to: string): Promise<boolean>;
  open(path: string): Promise<{ reader: BinaryReader; size: number } | null>;
}

const CHUNK = 1024 * 1024;
const CALL_MS = 10_000;
let place: { home: UploadHome; dataDir: string } | null = null;

/** Keep upload bytes on `home` for collections under the server's `dataDir`;
 * null keeps them on the server. */
export function setUploadHome(
  next: { home: UploadHome; dataDir: string } | null,
): void {
  place = next;
}

export const uploadsOnHome = (): boolean => place !== null;

function unavailable(home: { label: string }): AttachmentUnavailable {
  return new AttachmentUnavailable(
    `uploads are in the default environment ${home.label}, which is unavailable`,
  );
}

/** `work`, or AttachmentUnavailable once it takes longer than CALL_MS: a
 * stalled environment must not hold the collection lock. A late result is
 * passed to `late` (to close what it opened). */
async function deadline<T>(
  home: { label: string },
  work: Promise<T>,
  late?: (value: T) => void,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let expired = false;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          expired = true;
          reject(unavailable(home));
        }, CALL_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    if (expired && late) void work.then(late, () => {});
  }
}

/** `home` with every call bounded by `deadline`. */
function bounded(home: UploadHome): UploadHome {
  return {
    label: home.label,
    get dataDir() {
      return home.dataDir;
    },
    get connected() {
      return home.connected;
    },
    append: (path, bytes, fresh) =>
      deadline(home, home.append(path, bytes, fresh)),
    remove: (path, recursive) => deadline(home, home.remove(path, recursive)),
    rename: (from, to) => deadline(home, home.rename(from, to)),
    open: (path) =>
      deadline(home, home.open(path), (opened) => {
        void opened?.reader.close(context);
      }),
  };
}

/** Home and the path there of `name` in server collection `collection` (the
 * collection itself for ""); null when uploads stay on the server. Throws
 * while home is unreachable. */
export function homeBlob(
  collection: string,
  name: string,
): { home: UploadHome; path: string } | null {
  if (place === null) return null;
  const rel = relative(place.dataDir, collection);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return null;
  const data = place.home.connected ? place.home.dataDir : null;
  if (data === null) throw unavailable(place.home);
  return { home: bounded(place.home), path: join(data, rel, name) };
}

/** Stream chunks to `path` on home a megabyte at a time, waiting for each
 * write, hashing and capping as they pass; removes the file on failure. */
export async function writeHomeBlob(
  home: UploadHome,
  path: string,
  readChunk: () => Uint8Array | Promise<Uint8Array>,
  maxBytes: number,
  tooLargeMessage: string,
): Promise<{ size: number; sha256: string; prefix: Uint8Array }> {
  const digest = createHash("sha256");
  const prefix = new Uint8Array(16);
  let size = 0,
    prefixSize = 0,
    fresh = true;
  const pending: Uint8Array[] = [];
  let pendingSize = 0;
  const flush = async () => {
    if (!pendingSize && !fresh) return;
    const bytes = new Uint8Array(pendingSize);
    let at = 0;
    for (const part of pending) {
      bytes.set(part, at);
      at += part.length;
    }
    pending.length = 0;
    pendingSize = 0;
    if (!(await home.append(path, bytes, fresh))) throw unavailable(home);
    fresh = false;
  };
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
      pending.push(chunk.slice());
      pendingSize += chunk.length;
      if (pendingSize >= CHUNK) await flush();
    }
    await flush();
  } catch (error) {
    await home.remove(path).catch(() => false);
    throw error;
  }
  return {
    size,
    sha256: digest.digest("hex"),
    prefix: prefix.subarray(0, prefixSize),
  };
}

/** Rename a staged blob into place on home. */
export async function renameHomeBlob(
  home: UploadHome,
  from: string,
  to: string,
): Promise<void> {
  if (!(await home.rename(from, to))) throw unavailable(home);
}

/** Open `path` on home, check its size against `manifest` and the cap, and
 * (unless only its presence is wanted, `hash` false) hash all of it before
 * handing back a handle that reads the same open file. */
export async function openHomeBlob(
  home: UploadHome,
  path: string,
  manifest: Manifest,
  maxBytes: number | null,
  hash = true,
): Promise<FileHandle> {
  const opened = await home.open(path);
  if (opened === null) {
    if (!home.connected) throw unavailable(home);
    throw new AttachmentNotFound();
  }
  const { reader, size } = opened;
  try {
    if (
      size !== Number(manifest.size) ||
      (maxBytes !== null && size > Math.max(Math.trunc(maxBytes), 0))
    )
      throw new AttachmentNotFound();
    const digest = createHash("sha256");
    for (let at = 0; hash && at < size; ) {
      const want = Math.min(CHUNK, size - at);
      const bytes = await deadline(home, reader.read(at, want, context));
      if (!bytes.ok || !bytes.value.length || bytes.value.length > want)
        throw new AttachmentNotFound();
      digest.update(bytes.value);
      at += bytes.value.length;
    }
    if (hash && digest.digest("hex") !== manifest.sha256)
      throw new AttachmentError(
        "the upload in the default environment was changed",
      );
  } catch (error) {
    await reader.close(context);
    throw error;
  }
  return homeHandle(home, reader, size) as unknown as FileHandle;
}

/** The FileHandle subset upload readers use, over an open home file. */
function homeHandle(home: UploadHome, reader: BinaryReader, size: number) {
  let position = 0;
  return {
    async read(
      buffer: Uint8Array,
      offset: number,
      length: number,
      at: number | null,
    ) {
      const start = at ?? position;
      const want = Math.max(0, Math.min(length, size - start));
      const bytes = await deadline(home, reader.read(start, want, context));
      if (!bytes.ok || bytes.value.length > want)
        throw new AttachmentError(
          "the default environment did not return the upload",
        );
      buffer.set(bytes.value, offset);
      if (at === null) position += bytes.value.length;
      return { bytesRead: bytes.value.length, buffer };
    },
    async stat() {
      return { size, isFile: () => true };
    },
    async close() {
      await reader.close(context);
    },
  };
}
