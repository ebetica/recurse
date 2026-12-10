// Changes-pane Git on another environment, through the server's own pi-env
// connection: fixed argv, no shell, no inherited environment, at most the
// caller's bytes. Calls stop at their own limit and the request's deadline;
// after one goes unanswered, later calls fail at once and the route says 503.
import {
  BACKGROUND_CONTEXT,
  withAbortSignal,
  type Context,
} from "@earendil-works/chord/context";
import { RemoteExecutionEnv } from "@earendil-works/pi-env";
import type { GitText } from "./git";
import {
  asConnection,
  ENVIRONMENT_GIT_ENV,
  type EnvironmentClient,
} from "./environments";
import { anyAbortSignal } from "./utils";
import type { GitPlace } from "./workdir_git";

const CALL_MS = 15_000;
const FAILED: GitText = { text: null, truncated: true, code: 1 };

/** One request's Git place on environment `label`, stopping when `deadline`
 * aborts; `unavailable` turns true once a call there went unanswered. */
export class RemoteGitPlace implements GitPlace {
  unavailable = false;
  readonly #files: RemoteExecutionEnv;

  constructor(
    private readonly client: EnvironmentClient,
    label: string,
    agent: string,
    private readonly deadline: AbortSignal,
  ) {
    const state = client.state;
    if (state.state !== "connected")
      throw new Error(`environment ${label} is not connected`);
    this.#files = new RemoteExecutionEnv({
      connection: asConnection(client.connection(agent)),
      id: `pi-env:machine:${label}`,
      cwd: state.welcome.data ?? "/",
    });
  }

  async git(
    args: string[],
    wt: string,
    limit: number,
    timeout: number,
    signal?: AbortSignal,
  ): Promise<GitText> {
    const kept: Uint8Array[] = [];
    let size = 0;
    let truncated = false;
    const encoder = new TextEncoder();
    const full = new AbortController();
    const ran = await this.#bounded(
      (context) =>
        this.#files.exec(
          ["git", "--no-replace-objects", "--no-optional-locks", ...args],
          {
            cwd: wt,
            env: { ...ENVIRONMENT_GIT_ENV },
            inheritEnv: false,
            timeout: Math.min(timeout, CALL_MS / 1000),
            onOutput: (text, _context, info) => {
              if (info.stream !== "stdout" || truncated) return;
              const bytes = encoder.encode(text);
              const room = Math.max(0, limit - size);
              kept.push(bytes.subarray(0, room));
              size += Math.min(bytes.length, room);
              if (bytes.length > room) {
                truncated = true;
                full.abort();
              }
            },
          },
          context,
        ),
      [full.signal, ...(signal ? [signal] : [])],
    );
    const text = new TextDecoder().decode(concat(kept, size));
    if (truncated) return { text, truncated: true, code: 1 };
    if (!ran?.ok) {
      if (ran && this.client.state.state !== "connected")
        this.unavailable = true;
      return FAILED;
    }
    return { text, truncated: false, code: ran.value.exitCode };
  }

  async hasGit(): Promise<boolean> {
    return true;
  }

  async isDir(path: string): Promise<boolean> {
    return (await this.#info(path))?.kind === "directory";
  }

  async isFile(path: string): Promise<boolean> {
    return (await this.#info(path))?.kind === "file";
  }

  async resolve(path: string): Promise<string> {
    const found = await this.#bounded((context) =>
      this.#files.canonicalPath(path, context),
    );
    return found?.ok ? found.value : path;
  }

  async read(path: string, max: number): Promise<Uint8Array> {
    const opened = await this.#bounded((context) =>
      this.#files.openBinaryReader(path, undefined, context),
    );
    if (!opened?.ok) return new Uint8Array(0);
    const reader = opened.value;
    try {
      const info = await this.#bounded((context) => reader.info(context));
      if (!info?.ok || info.value.kind !== "file") return new Uint8Array(0);
      const bytes = await this.#bounded((context) =>
        reader.read(0, max + 1, context),
      );
      return bytes?.ok ? bytes.value.subarray(0, max + 1) : new Uint8Array(0);
    } finally {
      void reader.close(BACKGROUND_CONTEXT).catch(() => {});
    }
  }

  async #info(path: string) {
    const info = await this.#bounded((context) =>
      this.#files.fileInfo(path, context),
    );
    return info?.ok ? info.value : null;
  }

  /** `work` under a context that aborts at the deadline, after CALL_MS or
   * on `stops`; null when cut off or unanswered (only `stops` keep the
   * place available). */
  async #bounded<T>(
    work: (context: Context) => Promise<T>,
    stops: AbortSignal[] = [],
  ): Promise<T | null> {
    if (this.unavailable || this.deadline.aborted) {
      this.unavailable = true;
      return null;
    }
    const timer = AbortSignal.timeout(CALL_MS);
    const signal = anyAbortSignal([this.deadline, timer, ...stops]);
    let release = () => {};
    const result = await Promise.race([
      work(withAbortSignal(signal, BACKGROUND_CONTEXT)).catch(() => null),
      new Promise<null>((resolve) => {
        const done = () => resolve(null);
        signal.addEventListener("abort", done, { once: true });
        release = () => signal.removeEventListener("abort", done);
      }),
    ]);
    release();
    const stopped = stops.some((stop) => stop.aborted);
    if (this.deadline.aborted || timer.aborted || (result === null && !stopped))
      this.unavailable = true;
    return result;
  }
}

function concat(parts: Uint8Array[], size: number): Uint8Array {
  const out = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}
