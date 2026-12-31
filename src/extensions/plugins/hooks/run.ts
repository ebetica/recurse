// Run one hook file for one event in a fresh Bun child (child.ts, this
// install's Bun) via pi-env `openProcess` on the agent's environment, whose daemon
// owns its group. Input and replies are JSON lines behind a per-run prefix.
// Stopped on reply, timeout or Stop; no BUN_*/NODE_* reach it.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import type { Connection } from "@earendil-works/pi-env";
import { jsonLine, jsonLineReader } from "recurse/json-lines";

const CHILD = fileURLToPath(new URL("./child.ts", import.meta.url));
/** The child's path inside any Recurse install. */
const CHILD_IN_INSTALL = "src/extensions/plugins/hooks/child.ts";
/** Load time, and handler time for a file that sets no `timeout`. */
const DEFAULT_TIMEOUT_MS = 30_000;
/** How long past its timeout a child that cannot stop itself is given. */
const GRACE_MS = 2_000;

interface HookRunOptions {
  file: string;
  /** Omitted: load the file and report its events only. */
  event?: string;
  payload?: Record<string, unknown>;
  cwd: string;
  /** Passed through hookEnvironment. */
  env: Record<string, string>;
  agentId: string;
  /** Stops the hook, as a timeout does. */
  signal?: AbortSignal;
  /** The agent's environment. */
  environment: Connection;
  /** A remote environment's Bun and Recurse folder; the file's text is sent there. */
  install?: { bun: string; root: string };
}

type Reply = {
  events?: string[];
  timeout?: number;
  result?: unknown;
  error?: string;
};

/** The child's environment: `base` without Bun and Node settings, and no
 * transpiler cache an agent could fill. */
function hookEnvironment(base: Record<string, string>): Record<string, string> {
  const env = Object.fromEntries(
    Object.entries(base).filter(([name]) => !/^(BUN|NODE)_/.test(name)),
  );
  return { ...env, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" };
}

/** A failed run; `events` when the file loaded before it failed, `broken`
 * when loading it threw. */
export class HookRunError extends Error {
  constructor(
    message: string,
    readonly events?: string[],
    readonly broken = false,
  ) {
    super(message);
  }
}

/** The events the file registered, and its handlers' combined result. */
export async function runHook(
  options: HookRunOptions,
): Promise<{ events: string[]; result?: unknown }> {
  let loaded: { events: string[]; timeout: number; at: number } | undefined;
  let outcome: Reply | undefined;
  let wake = () => {};
  let ended: { code?: number; error?: unknown } | undefined;
  const prefix = `${randomUUID()} `;
  const read = jsonLineReader((value) => {
    const reply = value as Reply;
    if (!loaded && Array.isArray(reply.events))
      loaded = {
        events: reply.events.filter((name) => typeof name === "string"),
        timeout: reply.timeout ?? DEFAULT_TIMEOUT_MS,
        at: performance.now(),
      };
    else outcome ??= reply;
    wake();
  }, prefix);
  options.signal?.throwIfAborted();
  // Loaded on first use, keeping it off the server's import path.
  const { openProcess } = await import("@earendil-works/pi-env");
  const { install } = options;
  const source = install && (await readFile(options.file, "utf8"));
  // A remote environment's own environment gives the hook its PATH and HOME.
  const proc = await openProcess(options.environment, {
    cwd: options.cwd,
    argv: [
      install?.bun ?? process.execPath,
      "--config=/dev/null",
      "--no-env-file",
      ...(install
        ? [
            "-e",
            `const path=${JSON.stringify(join(install.root, CHILD_IN_INSTALL))};await import(await Bun.file(path).exists()?path:${JSON.stringify(join(install.root, "src/extensions/extra/hooks/child.ts"))});`,
          ]
        : [CHILD]),
    ],
    env: hookEnvironment(options.env),
    inheritEnv: install !== undefined,
    onStdout: read,
  });
  const exited = proc.exited.then(
    (code) => void (ended = { code }),
    (error: unknown) => void (ended = { error }),
  );
  const started = performance.now();
  const stop = () => wake();
  options.signal?.addEventListener("abort", stop);
  try {
    proc.write(
      jsonLine({
        file: options.file,
        ...(source === undefined ? {} : { source }),
        event: options.event,
        payload: options.payload,
        agentId: options.agentId,
        prefix,
        defaultTimeout: DEFAULT_TIMEOUT_MS,
        // v0.9.4 remote children still require both fields.
        timeouts: { fallback: DEFAULT_TIMEOUT_MS, max: 60_000 },
      }),
    );
    while (!outcome && !ended) {
      if (loaded && !options.event) break;
      if (options.signal?.aborted)
        throw new HookRunError("stopped", loaded?.events);
      const limit = loaded
        ? loaded.at + loaded.timeout + GRACE_MS
        : started + DEFAULT_TIMEOUT_MS + GRACE_MS;
      const left = limit - performance.now();
      if (left <= 0)
        throw new HookRunError(
          `timed out after ${(loaded?.timeout ?? DEFAULT_TIMEOUT_MS) / 1000} s`,
          loaded?.events,
        );
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        exited,
        new Promise<void>((done) => {
          wake = done;
          timer = setTimeout(done, Math.min(left, 2 ** 31 - 1));
        }),
      ]);
      clearTimeout(timer);
    }
    if (outcome?.error !== undefined)
      throw new HookRunError(outcome.error, loaded?.events, !loaded);
    if (!loaded || (options.event && !outcome))
      throw new HookRunError(
        ended?.error === undefined
          ? `exited with code ${ended?.code} before finishing`
          : `failed: ${String((ended.error as Error)?.message ?? ended.error)}`,
        loaded?.events,
      );
    return { events: loaded.events, result: outcome?.result };
  } finally {
    options.signal?.removeEventListener("abort", stop);
    proc.close();
    await exited;
  }
}
