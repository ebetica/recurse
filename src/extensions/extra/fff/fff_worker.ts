// One search child per environment via pi-env `openProcess` (this install's Bun),
// spoken to in JSON lines; the daemon owns its group. Native crashes reject
// outstanding work; close drains, then stops it. No core dumps; nice 10 and, with
// `ionice`, low I/O priority. Without an environment it uses its own daemon.
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import type {
  Connection as Environment,
  RemoteProcess,
} from "@earendil-works/pi-env";
import { jsonLine, jsonLineReader } from "../json-lines/index.ts";
import { abortable, Cancelled } from "../../../utils/tasks.ts";
import { slowSpan } from "../../../observability/slow-span";
import type { FffDefinition, FffFlags } from "./fff_tools.ts";
import type {
  SearchMessage,
  SearchReply,
  SearchRequest,
  SearchValue,
} from "./fff_thread.worker.ts";

/** How long a closed child may take to exit before it is killed. */
const STOP_GRACE_MS = 2_000;
type Child = RemoteProcess & { ended?: true };
type Update = Parameters<FffDefinition["execute"]>[3];
type Waiting = PromiseWithResolvers<SearchValue> & {
  cleanup(): void;
  onUpdate: Update;
};
type Connection = {
  cwd: string;
  owner?: string;
  flags: FffFlags;
  child?: Child;
  opening?: Promise<SearchValue>;
  find?: string;
  users: number;
  retiring?: boolean;
  drained?: PromiseWithResolvers<void>;
};
export interface FileNameSearch {
  paths: string[];
}
type Ownership = {
  /** The environment the child runs on. */
  environment(): Promise<Environment>;
  log(event: string, fields: Record<string, unknown>, warning: boolean): void;
};

/** Cancel only the caller\'s wait; shared startup/reopening stays owned. */
function waitForSearch<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  return signal
    ? abortable(work, signal).catch((error: unknown) => {
        if (error instanceof Cancelled) throw new Error("Operation aborted");
        throw error;
      })
    : work;
}

export class FffWorker {
  private child: Child | undefined;
  private starting: Promise<Child> | undefined;
  private waiting = new Map<number, Waiting>();
  private connections = new Map<number, Connection>();
  private nextId = 0;
  private nextConnection = 0;
  private shutdown: Promise<void> | undefined;
  private ownEnvironment: Environment | undefined;

  constructor(
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly ownership?: Ownership,
  ) {}

  private exited(child: Child, code: number | null, error?: unknown) {
    child.ended = true;
    if (this.child !== child) return;
    const pending = this.waiting.size;
    this.child = undefined;
    this.starting = undefined;
    for (const waiter of this.waiting.values()) {
      waiter.cleanup();
      waiter.reject(new Error("File search crashed; retry"));
    }
    this.waiting.clear();
    if (!this.shutdown) {
      const fields = {
        pid: child.pid,
        code,
        ...(error === undefined ? {} : { error: String(error) }),
        pending,
      };
      this.log("file_search_crashed", fields, true);
    }
  }

  private log(
    event: string,
    fields: Record<string, unknown>,
    warning: boolean,
  ) {
    if (this.ownership) this.ownership.log(event, fields, warning);
    else if (warning) console.warn(event, fields);
  }

  private start(): Promise<Child> {
    if (!this.starting) {
      const starting = this.spawn();
      this.starting = starting;
      void starting.catch(() => {
        if (this.starting === starting) this.starting = undefined;
      });
    }
    return this.starting;
  }

  private async environment(): Promise<Environment> {
    if (this.ownership) return this.ownership.environment();
    const { Connection, localDaemon } = await import("@earendil-works/pi-env");
    return (this.ownEnvironment ??= new Connection({
      command: [localDaemon()],
    }));
  }

