// The owner's Explorer for an agent on another environment via the server's
// pi-env connection there (`HOME_AGENT`), never node:fs, with the local bounds,
// a deadline on every call (a timed-out reader is closed and dropped) and 503
// when unreachable. Held readers are capped per conversation and environment.
import { randomUUID } from "node:crypto";
import {
  BACKGROUND_CONTEXT as context,
  withAbortSignal,
  type Context,
} from "@earendil-works/chord/context";
import { RemoteExecutionEnv } from "@earendil-works/pi-env";
import type {
  BinaryReader,
  DirReader,
  FileInfo,
  ExecutionEnv,
} from "@earendil-works/pi-durable/env";
import type { Place } from "../agents/durable/host/places";
import { HOME_AGENT } from "../agents/durable/host";
import { anyAbortSignal } from "../utils";
import {
  EXPLORER_CHUNK_BYTES,
  EXPLORER_DOWNLOAD_BYTES,
  EXPLORER_PAGE_SIZE,
  type ExplorerScope,
  type ExplorerRequests,
} from "./explorer_io";
import type {
  ExplorerListing,
  ExplorerPreview,
} from "../shared/explorer_types";
import { HttpError } from "./router";

const MAX_OPEN = 16;
const MAX_OPEN_PER_OWNER = 4;
const MAX_ERROR_CHARS = 500;
const IDLE_MS = 60_000;
const BUSY_MS = 5_000;
const CALL_MS = 10_000;
const SEARCH_BYTES = 2 * 1024 * 1024;
const SEARCH_RESULTS = 50;
const CHANGED = "The file destination changed; reopen it before saving.";

interface Listing {
  reader: DirReader;
  root: string;
  path: string;
  next?: FileInfo;
}

interface Held<T> {
  owner: string;
  value: T;
  timer: ReturnType<typeof setTimeout>;
  close: (value: T) => void;
  used: number;
}

/** Explorer reads on one connected environment. */
export class RemoteExplorer {
  #files: RemoteExecutionEnv | null = null;
  #welcome: object | null = null;
  #cursors = new Map<string, Held<Listing>>();
  #downloads = new Map<string, Held<BinaryReader>>();
  #saving: Promise<unknown> = Promise.resolve();

  constructor(
    readonly label: string,
    readonly place: Place,
  ) {}

