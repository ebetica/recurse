// The server's environments: `machines.json` (0600, in the credential directory,
// never synced or exported) holds this server's id and, per environment, its label,
// address, pinned fingerprint and this server's secret; never the token. One
// EnvironmentClient per environment stays open while the server runs.
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import type { Connection } from "@earendil-works/pi-env";
import { validEnvironmentLabel, AsyncMutex } from "./storage";
import { atomicJson, readJson } from "recurse/files";
import { EnvironmentClient } from "./client";
import {
  LaunchedEnvironments,
  runLauncher,
  type LaunchedBox,
} from "./launchers";
import { HELLO_PATH, incompatibility, type Welcome } from "./protocol";
import {
  DialError,
  orLegacyPath,
  parseAddress,
  probeEnvironment,
} from "./ws_client";

/** The server's own computer; never stored in `machines.json`. */
const LOCAL_ENVIRONMENT = "local";
const ADD_WAIT_MS = 15_000;
const FORGET_WAIT_MS = 10_000;
const SWEEP_WAIT_MS = 10_000;
const RESUME_WAIT_MS = 120_000;
const SUSPENDED = "suspended by its launcher";

interface Entry {
  label: string;
  /** The address without its `#sha256=` pin. */
  address: string;
  /** Uppercase hex SHA-256 of the pinned certificate, or null (CA-verified or loopback http). */
  fingerprint: string | null;
  /** This server's secret for the environment (hex, 256 bits). */
  secret: string;
  launcher?: string;
}

interface File {
  server_id: string;
  machines: Entry[];
}

interface EnvironmentRow {
  label: string;
  address: string;
  fingerprint: string | null;
  status: "connected" | "connecting" | "unreachable" | "incompatible";
  reason?: string;
  release?: string;
  launcher?: string;
}

/** A refused change; `code` says why an add failed. Only `unreachable` may pass on retry. */
export class EnvironmentError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: "unreachable" | "refused" | "invalid_request",
  ) {
    super(message);
  }
}

const pinned = (entry: Entry) =>
  entry.fingerprint === null
    ? entry.address
    : `${entry.address}#sha256=${entry.fingerprint}`;

function valid(value: unknown): value is File {
  const file = value as File | null;
  return (
    typeof file?.server_id === "string" &&
    /^[a-f0-9]{16,64}$/u.test(file.server_id) &&
    Array.isArray(file.machines) &&
    file.machines.every(
      (entry) =>
        validEnvironmentLabel(entry?.label) &&
        entry.label !== LOCAL_ENVIRONMENT &&
        typeof entry.address === "string" &&
        (entry.fingerprint === null ||
          /^[0-9A-F]{64}$/u.test(entry.fingerprint)) &&
        /^[a-f0-9]{64}$/u.test(entry.secret) &&
        (entry.launcher === undefined || typeof entry.launcher === "string"),
    ) &&
    new Set(file.machines.map((entry) => entry.label)).size ===
      file.machines.length
  );
}

type ServerSide = {
  supplier?(label: string): string | undefined;
  /** Answers an agent's call forwarded by an environment. */
  onRequest?: (request: Request, label: string) => Promise<Response>;
  /** Every live agent id, or null while that list is incomplete. */
  liveAgents?: () => string[] | null;
  /** Ids of live agents placed on this environment. */
  placed?: (label: string) => string[];
  /** Live agents and folders for a worktree sweep; null while incomplete. */
  worktreeMembership?: () => { id: string; workdir?: string }[] | null;
  /** The default environment's tunnel opened. */
  onConnected?: (environment: string) => void;
  launchers?: {
    dir: string;
    env: Readonly<Record<string, string | undefined>>;
    connection: () => Promise<Connection>;
  };
  log?: (event: string, fields: Record<string, unknown>) => void;
};

