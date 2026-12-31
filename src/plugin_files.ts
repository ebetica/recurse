// Pinned local directories and bounded reads from a connected environment.
import {
  BACKGROUND_CONTEXT,
  withAbortSignal,
  type Context,
} from "@earendil-works/chord/context";
import { abortable } from "./utils";
import { dirname } from "node:path";
import {
  openProcess,
  type Connection,
  type RemoteProcess,
} from "@earendil-works/pi-env";
import { ENVIRONMENT_GIT_ENV } from "./git_env";
import type {
  BinaryReader,
  ExecutionEnv,
  FileInfo,
} from "@earendil-works/pi-durable/env";
export {
  entriesAt,
  lstatAt,
  mkdirAt,
  openAt,
  renameAt,
  unlinkAt,
  atomicJson,
  readJson,
  flockExclusive,
  TreeLifecycleBusy,
  procStat,
} from "./utils";
export { retirePath } from "./utils/trash-sweep";
export { CHECKOUT_ROOT } from "./build_dir";
export { findGit, gitMissing } from "./git_available";

const writing = new Map<string, Promise<void>>();
/** In-process writers in different plugin builds must wait on the same path. */
export function withFileLock<T>(
  path: string,
  work: () => Promise<T>,
): Promise<T> {
  const prior = writing.get(path) ?? Promise.resolve();
  const result = prior.then(work);
  const done = () => {
    if (writing.get(path) === tail) writing.delete(path);
  };
  const tail = result.then(done, done);
  writing.set(path, tail);
  return result;
}

const PAGE = 128;
export async function listFiles(
  files: ExecutionEnv,
  dir: string,
  max: number,
  context: Context,
) {
  const opened = await files.openDirReader(dir, context);
  if (!opened.ok) return opened.error.code === "not_found" ? [] : null;
  const found: FileInfo[] = [];
  try {
    while (found.length < max) {
      const page = await opened.value.next(
        Math.min(PAGE, max - found.length),
        context,
      );
      if (!page.ok) return null;
      found.push(...page.value.entries.slice(0, max - found.length));
      if (page.value.done) break;
    }
  } finally {
    await opened.value.close(BACKGROUND_CONTEXT);
  }
  return found;
}
export async function readPrefix(
  files: ExecutionEnv,
  path: string,
  max: number,
  context: Context,
) {
  const opened = await files.openBinaryReader(
    path,
    { noFollow: true },
    context,
  );
  if (!opened.ok) return opened.error.code === "not_found" ? "missing" : null;
  try {
    const info = await opened.value.info(context);
    if (!info.ok || info.value.kind !== "file") return null;
    const bytes = await opened.value.read(
      0,
      Math.min(max, info.value.size),
      context,
    );
    // The environment's reply is not trusted to respect the cap.
    if (!bytes.ok || bytes.value.length > max) return null;
    return { bytes: bytes.value, size: info.value.size };
  } finally {
    await opened.value.close(BACKGROUND_CONTEXT);
  }
}

const FILE_MS = 15_000;

