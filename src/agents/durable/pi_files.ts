// Pi's sign-in (auth.json) and catalog (models-store.json) files, async I/O
// only so the server thread never blocks on disk. Writes take Pi's
// proper-lockfile lock on the same file, serializing with other Pi processes.
// Reads are cached by file revision; concurrent readers share one reload.
import lockfile from "proper-lockfile";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type {
  Credential,
  CredentialStore,
  ModelsStore,
  ModelsStoreEntry,
} from "@earendil-works/pi-ai";
import { resolveConfigValue } from "../../../node_modules/@earendil-works/pi-coding-agent/dist/core/resolve-config-value.js";
import { raceWithAbortSignal } from "../../../node_modules/@earendil-works/pi-coding-agent/dist/utils/abort.js";
import { atomicJson, pyResolve } from "../../utils";

type Options = { signal?: AbortSignal };
type Locked<T> = { result: T; next?: string };
const STALE_MS = 30_000;
const WRITE = { encoding: "utf-8", mode: 0o600 } as const;

async function acquire(
  path: string,
  signal: AbortSignal | undefined,
  onCompromised: (error: Error) => void,
): Promise<() => Promise<void>> {
  const deadline = Date.now() + STALE_MS;
  for (let retry = 0; ; retry++) {
    signal?.throwIfAborted();
    try {
      const release = await lockfile.lock(path, {
        // Bun's realpath can append " (deleted)" during a concurrent rename.
        realpath: false,
        retries: 0,
        stale: STALE_MS,
        onCompromised,
      });
      if (signal?.aborted) {
        await release();
        signal.throwIfAborted();
      }
      return release;
    } catch (error) {
      signal?.throwIfAborted();
      const remaining = deadline - Date.now();
      if ((error as { code?: string }).code !== "ELOCKED" || remaining <= 0)
        throw error;
      const base = Math.min(10 * 2 ** retry, 1_000);
      await sleep(
        Math.min(Math.round(base * (1 + Math.random())), remaining),
        undefined,
        { signal },
      );
    }
  }
}

