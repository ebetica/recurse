// Conversations share one search child via pi-env `openProcess` (this install's
// Bun), in JSON lines; a slow search others wait for keeps it and they move on.
// Crashes reject outstanding work; close drains, then stops it. No core dumps;
// low CPU and I/O priority. Without an environment it uses its own daemon.
import { randomUUID } from "node:crypto";
import { constants } from "node:os";
import { fileURLToPath } from "node:url";
import type {
  Connection as Environment,
  RemoteProcess,
} from "@earendil-works/pi-env";
import { jsonLine, jsonLineReader } from "recurse/json-lines";
import {
  abortable,
  Cancelled,
  TimeoutError,
  withTimeout,
  slowSpan,
} from "recurse/utils";
import type { FffDefinition, FffFlags } from "./fff_tools.ts";
import type {
  SearchMessage,
  SearchReply,
  SearchRequest,
  SearchValue,
} from "./fff_thread.worker.ts";

/** How long closing may take before a child is killed or left behind. */
const STOP_GRACE_MS = 2_000;
/** How long one conversation's search may hold up another's. */
const HOLD_MS = 2_000;
/** Children that slow searches may keep at once, besides the shared one. */
const MAX_PRIVATE = 3;
/** Rejects a call whose child no longer serves it; it is sent again. */
const MOVED = new Error("Search moved to another process");
/** Rejects a call whose child was killed; it is sent again at most twice. */
const STOPPED = new Error("File search crashed; retry");
/** Whether `step` finished within the grace. */
const withinGrace = (step: Promise<unknown>) =>
  withTimeout(() => step, STOP_GRACE_MS).then(
    () => true,
    (error: unknown) => {
      if (error instanceof TimeoutError) return false;
      throw error;
    },
  );
