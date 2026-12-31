// Uploads sent in parts, for files too large for one request. The browser
// names each upload with a random id, which becomes the file's id. Bytes are
// staged in one folder under the data folder, outside any conversation, so an
// upload continues after a restart or once its draft became an agent.
import { createHash, type Hash } from "node:crypto";
import { constants } from "node:fs";
import {
  mkdir,
  open,
  readdir,
  stat,
  unlink,
  writeFile,
  readFile,
  rename,
  utimes,
} from "node:fs/promises";
import { basename, join } from "node:path";
import { AttachmentError, displayName, type Manifest } from "./base";
import { describe } from "./preview";
import {
  fileExtension,
  uploadChunks,
  type StagedUpload,
  type UploadSource,
} from "./publish";
import { writeAll } from "./store";
import { DiskFull } from "./upload_admission";

const BATCH = 1024 * 1024;
const SUFFIX = ".upload";
const READ = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
const APPEND =
  constants.O_WRONLY |
  constants.O_CREAT |
  constants.O_APPEND |
  (constants.O_NOFOLLOW ?? 0);
/** A request that sends no bytes for this long ends, freeing its slot. */
const IDLE_MS = 60_000;
/** Bytes of an upload nobody continued are deleted after this long. */
const KEEP_MS = 24 * 60 * 60 * 1000;

export interface UploadPart {
  /** 32 random hex digits from the browser. */
  readonly id: string;
  /** Size of the whole file. */
  readonly size: number;
  /** Where this part starts; null only asks how much has arrived. */
  readonly offset: number | null;
  /** Throws when the disk has no room for `bytes` more. */
  room(bytes: number): Promise<void>;
}

/** The part does not start where the stored bytes end. */
export class PartConflict extends AttachmentError {}

interface Entry {
  received: number;
  readonly digest: Hash;
}
interface Turn {
  readonly stop: AbortController;
  readonly done: Promise<void>;
}

export class PartialUploads {
  private readonly entries = new Map<string, Entry>();
  private readonly turns = new Map<string, Turn>();

  constructor(private readonly dir: string) {}

