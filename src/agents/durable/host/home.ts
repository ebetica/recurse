// The default environment ("home") when it is a remote environment: server code reads
// and writes agents' files in its data folder through one pi-env connection
// there, never node:fs. Every read is bounded; a home that is not connected
// reads as unavailable, never as the server's own copy.
import {
  BACKGROUND_CONTEXT,
  withAbortSignal,
  type Context,
} from "@earendil-works/chord/context";
import {
  openProcess,
  RemoteExecutionEnv,
  type RemoteProcess,
} from "@earendil-works/pi-env";
import type { BinaryReader, FileInfo } from "@earendil-works/pi-durable/env";
import { open } from "node:fs/promises";
import { dirname, isAbsolute, join, relative } from "node:path";
import {
  asConnection,
  ENVIRONMENT_GIT_ENV,
  type EnvironmentClient,
} from "../../../environments";

/** The connection's agent id on home; a leading "_" is never a conversation id. */
export const HOME_AGENT = "_home";
const PAGE = 128;
const MAX_PATH = 4096;

/** Home's data folder goes into every prompt: only an absolute path of at
 * most 4096 characters with no control or line-separator characters. */
export function usablePath(path: string | undefined): path is string {
  return (
    typeof path === "string" &&
    path.startsWith("/") &&
    path.length <= MAX_PATH &&
    !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(path)
  );
}
const MIRROR_CHUNK = 1024 * 1024;
const MAX_MISSED = 1000;
const FILE_MS = 15_000;

/** `work`'s result, or `fallback` when it fails or outlives FILE_MS. At the
 * deadline `work`'s context aborts, so its calls not yet sent to home are
 * never sent; one home already received may still land late, so callers
 * treat `fallback` as unknown, never as "did not happen". */
async function within<T>(
  work: (context: Context) => Promise<T>,
  fallback: T,
): Promise<T> {
  const signal = AbortSignal.timeout(FILE_MS);
  let release = () => {};
  try {
    return await Promise.race([
      work(withAbortSignal(signal, BACKGROUND_CONTEXT)).catch(() => fallback),
      new Promise<T>((resolve) => {
        const done = () => resolve(fallback);
        signal.addEventListener("abort", done, { once: true });
        release = () => signal.removeEventListener("abort", done);
      }),
    ]);
  } finally {
    release();
  }
}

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

export class Home {
  #files: RemoteExecutionEnv | null = null;
  #mirrors = new Map<string, { again: boolean }>();
  /** Copies home was unreachable for, retried by the next copy. */
  #missed = new Map<string, string>();
  #retrying = false;
  #data: string | null = null;

  constructor(
    readonly label: string,
    private readonly client: EnvironmentClient,
  ) {}

  /** Home's data folder, as last reported; null before it ever connected. */
  get dataDir(): string | null {
    this.#current();
    return this.#data;
  }