export class ConfiguredEnvironments {
  readonly path: string;
  #server: ServerSide;
  #file: File;
  #clients = new Map<string, EnvironmentClient>();
  readonly #queue = new AsyncMutex();
  #listeners = new Set<() => void>();
  /** Clients being added, checked on each state change. */
  #watch = new Map<EnvironmentClient, () => void>();
  #launched: LaunchedEnvironments | null = null;
  #adding = new Set<string>();
  readonly #closing = new AbortController();

  private constructor(path: string, file: File, server: ServerSide) {
    this.path = path;
    this.#file = file;
    this.#server = server;
  }

  /** Read (or create) `machines.json` in `directory` and dial every environment. */
  static async load(
    directory: string,
    server: ServerSide = {},
  ): Promise<ConfiguredEnvironments> {
    const path = join(directory, "machines.json");
    let file = await readJson(path, 256 * 1024);
    if (file === null) {
      if (await Bun.file(path).exists())
        throw new Error(`${path} is unreadable: fix or remove it`);
      file = { server_id: randomBytes(16).toString("hex"), machines: [] };
      await atomicJson(path, file);
    }
    if (!valid(file)) throw new Error(`${path} is invalid: fix or remove it`);
    // Fail before opening any tunnels: a failed start has no shutdown handler.
    for (const entry of file.machines) parseAddress(pinned(entry));
    const environments = new ConfiguredEnvironments(path, file, server);
    const launchers = server.launchers;
    if (launchers)
      environments.#launched = await LaunchedEnvironments.load(directory, {
        dir: launchers.dir,
        serverId: environments.serverId,
        run: async (launcher, call, input) =>
          runLauncher({
            file: launcher,
            call,
            input: input as Record<string, unknown>,
            env: launchers.env,
            signal: environments.#closing.signal,
            connection: await launchers.connection(),
          }),
        add: (label, address, token, launcher) =>
          environments.add(label, address, token, launcher),
        remove: (label) => environments.#remove(label),
        suspend: (label) => environments.#clients.get(label)?.close(SUSPENDED),
        resume: (label, address) => environments.#resume(label, address),
        working: (label) => environments.#working(label),
        checkName: (label) => environments.#checkName(label),
        entry: (label) =>
          environments.#file.machines.find((entry) => entry.label === label),
        live: () => server.liveAgents?.() ?? null,
        placed: (label) => server.placed?.(label) ?? [],
        log: (event, fields) => server.log?.(event, fields),
      });
    for (const entry of file.machines)
      if (environments.#launched?.suspended(entry.label)) {
        const client = environments.#client(entry);
        environments.#clients.set(entry.label, client);
        client.close(SUSPENDED);
      } else environments.#start(entry);
    return environments;
  }

  get serverId(): string {
    return this.#file.server_id;
  }

  reserved(label: string) {
    return (
      this.#adding.has(label) ||
      this.#clients.has(label) ||
      !!this.#launched?.owns(label)
    );
  }

  #checkName(label: string) {
    if (this.#adding.has(label))
      throw new EnvironmentError(`environment ${label} already exists`, 409);
    const plugin = this.#server.supplier?.(label);
    if (plugin)
      throw new EnvironmentError(
        `The name ${label} is used by the plugin ${plugin}. Choose another name.`,
        409,
      );
  }

  removed(label: string): boolean {
    return !this.#closing.signal.aborted && !this.reserved(label);
  }

  places() {
    return [
      ...new Set([
        ...this.#clients.keys(),
        ...(this.#launched?.boxes().map((box) => box.label) ?? []),
      ]),
    ];
  }

  async exists(label: string): Promise<boolean> {
    if (this.#launched?.owns(label)) return this.#launched.usable(label);
    if (this.has(label)) return true;
    return (await this.#launched?.launcher(label)) !== undefined;
  }

  launcherOf(label: string): string | undefined {
    return this.#launched?.launcherOf(label);
  }

  /** Rows, launcher names and launched boxes; a viewer sees only its own box, without its error. */
  async overview(viewer?: string): Promise<{
    environments: EnvironmentRow[];
    launchers: string[];
    launched: LaunchedBox[];
  }> {
    const boxes = this.#launched?.boxes() ?? [];
    return {
      environments: this.list(viewer),
      launchers: (await this.#launched?.launchers()) ?? [],
      launched:
        viewer === undefined
          ? boxes
          : boxes
              .filter((box) => box.label === viewer)
              .map(({ label, launcher, agent, state }) => ({
                label,
                launcher,
                agent,
                state,
              })),
    };
  }

  place(spec: string, agent: string): Promise<string> {
    const launched = this.#launched;
    if (launched === null)
      return Promise.reject(new Error("this server has no launchers"));
    return launched.place(spec, agent);
  }

  settle(agent: string): void {
    this.#launched?.settle(agent);
  }

  canStart(label: string): boolean {
    return this.#launched?.canStart(label) ?? false;
  }

  async ready(label: string): Promise<void> {
    await this.#launched?.ready(label);
  }

  stopUnused(): void {
    this.#launched?.stopUnused();
  }

  has(label: string): boolean {
    return label === LOCAL_ENVIRONMENT || this.#clients.has(label);
  }

  client(label: string): EnvironmentClient {
    const client = this.#clients.get(label);
    if (client === undefined)
      throw new Error(`environment ${label} is not configured`);
    return client;
  }

  /** Called after an environment is added or removed. */
  onChange(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  list(viewer?: string): EnvironmentRow[] {
    const shown =
      viewer === undefined
        ? this.#file.machines
        : this.#file.machines.filter(
            (entry) => entry.launcher === undefined || entry.label === viewer,
          );
    return shown.map((entry) => {
      const state = this.#clients.get(entry.label)!.state;
      const row: EnvironmentRow = {
        label: entry.label,
        address: entry.address,
        fingerprint: entry.fingerprint,
        ...(entry.launcher === undefined ? {} : { launcher: entry.launcher }),
        status:
          state.state === "connected"
            ? "connected"
            : state.state === "connecting"
              ? "connecting"
              : state.reason.startsWith("update ")
                ? "incompatible"
                : "unreachable",
      };
      if (state.state === "connected") row.release = state.welcome.release;
      else if (state.state !== "connecting") row.reason = state.reason;
      return row;
    });
  }

  /**
   * Add an environment: check its `hello` and certificate, open the tunnel with
   * the token, and store the entry only after the environment's first welcome.
   */
  add(
    label: string,
    address: string,
    token: string,
    launcher?: string,
  ): Promise<EnvironmentRow> {
    return this.#queue.run(async () => {
      this.#closing.signal.throwIfAborted();
      if (!validEnvironmentLabel(label) || label === LOCAL_ENVIRONMENT)
        throw new EnvironmentError(
          "An environment label is 1-63 lowercase letters, digits or dashes, starts with a letter or digit, and is not local",
          422,
        );
      if (
        this.#clients.has(label) ||
        (launcher === undefined && this.#launched?.owns(label))
      )
        throw new EnvironmentError(`environment ${label} already exists`, 409);
      if (!launcher) this.#checkName(label);
      this.#adding.add(label);
      try {
        return await this.#pairNew(label, address, token, launcher);
      } finally {
        this.#adding.delete(label);
      }
    });
  }

  async #pairNew(
    label: string,
    address: string,
    token: string,
    launcher?: string,
  ): Promise<EnvironmentRow> {
    let parsed: ReturnType<typeof parseAddress>;
    try {
      parsed = parseAddress(address);
    } catch (error) {
      throw new EnvironmentError((error as Error).message, 422);
    }
    let probe: Awaited<ReturnType<typeof probeEnvironment>>;
    try {
      probe = await orLegacyPath(HELLO_PATH, (path) =>
        probeEnvironment(parsed, path, undefined, this.#closing.signal),
      );
    } catch (error) {
      throw new EnvironmentError(
        (error as Error).message,
        422,
        error instanceof DialError && error.permanent
          ? "invalid_request"
          : "unreachable",
      );
    }
    const problem = incompatibility(probe.hello as unknown as Welcome);
    if (problem !== null)
      throw new EnvironmentError(`update ${label}: ${problem}`, 422);
    const url = new URL(address);
    url.hash = "";
    const entry: Entry = {
      label,
      address: url.href.replace(/\/$/u, ""),
      fingerprint: probe.fingerprint,
      secret: randomBytes(32).toString("hex"),
      ...(launcher === undefined ? {} : { launcher }),
    };
    this.#closing.signal.throwIfAborted();
    const client = this.#client(entry, token);
    const opened = await this.#opened(client, label, ADD_WAIT_MS);
    if (opened !== null) {
      // A slow environment may have paired this secret: ask it to forget, or
      // the next add would be refused for a secret nobody kept.
      if (!this.#closing.signal.aborted && client.state.state !== "refused")
        await this.#forget(client);
      client.close();
      throw new EnvironmentError(
        opened,
        422,
        client.state.state === "refused" ? "refused" : "unreachable",
      );
    }
    await atomicJson(this.path, {
      ...this.#file,
      machines: [...this.#file.machines, entry],
    });
    this.#file = { ...this.#file, machines: [...this.#file.machines, entry] };
    this.#clients.set(label, client);
    this.#changed();
    return this.list().find((row) => row.label === label)!;
  }

  async #resume(label: string, address: string): Promise<void> {
    const client = await this.#queue.run(async () => {
      this.#closing.signal.throwIfAborted();
      const entry = this.#file.machines.find((item) => item.label === label);
      if (entry === undefined)
        throw new EnvironmentError(
          `environment ${label} is not configured`,
          404,
        );
      const url = new URL(address);
      const pin = url.hash.slice("#sha256=".length).toUpperCase();
      if (
        url.protocol !== new URL(entry.address).protocol ||
        (pin && pin !== entry.fingerprint)
      )
        throw new EnvironmentError(
          `${label} came back with a different scheme or certificate`,
          422,
        );
      url.hash = "";
      const moved = { ...entry, address: url.href.replace(/\/$/u, "") };
      try {
        parseAddress(pinned(moved));
      } catch (error) {
        throw new EnvironmentError((error as Error).message, 422);
      }
      const machines = this.#file.machines.map((item) =>
        item === entry ? moved : item,
      );
      await atomicJson(this.path, { ...this.#file, machines });
      this.#file = { ...this.#file, machines };
      this.#closing.signal.throwIfAborted();
      this.#clients.get(label)?.close();
      const next = this.#client(moved);
      this.#clients.set(label, next);
      return next;
    });
    this.#closing.signal.throwIfAborted();
    const problem = await this.#opened(client, label, RESUME_WAIT_MS);
    this.#changed();
    if (problem === null) return;
    client.close(SUSPENDED);
    throw new EnvironmentError(problem, 422);
  }

  async #working(label: string): Promise<boolean> {
    const client = this.#clients.get(label);
    if (client?.state.state !== "connected") return true;
    const commands = await client.commands().catch(() => null);
    return commands === null || commands.some((item) => item.endedAt === null);
  }

  #opened(
    client: EnvironmentClient,
    label: string,
    ms: number,
  ): Promise<string | null> {
    return new Promise<string | null>((resolve) => {
      const timer = setTimeout(
        () => resolve(`${label} did not answer within ${ms / 1000} s`),
        ms,
      );
      const check = () => {
        const state = client.state;
        if (this.#closing.signal.aborted) {
          clearTimeout(timer);
          resolve("the server is closing");
          return;
        }
        if (state.state === "connected" || state.state === "refused") {
          clearTimeout(timer);
          resolve(state.state === "refused" ? state.reason : null);
        }
      };
      this.#watch.set(client, check);
      client.start();
    }).finally(() => this.#watch.delete(client));
  }

  /**
   * Forget this server there and delete the entry, even when unreachable;
   * `forgotten` says whether it heard, `agents` who is still placed on it.
   */
  async remove(label: string): Promise<{
    label: string;
    forgotten: boolean;
    stopping?: true;
    agents: string[];
  }> {
    if (!this.#launched?.owns(label)) return this.#remove(label);
    const agents = this.#server.placed?.(label) ?? [];
    if (!(await this.#launched.remove(label)))
      throw new EnvironmentError(`environment ${label} is not running`, 404);
    return { label, forgotten: false, stopping: true, agents };
  }

  #remove(
    label: string,
  ): Promise<{ label: string; forgotten: boolean; agents: string[] }> {
    return this.#queue.run(async () => {
      this.#closing.signal.throwIfAborted();
      const client = this.#clients.get(label);
      if (client === undefined)
        throw new EnvironmentError(
          `environment ${label} is not configured`,
          404,
        );
      const forgotten = await this.#forget(client);
      client.close();
      const environments = this.#file.machines.filter(
        (entry) => entry.label !== label,
      );
      await atomicJson(this.path, { ...this.#file, machines: environments });
      this.#file = { ...this.#file, machines: environments };
      this.#clients.delete(label);
      this.#changed();
      return { label, forgotten, agents: this.#server.placed?.(label) ?? [] };
    });
  }

  /**
   * Reaping an agent: each environment stops its commands and retires its folder.
   * An environment that misses it does so when its next tunnel opens.
   */
  reap(agent: string): void {
    for (const client of this.#clients.values())
      void client.reap(agent).catch(() => {});
  }

  /** Have each connected environment retire worktrees no live agent holds;
   * skipped while membership is incomplete. Others sweep when they connect. */
  sweepWorktrees(): void {
    const conversations = this.#server.worktreeMembership?.();
    if (!conversations) return;
    for (const client of this.#clients.values())
      this.#sweep(client, conversations);
  }

  #sweep(
    client: EnvironmentClient,
    conversations: { id: string; workdir?: string }[],
  ): void {
    if (client.state.state !== "connected") return;
    void client
      .sweepWorktrees(conversations, AbortSignal.timeout(SWEEP_WAIT_MS))
      .catch(() => {});
  }

  async shutdown() {
    this.#closing.abort();
    for (const check of this.#watch.values()) check();
    // Don't wait behind a pairing request before cancelling running commands.
    await Promise.all([
      this.#launched?.close(),
      ...[...this.#clients.values()].map((client) => client.shutdown()),
      this.#queue.idle,
    ]);
    for (const client of this.#clients.values()) client.close();
    this.#clients.clear();
  }

  close(): void {
    this.#closing.abort();
    void this.#launched?.close();
    for (const client of this.#clients.values()) client.close();
    this.#clients.clear();
  }

  #client(entry: Entry, token?: string): EnvironmentClient {
    const client: EnvironmentClient = new EnvironmentClient({
      label: entry.label,
      address: pinned(entry),
      ...(token === undefined ? {} : { token }),
      serverId: this.#file.server_id,
      serverSecret: entry.secret,
      signal: this.#closing.signal,
      onState: () => this.#watch.get(client)?.(),
      onRequest: this.#server.onRequest,
      onConnected: () => {
        const live = this.#server.liveAgents?.();
        if (live) void client.keepOnly(live).catch(() => {});
        const conversations = this.#server.worktreeMembership?.();
        if (conversations) this.#sweep(client, conversations);
        this.#server.onConnected?.(entry.label);
        if (entry.launcher !== undefined) this.stopUnused();
      },
    });
    return client;
  }

  /** Ask the environment to forget this server; false when it did not answer in time. */
  #forget(client: EnvironmentClient): Promise<boolean> {
    return client.forget(AbortSignal.timeout(FORGET_WAIT_MS)).then(
      () => true,
      () => false,
    );
  }

  #start(entry: Entry): void {
    const client = this.#client(entry);
    this.#clients.set(entry.label, client);
    client.start();
  }

  #changed(): void {
    for (const listener of this.#listeners) listener();
  }
}