  /** Store one part, and `commit` the file once all of it is here; before
   * that the answer is `{ received }`, the bytes stored so far. */
  async add(
    part: UploadPart,
    data: UploadSource,
    filename: string,
    target:
      | { collection: string; owner: string }
      | { path: string; label: string; owner: string; overwrite: boolean },
    commit: (staged: StagedUpload, overwrite: boolean) => Promise<Manifest>,
  ): Promise<Manifest> {
    const { id, size, offset } = part;
    const display = displayName(basename(filename || ""));
    const ext = fileExtension(filename);
    const workspace = "path" in target;
    const collection = workspace ? this.dir : target.collection;
    const processPart = async (signal?: AbortSignal) => {
      // Workspace files lack an attachment manifest: keep their destination
      // beside the staged bytes and rename it on commit for lost responses.
      const key = this.path(id) + ".target";
      const done = key + ".done";
      const destination = workspace
        ? [target.owner, target.label, target.path, size]
        : null;
      const binding = destination && JSON.stringify(destination);
      const exclusive = destination && JSON.stringify([...destination, false]);
      const read = (name: string) =>
        readFile(name, "utf8").catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return null;
          throw error;
        });
      const receipt = await read(done);
      const stored = receipt ?? (await read(key));
      if (stored !== null && stored !== binding && stored !== exclusive)
        throw new PartConflict("this upload belongs to another file");
      if (receipt !== null) return { ok: true };
      const saved =
        !workspace && (await describe(collection, target.owner, id));
      if (saved) return { ...saved, ext };
      if (offset === null) {
        const received =
          (await stat(this.path(id)).catch(() => null))?.size ?? 0;
        if (workspace && !stored && received)
          throw new PartConflict("this upload belongs to an attachment");
        if (received > size)
          throw new PartConflict("the upload is larger than it said");
        await part.room(size - received);
        return { received };
      }
      const overwrite =
        stored !== null ? stored === binding : !workspace || target.overwrite;
      if (binding && stored === null) {
        if (await stat(this.path(id)).catch(() => null))
          throw new PartConflict("this upload belongs to an attachment");
        await mkdir(this.dir, { recursive: true, mode: 0o700 });
        await writeFile(key, overwrite ? binding : exclusive!, {
          flag: "wx",
          mode: 0o600,
        });
      }
      const entry = await this.stored(id, size);
      try {
        await part.room(size - entry.received);
        if (offset !== entry.received)
          throw new PartConflict("this part does not continue the upload");
        await this.append(id, entry, data, size, signal!);
      } catch (error) {
        if (error instanceof DiskFull) await this.forget(id);
        throw error;
      }
      if (entry.received < size || signal!.aborted)
        return { received: entry.received };
      const file = await open(this.path(id), READ).catch(() => null);
      const prefix = new Uint8Array(16);
      let length = 0;
      try {
        if (file && (await file.stat()).size === size)
          length = (await file.read(prefix, 0, 16, 0)).bytesRead;
      } finally {
        await file?.close();
      }
      if (!length) {
        await this.forget(id);
        return { received: 0 };
      }
      const manifest = await commit(
        {
          collection,
          dir: this.dir,
          tmp: id + SUFFIX,
          id,
          ext,
          display,
          size,
          sha256: entry.digest.copy().digest("hex"),
          prefix: prefix.subarray(0, length),
        },
        overwrite,
      );
      if (workspace) {
        await rename(key, done);
        await utimes(done, new Date(), new Date());
      }
      await this.forget(id);
      return manifest;
    };
    return offset === null ? processPart() : this.inTurn(id, processPart);
  }

  /** Stop an upload and delete its bytes; false when there are none. */
  async drop(id: string): Promise<boolean> {
    return this.inTurn(id, async () => {
      if (!(await stat(this.path(id)).catch(() => null))) return false;
      await this.forget(id);
      return true;
    });
  }

  /** Delete the bytes of uploads nobody continued. */
  async sweep(now = Date.now()): Promise<void> {
    for (const name of await readdir(this.dir).catch(() => [])) {
      const id = name.split(".")[0]!;
      if (this.turns.has(id)) continue;
      if (
        name.endsWith(".target") &&
        (await stat(this.path(id)).catch(() => null))
      )
        continue;
      const info = await stat(join(this.dir, name)).catch(() => null);
      if (info && now - info.mtimeMs > KEEP_MS)
        await this.inTurn(id, async () => {
          if (name.endsWith(".done")) await unlink(join(this.dir, name));
          else await this.forget(id);
        }).catch(() => {});
    }
  }

  /** Run `work` alone for `id`, first stopping a request that came before. */
  private async inTurn<T>(
    id: string,
    work: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const before = this.turns.get(id);
    before?.stop.abort();
    const stop = new AbortController();
    const run = (before?.done ?? Promise.resolve()).then(() => {
      if (stop.signal.aborted)
        throw new PartConflict("a newer request continues this upload");
      return work(stop.signal);
    });
    const turn = { stop, done: run.then(() => {}).catch(() => {}) };
    this.turns.set(id, turn);
    try {
      return await run;
    } finally {
      if (this.turns.get(id) === turn) this.turns.delete(id);
    }
  }

  private path(id: string): string {
    return join(this.dir, id + SUFFIX);
  }

  /** What has arrived; after a restart, by reading the stored bytes again. */
  private async stored(id: string, size: number): Promise<Entry> {
    const known = this.entries.get(id);
    if (known) return known;
    const entry: Entry = { received: 0, digest: createHash("sha256") };
    const file = await open(this.path(id), READ).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        throw error;
      },
    );
    if (!file) return entry;
    try {
      const length = (await file.stat()).size;
      if (length > size) {
        await this.forget(id);
        return entry;
      }
      const buffer = new Uint8Array(BATCH);
      while (entry.received < length) {
        const { bytesRead } = await file.read(buffer, 0, BATCH, null);
        if (!bytesRead) throw new Error("staged upload ended early");
        entry.digest.update(buffer.subarray(0, bytesRead));
        entry.received += bytesRead;
      }
    } finally {
      await file.close();
    }
    if (entry.received) this.entries.set(id, entry);
    return entry;
  }

  private async append(
    id: string,
    entry: Entry,
    data: UploadSource,
    size: number,
    signal: AbortSignal,
  ): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const file = await open(this.path(id), APPEND, 0o600);
    this.entries.set(id, entry);
    const source = uploadChunks(data);
    const stop = () => void source.stop();
    signal.addEventListener("abort", stop);
    const batch = new Uint8Array(BATCH);
    let filled = 0;
    const flush = async () => {
      if (!filled) return;
      const bytes = batch.subarray(0, filled);
      try {
        await writeAll(file, bytes);
      } catch (error) {
        // The next request reads what did arrive.
        this.entries.delete(id);
        throw error;
      }
      entry.digest.update(bytes);
      entry.received += filled;
      filled = 0;
    };
    try {
      for (;;) {
        const idle = setTimeout(stop, IDLE_MS);
        const chunk = await source.read().finally(() => clearTimeout(idle));
        if (!chunk.length) break;
        if (entry.received + filled + chunk.length > size)
          throw new AttachmentError("the upload is larger than it said");
        for (let at = 0; at < chunk.length; ) {
          const take = Math.min(BATCH - filled, chunk.length - at);
          batch.set(chunk.subarray(at, at + take), filled);
          filled += take;
          at += take;
          if (filled === BATCH) await flush();
        }
      }
      await flush();
    } finally {
      signal.removeEventListener("abort", stop);
      stop();
      await file.close();
    }
  }

  private async forget(id: string): Promise<void> {
    this.entries.delete(id);
    await unlink(this.path(id)).catch(() => {});
    await unlink(this.path(id) + ".target").catch(() => {});
  }
}