  /** Home's Bun and Recurse install, as its welcome reports; null when
   * not connected. */
  get install(): { bun: string; root: string } | null {
    const state = this.client.state;
    if (this.#current() === null || state.state !== "connected") return null;
    const install = state.welcome.install;
    return install && usablePath(install.bun) && usablePath(install.root)
      ? install
      : null;
  }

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
    if (this.#current() === null) return null;
    const cwd = this.#data!;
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
      proc = await openProcess(
        asConnection(this.client.connection(HOME_AGENT)),
        {
          cwd,
          argv,
          env: { ...ENVIRONMENT_GIT_ENV, ...env },
          inheritEnv: false,
          onStdout: (bytes) => out.add(bytes) || stop(),
          onStderr: (bytes) => err.add(bytes) || stop(),
        },
      );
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
    return this.#current() !== null;
  }

  #current(): RemoteExecutionEnv | null {
    const state = this.client.state;
    if (state.state !== "connected" || !usablePath(state.welcome.data))
      return null;
    if (this.#files === null || this.#data !== state.welcome.data) {
      this.#data = state.welcome.data;
      this.#files = new RemoteExecutionEnv({
        connection: asConnection(this.client.connection(HOME_AGENT)),
        id: `pi-env:machine:${this.label}`,
        cwd: state.welcome.data,
      });
    }
    return this.#files;
  }

  /** Up to `max` entries of `dir`, read a page at a time; null when home is
   * not connected, empty when `dir` is missing. */
  list(dir: string, max: number): Promise<FileInfo[] | null> {
    return within(async (context) => {
      const files = this.#current();
      if (files === null) return null;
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
    return within<{ bytes: Uint8Array; size: number } | "missing" | null>(
      async (context) => {
        const files = this.#current();
        if (files === null) return null;
        const opened = await files.openBinaryReader(
          path,
          { noFollow: true },
          context,
        );
        if (!opened.ok)
          return opened.error.code === "not_found" ? "missing" : null;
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
      },
      null,
    );
  }

  /** The size of file `path`: 0 when missing, null when unreachable. */
  size(path: string): Promise<number | null> {
    return within(async (context) => {
      const files = this.#current();
      if (files === null) return null;
      const info = await files.fileInfo(path, context);
      if (info.ok) return info.value.kind === "file" ? info.value.size : null;
      return info.error.code === "not_found" ? 0 : null;
    }, null);
  }

  /** Append `bytes` to `path` (or replace it when `fresh`), making its
   * folder; false when home is unreachable or refused it. */
  append(path: string, bytes: Uint8Array, fresh = false): Promise<boolean> {
    return within(async (context) => {
      const files = this.#current();
      if (files === null) return false;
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
    return within<FileInfo["kind"] | "missing" | null>(async (context) => {
      const files = this.#current();
      if (files === null) return null;
      const info = await files.fileInfo(path, context);
      if (info.ok) return info.value.kind;
      return info.error.code === "not_found" ? "missing" : null;
    }, null);
  }

  /** Delete `path` (missing is fine; a folder only when `recursive`);
   * false when unreachable. */
  remove(path: string, recursive = false): Promise<boolean> {
    return within(async (context) => {
      const files = this.#current();
      if (files === null) return false;
      return (await files.remove(path, { force: true, recursive }, context)).ok;
    }, false);
  }

  /** Rename `from` to `to`; false when unreachable or refused. */
  rename(from: string, to: string): Promise<boolean> {
    return within(async (context) => {
      const files = this.#current();
      if (files === null) return false;
      return (await files.renameFile(from, to, context)).ok;
    }, false);
  }

  /** Open regular file `path` (never through a symlink) for reads; the
   * caller closes it. Null when missing, not a file or unreachable. */
  async open(
    path: string,
  ): Promise<{ reader: BinaryReader; size: number } | null> {
    const files = this.#current();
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

  /** Copy the server's transcript `local` (under `dataDir`) to the same
   * place in home's data folder: new bytes are appended a chunk at a time, a
   * shorter file is copied afresh. Runs once per file at a time; a call
   * during a copy repeats it after; one home missed is retried later. */
  mirror(local: string, dataDir: string): void {
    const rel = relative(dataDir, local);
    if (rel.startsWith("..") || isAbsolute(rel)) return;
    this.#missed.delete(local);
    if (this.connected) void this.#retry();
    const queued = this.#mirrors.get(local);
    if (queued) {
      queued.again = true;
      return;
    }
    const entry = { again: false };
    this.#mirrors.set(local, entry);
    void (async () => {
      try {
        do {
          entry.again = false;
          const data = this.dataDir;
          if (data === null || !(await this.#copy(local, join(data, rel)))) {
            this.#miss(local, dataDir);
            return;
          }
        } while (entry.again);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT")
          this.#miss(local, dataDir);
      } finally {
        this.#mirrors.delete(local);
      }
    })();
  }

  /** Retry missed copies one at a time; one drain runs at once. */
  async #retry(): Promise<void> {
    if (this.#retrying) return;
    this.#retrying = true;
    try {
      const missed = [...this.#missed];
      this.#missed.clear();
      for (const [local, dataDir] of missed) {
        // A copy of this file already running covers it.
        if (this.#mirrors.has(local)) continue;
        const entry = { again: false };
        this.#mirrors.set(local, entry);
        const rel = relative(dataDir, local);
        try {
          do {
            entry.again = false;
            const data = this.dataDir;
            if (data === null || !(await this.#copy(local, join(data, rel)))) {
              this.#miss(local, dataDir);
              break;
            }
          } while (entry.again);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT")
            this.#miss(local, dataDir);
        } finally {
          this.#mirrors.delete(local);
        }
      }
    } finally {
      this.#retrying = false;
    }
  }

  #miss(local: string, dataDir: string): void {
    this.#missed.set(local, dataDir);
    if (this.#missed.size > MAX_MISSED)
      this.#missed.delete(this.#missed.keys().next().value!);
  }

  /** False when home stopped answering part-way. */
  async #copy(local: string, remote: string): Promise<boolean> {
    const handle = await open(local, "r");
    try {
      const size = (await handle.stat()).size;
      let at = await this.size(remote);
      if (at === null) return false;
      let fresh = at > size;
      if (fresh) at = 0;
      while (at < size || fresh) {
        const chunk = new Uint8Array(Math.min(MIRROR_CHUNK, size - at));
        const { bytesRead } = await handle.read(chunk, 0, chunk.length, at);
        if (!(await this.append(remote, chunk.subarray(0, bytesRead), fresh)))
          return false;
        fresh = false;
        at += bytesRead;
        if (bytesRead === 0) return true;
      }
      return true;
    } finally {
      await handle.close();
    }
  }

  /** Make folder `path` and its parents; false when unreachable. */
  ensureDir(path: string): Promise<boolean> {
    return within(async (context) => {
      const files = this.#current();
      if (files === null) return false;
      return (await files.createDir(path, { recursive: true }, context)).ok;
    }, false);
  }
}