  #env(): RemoteExecutionEnv {
    const state = this.place.state();
    if (!state.connected)
      throw new HttpError(503, `environment ${this.label} is not connected`);
    if (
      this.#files === null ||
      this.#welcome !== (state.session ?? this.place)
    ) {
      this.close();
      this.#welcome = state.session ?? this.place;
      this.#files = new RemoteExecutionEnv({
        connection: this.place.connection(HOME_AGENT),
        id: `pi-env:machine:${this.label}`,
        cwd: state.data ?? "/",
      });
    }
    return this.#files;
  }

  /** Close every held listing and download (environment removed or reconnected). */
  close(): void {
    for (const map of [this.#cursors, this.#downloads] as Map<
      string,
      Held<unknown>
    >[]) {
      for (const held of map.values()) {
        clearTimeout(held.timer);
        held.close(held.value);
      }
      map.clear();
    }
  }

  #hold<T>(
    map: Map<string, Held<T>>,
    owner: string,
    value: T,
    close: (value: T) => void,
  ): string {
    const own = [...map].filter(([, held]) => held.owner === owner);
    // A conversation may replace its own oldest idle reader, never another's.
    const full = own.length >= MAX_OPEN_PER_OWNER ? own[0] : undefined;
    if (
      (full && Date.now() - full[1].used < BUSY_MS) ||
      (!full && map.size >= MAX_OPEN)
    ) {
      close(value);
      throw new HttpError(429, "too many open files; try again shortly");
    }
    if (full) {
      const [oldest, held] = full;
      clearTimeout(held.timer);
      map.delete(oldest);
      close(held.value);
    }
    const token = randomUUID();
    map.set(token, {
      owner,
      value,
      close,
      used: Date.now(),
      timer: this.#expiry(map, token, value, close),
    });
    return token;
  }

  #expiry<T>(
    map: Map<string, Held<T>>,
    token: string,
    value: T,
    close: (value: T) => void,
  ): ReturnType<typeof setTimeout> {
    const timer = setTimeout(() => {
      map.delete(token);
      close(value);
    }, IDLE_MS);
    timer.unref?.();
    return timer;
  }

  /** Mark a held entry in use: its idle timer restarts and it moves last
   * in eviction order. */
  #touch<T>(map: Map<string, Held<T>>, token: string, held: Held<T>): void {
    clearTimeout(held.timer);
    map.delete(token);
    held.used = Date.now();
    held.timer = this.#expiry(map, token, held.value, held.close);
    map.set(token, held);
  }

  #take<T>(map: Map<string, Held<T>>, owner: string, token: string): T {
    const held = map.get(token);
    if (!held || held.owner !== owner)
      throw new HttpError(410, "this listing or download has expired");
    clearTimeout(held.timer);
    map.delete(token);
    return held.value;
  }

  /** The real path of `path` on the environment, or null when it doesn't
   * exist; other failures are a 404 and malformed replies a 503. */
  async realpath(path: string): Promise<string | null> {
    const files = this.#env();
    const found = await this.#within((c) => files.canonicalPath(path, c));
    if (!found.ok) {
      if (found.error.code === "not_found") return null;
      throw new HttpError(404, "file not found");
    }
    const real: unknown = found.value;
    if (
      typeof real !== "string" ||
      !real.startsWith("/") ||
      real.length > 4096 ||
      real.includes("\0")
    )
      throw new HttpError(
        503,
        `environment ${this.label} gave an invalid path`,
      );
    return real;
  }

  async list(scope: ExplorerRequests["list"]): Promise<ExplorerListing> {
    const files = this.#env();
    let open: Listing;
    if (scope.cursor) {
      open = this.#take(this.#cursors, scope.owner, scope.cursor);
    } else {
      const dir = join(scope.root, scope.path);
      const opened = await this.#within((c) => files.openDirReader(dir, c));
      if (!opened.ok)
        throw new HttpError(
          opened.error.code === "not_found" ? 404 : 422,
          brief(opened.error.message),
        );
      open = { reader: opened.value, root: scope.root, path: scope.path };
    }
    const limit = scope.limit ?? EXPLORER_PAGE_SIZE;
    const page = await this.#within((c) =>
      open.reader.next(open.next ? limit : limit + 1, c),
    ).catch((error: unknown) => {
      this.#shut(open.reader);
      throw error;
    });
    if (!page.ok) {
      this.#shut(open.reader);
      throw new HttpError(503, brief(page.error.message));
    }
    const batch = page.value.entries;
    if (open.next) batch.unshift(open.next);
    open.next = batch[limit];
    const entries = batch.slice(0, limit).map((entry) => ({
      name: entry.name,
      type: entry.kind,
      size: entry.size,
      ignored: false,
    }));
    let cursor: string | null = null;
    if (!open.next && page.value.done) this.#shut(open.reader);
    else
      cursor = this.#hold(this.#cursors, scope.owner, open, (held) =>
        this.#shut(held.reader),
      );
    return { root: open.root, path: open.path, entries, cursor };
  }

  async #open(
    path: string,
    signal?: AbortSignal,
  ): Promise<{ reader: BinaryReader; size: number; mtimeMs: number }> {
    const files = this.#env();
    const opened = await this.#within(
      async (c) => {
        const result = await files.openBinaryReader(path, undefined, c);
        if (result.ok && c.abortSignal?.aborted) this.#shut(result.value);
        return result;
      },
      undefined,
      signal,
    );
    if (!opened.ok)
      throw new HttpError(
        opened.error.code === "not_found" ? 404 : 422,
        brief(opened.error.message),
      );
    const reader = opened.value;
    const info = await this.#within(
      (c) => reader.info(c),
      undefined,
      signal,
    ).catch((error: unknown) => {
      this.#shut(reader);
      throw error;
    });
    if (!info.ok || info.value.kind !== "file") {
      this.#shut(reader);
      throw new HttpError(422, "not a file");
    }
    return {
      reader: opened.value,
      size: info.value.size,
      mtimeMs: info.value.mtimeMs,
    };
  }

  /** Read a pinned file up to the cap, returning its size instead if larger. */
  async snapshot(path: string, limit: number, signal: AbortSignal) {
    const { reader, size, mtimeMs } = await this.#open(path, signal);
    try {
      if (!Number.isSafeInteger(size) || size < 0)
        throw new HttpError(503, "invalid file size");
      if (size > limit) return size;
      const data = new Uint8Array(size);
      for (let at = 0; at < size; ) {
        const length = Math.min(size - at, 1024 * 1024);
        const part = await this.#within(
          (c) => reader.read(at, length, c),
          undefined,
          signal,
        );
        if (!part.ok || !part.value.length || part.value.length > length)
          throw new HttpError(503, "the environment did not return the file");
        data.set(part.value, at);
        at += part.value.length;
      }
      const after = await this.#within(
        (c) => reader.info(c),
        undefined,
        signal,
      );
      if (
        !after.ok ||
        after.value.size !== size ||
        after.value.mtimeMs !== mtimeMs
      )
        throw new HttpError(404, "image changed while reading; retry");
      return data;
    } finally {
      this.#shut(reader);
    }
  }

  async preview(
    scope: ExplorerScope & { offset: number },
  ): Promise<ExplorerPreview> {
    const { reader, size, mtimeMs } = await this.#open(
      join(scope.root, scope.path),
    );
    try {
      const length = Math.max(
        0,
        Math.min(EXPLORER_CHUNK_BYTES, size - scope.offset),
      );
      const bytes = await this.#within((c) =>
        reader.read(scope.offset, length, c),
      );
      if (!bytes.ok || bytes.value.length > length)
        throw new HttpError(503, "the environment did not return the file");
      const base = {
        root: scope.root,
        path: scope.path,
        canonicalPath: join(scope.root, scope.path),
        size,
        version: `${size}:${mtimeMs}`,
      };
      let text: string;
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.value);
      } catch {
        return { ...base, kind: "binary", next: null };
      }
      const at = scope.offset + bytes.value.length;
      return { ...base, kind: "text", text, next: at < size ? at : null };
    } finally {
      this.#shut(reader);
    }
  }

  async download(
    scope: ExplorerScope,
  ): Promise<{ token: string; name: string; size: number }> {
    const { reader, size } = await this.#open(join(scope.root, scope.path));
    if (size > EXPLORER_DOWNLOAD_BYTES) {
      this.#shut(reader);
      throw new HttpError(413, "the file is too large to download here");
    }
    const token = this.#hold(this.#downloads, scope.owner, reader, (held) =>
      this.#shut(held),
    );
    return { token, name: scope.path, size };
  }

  async read(
    owner: string,
    token: string,
    offset: number,
    length: number,
  ): Promise<Uint8Array> {
    this.#env();
    const held = this.#downloads.get(token);
    if (!held || held.owner !== owner)
      throw new HttpError(410, "this download has expired");
    this.#touch(this.#downloads, token, held);
    const want = Math.min(length, EXPLORER_CHUNK_BYTES * 4);
    const bytes = await this.#within((c) =>
      held.value.read(offset, want, c),
    ).catch((error: unknown) => {
      if (this.#downloads.get(token) === held) {
        clearTimeout(held.timer);
        this.#downloads.delete(token);
        this.#shut(held.value);
      }
      throw error;
    });
    if (!bytes.ok || bytes.value.length > want)
      throw new HttpError(503, "the environment did not return the file");
    return bytes.value;
  }

  async release(owner: string, token: string): Promise<void> {
    this.#shut(this.#take(this.#downloads, owner, token));
  }

  /** Close a reader in the background under the deadline; never throws. */
  #shut(reader: { close(context: Context): Promise<unknown> }): void {
    void this.#within((c) => reader.close(c)).catch(() => {});
  }

  /** `work` under a CALL_MS deadline; 503 when the environment doesn't answer.
   * `pending` collects the call itself, which may outlive the deadline. */
  async #within<T>(
    work: (context: Context) => Promise<T>,
    pending: Promise<unknown>[] = [],
    request?: AbortSignal,
  ): Promise<T> {
    if (request?.aborted) throw new HttpError(499, "request cancelled");
    const deadline = AbortSignal.timeout(CALL_MS);
    const signal = request ? anyAbortSignal([request, deadline]) : deadline;
    let release = () => {};
    try {
      const call = work(withAbortSignal(signal, context));
      pending.push(call);
      const result = await Promise.race([
        call,
        new Promise<null>((resolve) => {
          const done = () => resolve(null);
          if (signal.aborted) done();
          else signal.addEventListener("abort", done, { once: true });
          release = () => signal.removeEventListener("abort", done);
        }),
      ]);
      if (request?.aborted) throw new HttpError(499, "request cancelled");
      if (result === null)
        throw new HttpError(503, `environment ${this.label} did not answer`);
      return result;
    } finally {
      release();
    }
  }

  /** Save like the local Explorer: refuse a changed version, write a temp
   * file beside it, then rename; one save per environment at a time. */
  save(
    scope: ExplorerScope & {
      text: string;
      version: string | null;
      canonicalPath: string;
      overwrite: boolean;
    },
  ): Promise<ExplorerPreview> {
    // Invariant: the next save starts only once every call of this one,
    // including any past its deadline and the cleanup, has settled.
    const pending: Promise<unknown>[] = [];
    const run = this.#saving.then(() => this.#save(scope, pending));
    this.#saving = run.catch(() => {}).then(() => Promise.allSettled(pending));
    return run;
  }

  async #save(
    scope: ExplorerScope & {
      text: string;
      version: string | null;
      canonicalPath: string;
      overwrite: boolean;
    },
    pending: Promise<unknown>[],
  ): Promise<ExplorerPreview> {
    const files = this.#env();
    const target = join(scope.root, scope.path);
    if (!scope.path || scope.canonicalPath !== target)
      throw new HttpError(409, CHANGED);
    const current = async () => {
      const info = await this.#within(
        (c) => files.fileInfo(target, c),
        pending,
      );
      if (!info.ok && info.error.code !== "not_found")
        throw new HttpError(503, brief(info.error.message));
      const stats = info.ok ? info.value : null;
      if (stats && stats.kind !== "file")
        throw new HttpError(422, "not a regular file");
      if (scope.overwrite) return;
      if (scope.version === null && stats)
        throw new HttpError(409, "A file with this name already exists.");
      if (
        scope.version !== null &&
        (!stats || `${stats.size}:${stats.mtimeMs}` !== scope.version)
      )
        throw new HttpError(
          409,
          "The file changed on disk since you opened it.",
        );
    };
    // The page sends a save again when its answer was lost.
    const now = await this.#within((c) => files.fileInfo(target, c), pending);
    if (
      now.ok &&
      now.value.kind === "file" &&
      now.value.size === Buffer.byteLength(scope.text)
    ) {
      const text = await this.#within(
        (c) => files.readTextFile(target, c),
        pending,
      );
      if (text.ok && text.value === scope.text)
        return this.preview({ ...scope, offset: 0 });
    }
    await current();
    const slash = target.lastIndexOf("/");
    const temp = `${target.slice(0, slash + 1)}.${target.slice(slash + 1, slash + 201)}.${randomUUID().slice(0, 8)}.tmp`;
    let renamed = false;
    try {
      const wrote = await this.#within(
        (c) => files.writeFile(temp, scope.text, c),
        pending,
      );
      if (!wrote.ok) throw new HttpError(422, brief(wrote.error.message));
      await current();
      const moved = await this.#within(
        (c) => files.renameFile(temp, target, c),
        pending,
      );
      if (!moved.ok) throw new HttpError(422, brief(moved.error.message));
      renamed = true;
    } finally {
      if (!renamed)
        pending.push(
          Promise.allSettled([...pending]).then(() =>
            files.remove(temp, { force: true }, context),
          ),
        );
    }
    return this.preview({ ...scope, offset: 0 });
  }

  search(root: string, query: string, signal: AbortSignal) {
    return plainNames(this.#env(), root, query, signal, (work) =>
      this.#within(work),
    );
  }
}