/** Bytes kept up to a cap; `add` is false once they passed it. */
class Sink {
  #parts: Uint8Array[] = [];
  #size = 0;
  over = false;
  constructor(private readonly max: number) {}
  add(bytes: Uint8Array): boolean {
    this.#size += bytes.length;
    if (this.#size > this.max) this.over = true;
    else this.#parts.push(bytes.slice());
    return !this.over;
  }
  bytes(): Uint8Array {
    const all = new Uint8Array(this.#size);
    let at = 0;
    for (const part of this.#parts) {
      all.set(part, at);
      at += part.length;
    }
    return all;
  }
}

/** File operations and bounded, binary-safe commands on a connected environment. */
export abstract class RemoteFiles {
  abstract files(): ExecutionEnv | null;
  abstract connection(): Connection | undefined;

  /** Run Git `argv` (no shell) in home's data folder with only
   * ENVIRONMENT_GIT_ENV and `env`, nothing inherited from home. Null when
   * home is not connected or the program outlives `ms`; `over` when stdout
   * or stderr passed `max` bytes (the program is then stopped). */
  async run(
    argv: readonly string[],
    env: Record<string, string>,
    max: number,
    ms: number,
    input?: string,
  ): Promise<
    { code: number; stdout: Uint8Array; stderr: Uint8Array } | "over" | null
  > {
    const files = this.files();
    if (!files) return null;
    const connection = this.connection();
    if (!connection) return null;
    const { cwd } = files;
    const out = new Sink(max);
    const err = new Sink(max);
    let proc: RemoteProcess | null = null;
    let done = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = () => {
      done = true;
      proc?.close();
    };
    const work = (async () => {
      proc = await openProcess(connection, {
        cwd,
        argv,
        env: { ...ENVIRONMENT_GIT_ENV, ...env },
        inheritEnv: false,
        onStdout: (bytes) => out.add(bytes) || stop(),
        onStderr: (bytes) => err.add(bytes) || stop(),
      });
      if (done) proc.close();
      else if (input !== undefined) {
        proc.write(input);
        proc.closeStdin();
      }
      return proc.exited;
    })();
    try {
      const code = await Promise.race([
        work,
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), ms);
        }),
      ]);
      if (out.over || err.over) return "over";
      if (code === null) return null;
      return { code, stdout: out.bytes(), stderr: err.bytes() };
    } catch {
      return out.over || err.over ? "over" : null;
    } finally {
      clearTimeout(timer);
      stop();
      void work.catch(() => {});
    }
  }

  /** Whether home answers now. */
  get connected(): boolean {
    return this.files() !== null;
  }

  private async within<T>(
    work: (files: ExecutionEnv, context: Context) => Promise<T>,
    fallback: T,
  ): Promise<T> {
    try {
      const files = this.files();
      if (!files) return fallback;
      const signal = AbortSignal.timeout(FILE_MS);
      return await abortable(
        work(files, withAbortSignal(signal, BACKGROUND_CONTEXT)),
        signal,
      );
    } catch {
      return fallback;
    }
  }

  /** Up to `max` entries of `dir`, read a page at a time; null when home is
   * not connected, empty when `dir` is missing. */
  list(dir: string, max: number): Promise<FileInfo[] | null> {
    return this.within(async (files, context) => {
      return listFiles(files, dir, max, context);
    }, null);
  }

  /** The first `max` bytes of regular file `path` (never through a
   * symlink) and its size; null when missing, not a file or unreachable. */
  async read(
    path: string,
    max: number,
  ): Promise<{ bytes: Uint8Array; size: number } | null> {
    const found = await this.load(path, max);
    return found === "missing" ? null : found;
  }

  /** As `read`, but "missing" only when home confirmed `path` does not
   * exist; null for any other failure, a non-file or a timeout. */
  load(
    path: string,
    max: number,
  ): Promise<{ bytes: Uint8Array; size: number } | "missing" | null> {
    return this.within<{ bytes: Uint8Array; size: number } | "missing" | null>(
      async (files, context) => {
        return readPrefix(files, path, max, context);
      },
      null,
    );
  }

  /** The size of file `path`: 0 when missing, null when unreachable. */
  size(path: string): Promise<number | null> {
    return this.within(async (files, context) => {
      const info = await files.fileInfo(path, context);
      if (info.ok) return info.value.kind === "file" ? info.value.size : null;
      return info.error.code === "not_found" ? 0 : null;
    }, null);
  }

  /** Append `bytes` to `path` (or replace it when `fresh`), making its
   * folder; false when home is unreachable or refused it. */
  append(path: string, bytes: Uint8Array, fresh = false): Promise<boolean> {
    return this.within(async (files, context) => {
      const made = await files.createDir(
        dirname(path),
        { recursive: true },
        context,
      );
      if (!made.ok) return false;
      const done = fresh
        ? await files.writeFile(path, bytes, context)
        : await files.appendFile(path, bytes, context);
      return done.ok;
    }, false);
  }

  /** What `path` is (never through a symlink): "missing" when home confirmed
   * it does not exist, null when unreachable. */
  kind(path: string): Promise<FileInfo["kind"] | "missing" | null> {
    return this.within<FileInfo["kind"] | "missing" | null>(
      async (files, context) => {
        const info = await files.fileInfo(path, context);
        if (info.ok) return info.value.kind;
        return info.error.code === "not_found" ? "missing" : null;
      },
      null,
    );
  }

  /** Delete `path` (missing is fine; a folder only when `recursive`);
   * false when unreachable. */
  remove(path: string, recursive = false): Promise<boolean> {
    return this.within(async (files, context) => {
      return (await files.remove(path, { force: true, recursive }, context)).ok;
    }, false);
  }

  /** Rename `from` to `to`, making its folder; false when unreachable or
   * refused. */
  rename(from: string, to: string): Promise<boolean> {
    return this.within(async (files, context) => {
      const folder = dirname(to);
      if (!(await files.createDir(folder, { recursive: true }, context)).ok)
        return false;
      return (await files.renameFile(from, to, context)).ok;
    }, false);
  }

  /** Open regular file `path` (never through a symlink) for reads; the
   * caller closes it. Null when missing, not a file or unreachable. */
  async open(
    path: string,
  ): Promise<{ reader: BinaryReader; size: number } | null> {
    const files = this.files();
    if (files === null) return null;
    const context = BACKGROUND_CONTEXT;
    const opened = await files.openBinaryReader(
      path,
      { noFollow: true },
      context,
    );
    if (!opened.ok) return null;
    const info = await opened.value.info(context);
    if (!info.ok || info.value.kind !== "file") {
      await opened.value.close(BACKGROUND_CONTEXT);
      return null;
    }
    return { reader: opened.value, size: info.value.size };
  }

  /** Make folder `path` and its parents; false when unreachable. */
  ensureDir(path: string): Promise<boolean> {
    return this.within(async (files, context) => {
      return (await files.createDir(path, { recursive: true }, context)).ok;
    }, false);
  }
}