type Child = RemoteProcess & { ended?: true; stopping?: true };
type Update = Parameters<FffDefinition["execute"]>[3];
type Waiting = PromiseWithResolvers<SearchValue> & {
  child: Child;
  op: SearchRequest["op"];
  connection?: number;
  aborted?: boolean;
  abort(error: unknown): void;
  cleanup(): void;
  onUpdate: Update;
};
type Connection = {
  cwd: string;
  owner?: string;
  flags: FffFlags;
  /** The child whose copy of this connection is open. */
  child?: Child;
  /** Background searches; they stay in the child whose pid the agent has. */
  held: number;
  opening?: Promise<SearchValue>;
  find?: string;
  users: number;
  retiring?: boolean;
  drained?: PromiseWithResolvers<void>;
};
export interface FileNameSearch {
  paths: string[];
}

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
  /** Children left to one conversation, each until its last call ends. */
  private kept = new Set<Child>();
  private waiting = new Map<number, Waiting>();
  private connections = new Map<number, Connection>();
  private nextId = 0;
  private nextConnection = 0;
  private shutdown: Promise<void> | undefined;
  private ownEnvironment: Environment | undefined;

  constructor(
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly log: (
      event: string,
      fields: Record<string, unknown>,
      warning: boolean,
    ) => void = (event, fields, warning) => {
      if (warning) console.warn(event, fields);
    },
  ) {}

  private exited(child: Child, code: number | null, error?: unknown) {
    child.ended = true;
    this.kept.delete(child);
    if (this.child === child) {
      this.child = undefined;
      this.starting = undefined;
    }
    // Stopping a background search ends its process; other conversations'
    // calls there are sent again.
    const stopped = code === 128 + constants.signals.SIGTERM;
    const calls = this.callsIn(child);
    let resent = 0;
    for (const [id, waiter] of calls) {
      this.waiting.delete(id);
      waiter.cleanup();
      if (["close", "shutdown"].includes(waiter.op)) waiter.resolve(undefined);
      else if (stopped && !this.connections.get(waiter.connection!)?.held) {
        resent++;
        waiter.reject(STOPPED);
      } else waiter.reject(new Error("File search crashed; retry"));
    }
    for (const state of this.connections.values())
      if (state.child === child) state.child = undefined;
    if (!this.shutdown && !child.stopping) {
      const fields = {
        pid: child.pid,
        code,
        ...(error === undefined ? {} : { error: String(error) }),
        pending: calls.length,
        resent,
      };
      const event = stopped ? "file_search_stopped" : "file_search_crashed";
      this.log(event, fields, !stopped);
    }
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

  private async spawn(): Promise<Child> {
    const { Connection, localDaemon, openProcess } =
      await import("@earendil-works/pi-env");
    const environment = (this.ownEnvironment ??= new Connection({
      command: [localDaemon()],
    }));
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
          fileURLToPath(
            new URL(
              import.meta.path.endsWith(".ts")
                ? "./fff_thread.worker.ts"
                : "./fff_thread.worker.js",
              import.meta.url,
            ),
          ),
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
        waiter.abort(error);
      }
      return;
    }
    this.waiting.delete(reply.id);
    waiter.cleanup();
    if ("error" in reply) waiter.reject(new Error(reply.error));
    else waiter.resolve(reply.value);
    const { child } = waiter;
    if (!this.kept.has(child) || this.callsIn(child).length) return;
    for (const state of this.connections.values())
      if (state.child === child) state.child = undefined;
    void this.stop(child);
  }

  private callsIn(child: Child) {
    return [...this.waiting].filter(([, waiter]) => waiter.child === child);
  }

  private send(
    child: Child,
    request: SearchRequest,
    signal?: AbortSignal,
    onUpdate?: Update,
  ): Promise<SearchValue> {
    if (child.stopping) return Promise.reject(MOVED);
    if (child.ended)
      return Promise.reject(new Error("File search crashed; retry"));
    if (signal?.aborted) return Promise.reject(new Error("Operation aborted"));
    const id = this.nextId++;
    const waiter = Promise.withResolvers<SearchValue>();
    const holding = setInterval(() => this.isolate(entry), HOLD_MS);
    const abort = () => entry.abort(new Error("Operation aborted"));
    const entry: Waiting = {
      ...waiter,
      child,
      op: request.op,
      connection: "connection" in request ? request.connection : undefined,
      onUpdate,
      // Invariant: An aborted search stays listed until the child answers: its
      // native scan runs on, and must not hold up other conversations.
      abort: (error) => {
        entry.aborted = true;
        entry.onUpdate = undefined;
        child.write(jsonLine({ op: "abort", id } satisfies SearchMessage));
        waiter.reject(error);
      },
      cleanup: () => {
        clearInterval(holding);
        signal?.removeEventListener("abort", abort);
      },
    };
    this.waiting.set(id, entry);
    signal?.addEventListener("abort", abort, { once: true });
    child.write(jsonLine({ ...request, id } satisfies SearchMessage));
    return waiter.promise;
  }

  /** `late` has waited HOLD_MS: if another conversation's search is ahead of it
   * in the shared child, leave the child to that one and move the others. */
  private isolate(late: Waiting) {
    const { child } = late;
    if (this.shutdown || child !== this.child) return;
    if (this.kept.size >= MAX_PRIVATE) return;
    const calls = this.callsIn(child);
    const id = calls.find(([, call]) => call.op === "execute")?.[1].connection;
    const moved = calls.filter(
      ([, call]) =>
        call.connection !== id && call.op !== "close" && !call.aborted,
    );
    const others = [...this.connections].filter(
      ([connection, state]) => connection !== id && state.child === child,
    );
    if (id === undefined || !moved.some(([, call]) => call === late)) return;
    if (others.some(([, state]) => state.held)) return;
    this.kept.add(child);
    this.child = undefined;
    this.starting = undefined;
    for (const [call, waiter] of moved) {
      waiter.abort(MOVED);
      waiter.cleanup();
      this.waiting.delete(call);
    }
    for (const [connection, state] of others) {
      state.child = undefined;
      this.send(child, { op: "close", connection }).catch(() => {});
    }
    const cid = this.connections.get(id)?.owner;
    const fields = { cid, pid: child.pid, moved: moved.length };
    this.log("file_search_isolated", fields, false);
  }

  private async request(
    ...args: Parameters<FffWorker["attempt"]>
  ): Promise<SearchValue> {
    for (let stops = 0; ; )
      try {
        return await this.attempt(...args);
      } catch (error) {
        if (error !== MOVED && (error !== STOPPED || ++stops > 2)) throw error;
      }
  }

  private async attempt(
    request: SearchRequest,
    signal?: AbortSignal,
    onUpdate?: Update,
  ): Promise<SearchValue> {
    if (this.shutdown) throw new Error("Search worker closed");
    if (signal?.aborted) throw new Error("Operation aborted");
    const own =
      request.op === "execute"
        ? this.connections.get(request.connection)?.child
        : undefined;
    const child =
      own && !own.ended && !own.stopping
        ? own
        : await waitForSearch(this.start(), signal);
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
      held: 0,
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
      /** The process running this conversation's search, which keeps it until
       * `done`. */
      hold: async (done: Promise<unknown>): Promise<Child> => {
        const state = this.connections.get(connection);
        if (!state) throw new Error("Search connection closed");
        state.held++;
        const release = () => void state.held--;
        done.then(release, release);
        return state.child ?? (await this.start());
      },
      close: () =>
        (closing ??= (async () => {
          const state = this.connections.get(connection);
          if (state) {
            state.retiring = true;
            const closed = (async () => {
              if (state.users)
                await (state.drained ??= Promise.withResolvers<void>()).promise;
              const { child } = state;
              if (child && !child.ended && !child.stopping && !this.shutdown)
                await this.send(child, { op: "close", connection });
            })().finally(() => this.connections.delete(connection));
            // A scan may outlast the grace. In the shared child it runs on, and
            // is left behind once another conversation waits for it.
            if (
              !(await withinGrace(closed)) &&
              state.child &&
              this.kept.has(state.child)
            ) {
              state.child.stopping = true;
              state.child.close();
            }
          }
          return this.shutdown;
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
          // Answer from an unfinished index after 15 s instead of waiting.
          args: { pattern: query, limit: 50, partial: true },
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

  /** After `work`, close stdin so the child exits on its own; kill it after a
   * grace. */
  private async stop(child: Child, work?: Promise<unknown>) {
    child.stopping = true;
    const exited = child.exited.catch(() => {});
    const ending = (async () => {
      await work;
      child.closeStdin();
      await exited;
    })();
    try {
      await withinGrace(ending);
    } finally {
      child.close();
      await exited;
    }
  }

  close(): Promise<void> {
    return (this.shutdown ??= (async () => {
      try {
        const kept = [...this.kept].map((child) => this.stop(child));
        const child = await this.starting;
        if (child)
          await this.stop(
            child,
            child.ended ? undefined : this.send(child, { op: "shutdown" }),
          );
        await Promise.all(kept);
      } finally {
        this.connections.clear();
        this.ownEnvironment?.close();
      }
    })());
  }
}