/** Up to SEARCH_RESULTS file names under `root` matching `query` in order,
 * via a fixed `find` (no shell, .git/node_modules pruned), capped at
 * SEARCH_BYTES of output and the deadline; `signal` stops it. */
export async function plainNames(
  files: ExecutionEnv,
  root: string,
  query: string,
  signal: AbortSignal,
  within: <T>(work: (c: Context) => Promise<T>) => Promise<T> = (work) =>
    work(context),
): Promise<string[]> {
  const stop = new AbortController();
  if (signal.aborted) stop.abort();
  signal.addEventListener("abort", () => stop.abort(), { once: true });
  const kept: string[] = [];
  let size = 0;
  let partial = "";
  const ran = await within((c) =>
    files.exec(
      [
        "find",
        root,
        "-xdev",
        "(",
        "-name",
        ".git",
        "-o",
        "-name",
        "node_modules",
        ")",
        "-prune",
        "-o",
        "-type",
        "f",
        "-print",
      ],
      {
        cwd: root,
        env: {},
        timeout: CALL_MS / 1000,
        onOutput: (text, _context, info) => {
          if (info.stream !== "stdout" || stop.signal.aborted) return;
          size += Buffer.byteLength(text);
          const lines = (partial + text).split("\n");
          partial = lines.pop() ?? "";
          kept.push(...lines);
          if (size > SEARCH_BYTES) stop.abort();
        },
      },
      withAbortSignal(stop.signal, c),
    ),
  ).catch((error: unknown) => {
    if (error instanceof HttpError && !stop.signal.aborted) throw error;
    return null;
  });
  if (ran && !ran.ok && !stop.signal.aborted)
    throw new HttpError(503, brief(ran.error.message));
  const prefix = root.endsWith("/") ? root : `${root}/`;
  const wanted = query.toLowerCase();
  const matches = (path: string) => {
    let at = 0;
    for (const char of path.toLowerCase()) if (char === wanted[at]) at += 1;
    return at === wanted.length;
  };
  return kept
    .filter((line) => line.startsWith(prefix))
    .map((line) => line.slice(prefix.length))
    .filter(matches)
    .sort(
      (a, b) =>
        Number(!basename(a).includes(wanted)) -
          Number(!basename(b).includes(wanted)) || a.length - b.length,
    )
    .slice(0, SEARCH_RESULTS);
}

/** An environment's error text, cut to a bounded length for the reply. */
function brief(text: string): string {
  return text.length > MAX_ERROR_CHARS
    ? `${text.slice(0, MAX_ERROR_CHARS)}…`
    : text;
}

function basename(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1).toLowerCase();
}

function join(root: string, path: string): string {
  if (!path) return root;
  return path.startsWith("/") ? path : `${root.replace(/\/$/, "")}/${path}`;
}