  private async spawn(): Promise<Child> {
    const environment = await this.environment();
    const { openProcess } = await import("@earendil-works/pi-env");
    // Replies carry it, so stray output from native code cannot break one.
    const prefix = `${randomUUID()} `;
    const child: Child = await slowSpan("file_search_spawn", undefined, () =>
      openProcess(environment, {
        cwd: "/",
        argv: [
          "/bin/sh",
          "-c",
          // Exec keeps one pid, so group cleanup is unchanged.
          'ulimit -c 0 && if command -v ionice >/dev/null 2>&1; then set -- ionice -c 2 -n 7 "$0" "$@"; else set -- "$0" "$@"; fi && exec nice -n 10 "$@"',
          process.execPath,
          fileURLToPath(new URL("./fff_thread.worker.ts", import.meta.url)),
          prefix,
        ],
        env: Object.fromEntries(
          Object.entries({
            ...this.env,
            PI_FFF_MULTIGREP: "0",
          }).filter(
            (entry): entry is [string, string] => entry[1] !== undefined,
          ),
        ),
        inheritEnv: false,
        onStdout: jsonLineReader(
          (reply) => this.reply(reply as SearchReply),
          prefix,
        ),
        onStderr: (bytes) => void process.stderr.write(bytes),
      }),
    );
    this.child = child;
    child.exited.then(
      (code) => this.exited(child, code),
      (error: unknown) => this.exited(child, null, error),
    );
    return child;
  }

  private reply(reply: SearchReply) {
    if ("usage" in reply) {
      this.log(
        "file_search_usage",
        { pending: this.waiting.size, ...reply.usage },
        false,
      );
      return;
    }
    const waiter = this.waiting.get(reply.id);
    if (!waiter) return;
    if ("update" in reply) {
      try {
        waiter.onUpdate?.(reply.update);
      } catch (error) {
        this.waiting.delete(reply.id);
        waiter.cleanup();
        waiter.reject(error);
        this.abort(reply.id);
      }
      return;
    }
    this.waiting.delete(reply.id);
    waiter.cleanup();
    if ("error" in reply) waiter.reject(new Error(reply.error));
    else waiter.resolve(reply.value);
  }

  private abort(id: number) {
    // Invariant: Exit already rejects outstanding calls; a write to an
    // ended child is dropped.
    this.child?.write(jsonLine({ op: "abort", id } satisfies SearchMessage));
  }

  private send(
    child: Child,
    request: SearchRequest,
    signal?: AbortSignal,
    onUpdate?: Update,
  ): Promise<SearchValue> {
    if (this.child !== child || child.ended)
      return Promise.reject(new Error("File search crashed; retry"));
    if (signal?.aborted) return Promise.reject(new Error("Operation aborted"));
    const id = this.nextId++;
    const waiter = Promise.withResolvers<SearchValue>();
    const abort = () => {
      this.waiting.delete(id);
      cleanup();
      this.abort(id);
      waiter.reject(new Error("Operation aborted"));
    };
    const cleanup = () => signal?.removeEventListener("abort", abort);
    this.waiting.set(id, { ...waiter, cleanup, onUpdate });
    signal?.addEventListener("abort", abort, { once: true });
    child.write(jsonLine({ ...request, id } satisfies SearchMessage));
    return waiter.promise;
  }

  private async request(
    request: SearchRequest,
    signal?: AbortSignal,
    onUpdate?: Update,
  ): Promise<SearchValue> {
    if (this.shutdown && request.op !== "shutdown")
      throw new Error("Search worker closed");
    if (signal?.aborted) throw new Error("Operation aborted");
    const child = await waitForSearch(this.start(), signal);
    if (request.op === "execute") {
      const connection = this.connections.get(request.connection);
      if (!connection) throw new Error("Search connection closed");
      if (connection.child !== child) {
        connection.child = child;
        connection.opening = this.send(child, {
          op: "open",
          connection: request.connection,
          cwd: connection.cwd,
          flags: connection.flags,
        });
      }
      if (connection.opening) await waitForSearch(connection.opening, signal);
    }
    return this.send(child, request, signal, onUpdate);
  }

