// The default environment ("home") when it is a remote environment: server code reads
// and writes agents' files in its data folder through one pi-env connection
// there, never node:fs. Every read is bounded; a home that is not connected
// reads as unavailable, never as the server's own copy.
import { RemoteExecutionEnv } from "@earendil-works/pi-env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { RemoteFiles } from "../../../plugin_files";
import type { DurableHost } from "./host";
import { open } from "node:fs/promises";
import { findGit } from "../../../git_available";
import { skillHelp } from "../../../skill_context";
import { isAbsolute, join, relative } from "node:path";
import type { Places } from "./places";

/** The connection's agent id on home; a leading "_" is never a conversation id. */
export const HOME_AGENT = "_home";

const MIRROR_CHUNK = 1024 * 1024;
const MAX_MISSED = 1000;

export class Home extends RemoteFiles {
  #files: RemoteExecutionEnv | null = null;
  #mirrors = new Map<string, { again: boolean }>();
  /** Copies home was unreachable for, retried by the next copy. */
  #missed = new Map<string, string>();
  #retrying = false;
  #data: string | null = null;

  constructor(
    readonly label: string,
    private readonly places: Places,
  ) {
    super();
  }

  /** Home's data folder, as last reported; null before it ever connected. */
  get dataDir(): string | null {
    this.files();
    return this.#data;
  }

  /** Home's Bun and Recurse install, as its welcome reports; null when
   * not connected. */
  get install(): { bun: string; root: string } | null {
    return this.files()
      ? (this.places.place(this.label)?.state().install ?? null)
      : null;
  }

  connection() {
    return this.places.place(this.label)?.connection(HOME_AGENT);
  }

  files(): RemoteExecutionEnv | null {
    const place = this.places.place(this.label);
    const data = place?.state().data;
    if (!place || !data) return null;
    const connection = place.connection(HOME_AGENT);
    if (this.#files?.connection !== connection || this.#data !== data) {
      this.#data = data;
      this.#files = new RemoteExecutionEnv({
        connection,
        id: `pi-env:machine:${this.label}`,
        cwd: data,
      });
    }
    return this.#files;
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
}

export function pluginServices(host: DurableHost) {
  const local = new NodeExecutionEnv({ cwd: host.deps.dataDir });
  return {
    gitReady: async () => {
      const project = host.deps.workdirGit;
      return (
        !!project &&
        !!(await findGit()) &&
        (await project.ready()) &&
        project.targetIsGitRepo()
      );
    },
    toolHelp: async (name: string) => {
      const tools = host.deps.config?.paths.TOOLS_DIR;
      return tools
        ? skillHelp(join(tools, name), `Run \`${name} --help\`.`)
        : undefined;
    },
    get home() {
      return host.defaultEnvironment;
    },
    treeRoot: (agent: string) => {
      if (!host.deps.load(agent, ["id"]))
        throw Object.assign(new Error("Agent not found"), { status: 404 });
      return host.deps.treeRoot?.(agent);
    },
    connection: async (label = host.defaultEnvironment) => {
      if (label === "local")
        return { connection: await host.environment(), install: null };
      const place = host.places.place(label);
      const state = place?.state();
      if (!place || !state?.connected) return;
      if (label === host.defaultEnvironment && !host.home()?.files()) return;
      return {
        connection: place.connection(HOME_AGENT),
        install: state.install ?? null,
      };
    },
    files: (label = host.defaultEnvironment) => {
      if (label === "local") return local;
      if (label === host.defaultEnvironment)
        return host.home()?.files() ?? undefined;
      const place = host.places.place(label);
      const state = place?.state();
      if (!place || !state?.connected) return;
      return new RemoteExecutionEnv({
        connection: place.connection(HOME_AGENT),
        id: `pi-env:machine:${label}`,
        cwd: state.data ?? "/",
      });
    },
  };
}
