// Bytes and local images of files whose message is waiting for their upload.
// The bytes stay in IndexedDB until the uploaded message is saved without them.
import {
  listCrops,
  readCrop,
  removeCrop,
  saveCrop,
} from "./comments/crop-store/index.js";

/** Larger files stay in this tab only. */
const KEEP_MAX_BYTES = 100 * 1024 * 1024;
const ORPHAN_AGE_MS = 24 * 60 * 60 * 1000;
const PREFIX = "send:";

/** What the chat shows for a waiting file this tab holds, by file key. */
export const waitingFiles = new Map<
  string,
  {
    preview: string | null;
    progress: number | null;
    status: "uploading" | "failed" | "ready";
    imageStyle: string;
  }
>();
/** Files this tab stored or read; `saved` once their bytes are in storage. */
const kept = new Map<string, { written: Promise<void>; saved: boolean }>();

/** Starts with the time, so orphaned bytes show their age. */
export const newFileKey = () =>
  Date.now().toString(16).padStart(12, "0") +
  Array.from(crypto.getRandomValues(new Uint8Array(10)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");

/** Store a file's bytes, unless only this tab can hold them. */
export function keepBytes(key: string, file: File): void {
  if (file.size > KEEP_MAX_BYTES) return;
  const entry = { written: Promise.resolve(), saved: false };
  entry.written = saveCrop(PREFIX + key, file).then(
    () => void (entry.saved = true),
    () => {},
  );
  kept.set(key, entry);
}
export const bytesSaved = (key: string) => !!kept.get(key)?.saved;

export async function loadBytes(key: string): Promise<File | null> {
  const blob = await readCrop(PREFIX + key).catch(() => null);
  if (!blob) return null;
  kept.set(key, { written: Promise.resolve(), saved: true });
  return blob as File;
}

export function dropBytes(key: string): void {
  void (kept.get(key)?.written ?? Promise.resolve())
    .then(() => {
      kept.delete(key);
      return removeCrop(PREFIX + key);
    })
    .catch(() => {});
}

/** Delete day-old bytes that no saved message uses. */
export async function sweepBytes(used: ReadonlySet<string>): Promise<void> {
  const oldest = Date.now() - ORPHAN_AGE_MS;
  for (const id of await listCrops(PREFIX)) {
    const key = id.slice(PREFIX.length);
    if (!used.has(key) && parseInt(key.slice(0, 12), 16) < oldest)
      await removeCrop(id);
  }
}