  async open(cwd: string, flags: FffFlags = {}, owner?: string) {
    const connection = this.nextConnection++;
    const tools = await this.request({ op: "open", connection, cwd, flags });
    if (!Array.isArray(tools))
      throw new Error("Search worker returned invalid tool definitions");
    this.connections.set(connection, {
      cwd,
      owner,
      flags,
      child: this.child,
      users: 0,
      find: tools.find(
        (tool) => tool.name === "find" || tool.name === "fff_find",
      )?.name,
    });
    let closing: Promise<void> | undefined;
    const definitions: FffDefinition[] = tools.map((tool) => ({
      ...tool,
      execute: async (_id, args, signal, onUpdate, ctx) => {
        if (closing) throw new Error("Search connection closed");
        const result = await this.request(
          { op: "execute", connection, cwd: ctx.cwd, name: tool.name, args },
          signal,
          onUpdate,
        );
        if (!result || Array.isArray(result))
          throw new Error("Search worker returned an invalid result");
        return result;
      },
    }));
    return {
      definitions,
      connection,
      close: () =>
        (closing ??= (async () => {
          const state = this.connections.get(connection);
          if (state) {
            state.retiring = true;
            if (state.users)
              await (state.drained ??= Promise.withResolvers<void>()).promise;
          }
          this.connections.delete(connection);
          if (this.shutdown) return this.shutdown;
          if (state?.child && state.child === this.child)
            await this.request({ op: "close", connection });
        })()),
    };
  }

  /** Run find unchanged, borrowing the conversation's existing connection. */
  async fileNames(
    owner: string,
    cwd: string,
    query: string,
    signal: AbortSignal,
  ): Promise<FileNameSearch> {
    if (!query.trim()) return { paths: [] };
    let selected = [...this.connections.entries()].find(
      ([, state]) => state.owner === owner && state.find && !state.retiring,
    )?.[0];
    const temporary = selected === undefined ? await this.open(cwd) : undefined;
    selected ??= temporary!.connection;
    const connection = this.connections.get(selected);
    if (!connection?.find || connection.retiring) {
      await temporary?.close();
      throw new Error("Search connection closed");
    }
    connection.users++;
    try {
      const value = await this.request(
        {
          op: "execute",
          connection: selected,
          cwd,
          name: connection.find,
          args: { pattern: query, limit: 50 },
        },
        signal,
      );
      if (!value || Array.isArray(value))
        throw new Error("Invalid file search response");
      const details = value.details as Record<string, unknown> | undefined;
      if (!Array.isArray(details?.paths))
        throw new Error("Invalid file search paths");
      return {
        paths: details.paths.filter(
          (path): path is string => typeof path === "string",
        ),
      };
    } finally {
      if (--connection.users === 0) connection.drained?.resolve();
      await temporary?.close();
    }
  }

  /** Spawn the child and import pi-fff without loading its native library. */
  async warm(): Promise<void> {
    try {
      await this.request({ op: "warm" });
    } catch (error) {
      if (!this.shutdown) throw error;
    }
  }

  /** Close stdin so the child exits on its own; kill it after a grace. */
  private async stop(child: Child) {
    child.closeStdin();
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      child.exited.catch(() => {}),
      new Promise((done) => (timer = setTimeout(done, STOP_GRACE_MS))),
    ]);
    clearTimeout(timer);
    child.close();
    await child.exited.catch(() => {});
  }

  close(): Promise<void> {
    return (this.shutdown ??= (async () => {
      if (!this.starting) {
        this.connections.clear();
        this.ownEnvironment?.close();
        return;
      }
      try {
        const child = await this.starting;
        try {
          if (this.child === child && !child.ended)
            await this.send(child, { op: "shutdown" });
        } finally {
          this.connections.clear();
          await this.stop(child);
        }
      } finally {
        this.ownEnvironment?.close();
      }
    })());
  }
}
