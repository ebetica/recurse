// Runs one launcher call in a fresh Bun child under the server's pi-env daemon.
import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { Connection } from "@earendil-works/pi-env";
import { jsonLine, jsonLineReader } from "recurse/json-lines";

const CHILD = fileURLToPath(new URL("./child.ts", import.meta.url));
const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_TIMEOUT_MS = 600_000;
const GRACE_MS = 5_000;
const DEFAULT_IDLE_SECONDS = 300;

export interface Idle {
  seconds: number;
  suspends: boolean;
  decides: boolean;
}

interface LauncherCall {
  signal: AbortSignal;
  file: string;
  call: "start" | "stop" | "suspend" | "resume" | "idle";
  input: Record<string, unknown>;
  env: Record<string, string | undefined>;
  connection: Connection;
}

export async function runLauncher(
  options: LauncherCall,
): Promise<{ result: unknown; idle: Idle | null }> {
  let reply:
    | { result?: unknown; error?: string; idle?: Idle | null }
    | undefined;
  let wake = () => {};
  const prefix = `${randomUUID()} `;
  const { openProcess } = await import("@earendil-works/pi-env");
  options.signal.throwIfAborted();
  const proc = await openProcess(options.connection, {
    cwd: dirname(options.file),
    argv: [process.execPath, "--config=/dev/null", "--no-env-file", CHILD],
    env: {
      ...Object.fromEntries(
        Object.entries(options.env).filter(
          (entry): entry is [string, string] =>
            entry[1] !== undefined && !/^(BUN|NODE)_/.test(entry[0]),
        ),
      ),
      BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
    },
    inheritEnv: false,
    onStdout: jsonLineReader((value) => {
      reply ??= value as typeof reply;
      wake();
    }, prefix),
  });
  let code: number | undefined;
  const exited = proc.exited.then(
    (value) => void (code = value),
    () => {},
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = () => wake();
  options.signal.addEventListener("abort", stop, { once: true });
  try {
    options.signal.throwIfAborted();
    proc.write(
      jsonLine({
        file: options.file,
        call: options.call,
        input: options.input,
        prefix,
        timeouts: { fallback: DEFAULT_TIMEOUT_MS, max: MAX_TIMEOUT_MS },
        idleSeconds: DEFAULT_IDLE_SECONDS,
      }),
    );
    await Promise.race([
      exited,
      new Promise<void>((done) => {
        wake = done;
        timer = setTimeout(done, MAX_TIMEOUT_MS + GRACE_MS);
      }),
    ]);
    options.signal.throwIfAborted();
    if (reply?.error !== undefined) throw new Error(reply.error);
    if (reply === undefined)
      throw new Error(
        code === undefined
          ? `timed out after ${MAX_TIMEOUT_MS / 1000} s`
          : `exited with code ${code} before finishing`,
      );
    const idle = reply.idle;
    return {
      result: reply.result,
      idle:
        typeof idle?.seconds === "number" && idle.seconds > 0
          ? {
              seconds: idle.seconds,
              suspends: idle.suspends === true,
              decides: idle.decides === true,
            }
          : null,
    };
  } finally {
    options.signal.removeEventListener("abort", stop);
    clearTimeout(timer);
    proc.close();
    await exited;
  }
}