/** Pi's FileAuthStorageBackend.withLockAsync without synchronous file I/O; reads (`create` false) never create a missing file. */
export async function withFileLock<T>(
  path: string,
  fn: (current: string | undefined) => Promise<Locked<T>>,
  options?: Options,
  create = true,
): Promise<T> {
  const signal = options?.signal;
  signal?.throwIfAborted();
  path = await pyResolve(path);
  if (create) {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFile(path, "{}", { ...WRITE, flag: "wx" }).catch((error) => {
      if (error.code !== "EEXIST") throw error;
    });
  }
  let compromised: Error | undefined;
  const check = () => {
    if (compromised) throw compromised;
  };
  let release: () => Promise<void>;
  try {
    release = await acquire(path, signal, (error) => {
      compromised = error ?? new Error("Auth storage lock was compromised");
    });
  } catch (error) {
    if (create || (error as { code?: string }).code !== "ENOENT") throw error;
    return (await fn(undefined)).result;
  }
  try {
    check();
    signal?.throwIfAborted();
    const current = await readFile(path, "utf-8").catch((error) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    const { result, next } = await fn(current);
    check();
    signal?.throwIfAborted();
    if (next !== undefined) await atomicJson(path, next);
    check();
    return result;
  } finally {
    await release().catch(() => {});
  }
}

async function revision(path: string): Promise<string | undefined> {
  try {
    const s = await stat(path, { bigint: true });
    return `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
  } catch {
    return undefined;
  }
}

/** One locked JSON object file, cached by revision. */
class JsonFile<V> {
  private data: Record<string, V> = {};
  private revision?: string;
  private reload?: Promise<Record<string, V>>;

  constructor(
    readonly path: string,
    private readonly keepOnFailure: boolean,
  ) {}

  private parse(content: string | undefined): Record<string, V> {
    return content ? JSON.parse(content.replace(/^\uFEFF/, "")) : {};
  }

  async latest(options?: Options): Promise<Record<string, V>> {
    options?.signal?.throwIfAborted();
    const current = await revision(this.path);
    if (current !== undefined && current === this.revision) return this.data;
    this.reload ??= withFileLock(
      this.path,
      async (content) => {
        const data = this.parse(content);
        this.data = data;
        this.revision =
          content === undefined ? undefined : await revision(this.path);
        return { result: data };
      },
      undefined,
      false,
    ).finally(() => {
      this.reload = undefined;
    });
    const reload = raceWithAbortSignal(this.reload, options?.signal);
    return this.keepOnFailure && !options?.signal
      ? reload.catch(() => this.data)
      : reload;
  }

  /** Run `fn` on the locked contents; it returns the result and any new data. */
  async update<T>(
    fn: (data: Record<string, V>) => Promise<{ result: T; next?: object }>,
    options?: Options,
  ): Promise<T> {
    let latest: Record<string, V> | undefined;
    let unchanged: string | undefined;
    const result = await withFileLock(
      this.path,
      async (content) => {
        const data = this.parse(content);
        const { result, next } = await fn(data);
        latest = (next as Record<string, V> | undefined) ?? data;
        if (next === undefined) unchanged = await revision(this.path);
        return {
          result,
          next: next === undefined ? undefined : JSON.stringify(next, null, 2),
        };
      },
      options,
    );
    this.data = latest!;
    this.revision = unchanged;
    return result;
  }
}

/** Pi's AuthStorage over auth.json, with asynchronous I/O. */
export class FileSignIns implements CredentialStore {
  private readonly file: JsonFile<Credential>;

  constructor(path: string) {
    this.file = new JsonFile(resolve(path), true);
  }

  static create(path: string): FileSignIns {
    return new FileSignIns(path);
  }

  async read(provider: string, options?: Options) {
    const credential = (await this.file.latest(options))[provider];
    options?.signal?.throwIfAborted();
    if (credential?.type !== "api_key" || credential.key === undefined)
      return credential;
    return {
      ...credential,
      key: resolveConfigValue(credential.key, credential.env),
    };
  }

  async list(options?: Options) {
    const entries = Object.entries(await this.file.latest(options));
    options?.signal?.throwIfAborted();
    return entries.map(([providerId, credential]) => ({
      providerId,
      type: credential.type,
    }));
  }

  modify(
    provider: string,
    fn: (current: Credential | undefined) => Promise<Credential | undefined>,
    options?: Options,
  ) {
    return this.file.update(async (data) => {
      const next = await fn(data[provider]);
      return next === undefined
        ? { result: data[provider] }
        : { result: next, next: { ...data, [provider]: next } };
    }, options);
  }

  deletePrefix(prefix: string) {
    return this.file.update(async (data) => {
      const ids = Object.keys(data).filter((id) => id.startsWith(prefix));
      for (const id of ids) delete data[id];
      return { result: undefined, next: ids.length ? data : undefined };
    });
  }

  delete(provider: string, options?: Options) {
    return this.file.update(async (data) => {
      delete data[provider];
      return { result: undefined, next: data };
    }, options);
  }
}

/** Pi's FileModelsStore over models-store.json, with asynchronous I/O. */
export class FileCatalogStore implements ModelsStore {
  private readonly file: JsonFile<ModelsStoreEntry>;

  constructor(path: string) {
    this.file = new JsonFile(resolve(path), false);
  }

  async read(provider: string, options?: Options) {
    const entry = (await this.file.latest(options))[provider];
    options?.signal?.throwIfAborted();
    return entry ? structuredClone(entry) : undefined;
  }

  write(provider: string, entry: ModelsStoreEntry, options?: Options) {
    return this.file.update(
      async (data) => ({
        result: undefined,
        next: { ...data, [provider]: structuredClone(entry) },
      }),
      options,
    );
  }

  delete(provider: string, options?: Options) {
    return this.file.update(async (data) => {
      delete data[provider];
      return { result: undefined, next: data };
    }, options);
  }
}
