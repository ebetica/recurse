// One hook event in a fresh Bun process (run.ts): read the input line, load
// a Pi extension file with a stub `pi`, run its handlers as Pi does and reply
// in JSON lines behind the run's prefix. Only `pi.on`, `pi.exec` and the
// IGNORED calls work; other `pi.*` and `ctx.*` throw.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import { jsonLine, stdinLines } from "recurse/json-lines";

type Input = {
  file: string;
  /** On a remote environment: the file's text, loaded from a scratch copy. */
  source?: string;
  event?: string;
  payload?: Record<string, unknown>;
  agentId: string;
  prefix: string;
  defaultTimeout?: number;
  timeouts?: { fallback: number; max: number };
};
type Handler = (event: unknown, ctx: unknown) => unknown;
type Message = Record<string, unknown>;

// Captured before the hook loads, so the hook cannot redirect replies.
const write = process.stdout.write.bind(process.stdout);
let prefix = "";
const send = (message: Message) => void write(jsonLine(message, prefix));
// Exit only once the last message is written; an early exit can lose it.
const finish = (message: Message, code = 0): void =>
  void write(jsonLine(message, prefix), () => process.exit(code));
/** The error's message, with the line and column of a load error. */
const describe = (error: unknown) => {
  if (!(error instanceof Error)) return String(error);
  const at = (error as { position?: { line?: number; column?: number } })
    .position;
  return at?.line
    ? `${error.message} at ${at.line}:${at.column}`
    : error.message;
};
const fail = (error: unknown) => finish({ error: describe(error) }, 1);
/** Import the hook file, or a scratch copy of the text sent from the server. */
async function load(input: Input): Promise<unknown> {
  if (input.source === undefined)
    return await import(pathToFileURL(input.file).href);
  const dir = await mkdtemp(join(tmpdir(), "recurse-hook-"));
  try {
    const copy = join(dir, basename(input.file));
    await writeFile(copy, input.source, { mode: 0o600 });
    return await import(pathToFileURL(copy).href);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
/** No-op Pi calls, reported as `pi.<name>` events so listings flag them. */
const IGNORED = [
  "registerCommand",
  "registerTool",
  "registerShortcut",
  "registerFlag",
  "registerMessageRenderer",
];
const unsupported = (name: string) => () => {
  throw new Error(`${name} is not supported in Recurse hooks`);
};
const object = (value: unknown): value is Message =>
  typeof value === "object" && value !== null && !Array.isArray(value);

async function exec(
  command: string,
  args: string[] = [],
  options: { signal?: AbortSignal; timeout?: number; cwd?: string } = {},
) {
  const proc = Bun.spawn([command, ...args], {
    cwd: options.cwd ?? process.cwd(),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    signal: options.signal,
    timeout: options.timeout,
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, code, killed: proc.signalCode !== null };
}

async function run(input: Input): Promise<void> {
  prefix = input.prefix;
  const handlers = new Map<string, Handler[]>();
  const ignored = new Set<string>();
  const api: Message = {
    ...Object.fromEntries(
      IGNORED.map((name) => [name, () => void ignored.add(`pi.${name}`)]),
    ),
    on(name: string, handler: Handler) {
      const list = handlers.get(name) ?? [];
      handlers.set(name, [...list, handler]);
      return () => {
        const current = handlers.get(name) ?? [];
        handlers.set(
          name,
          current.filter((item) => item !== handler),
        );
      };
    },
    exec,
  };
  const pi = new Proxy(api, {
    get: (target, key) =>
      typeof key === "symbol" || key === "then"
        ? undefined
        : (target[key] ?? unsupported(`pi.${key}`)),
  });
  const module = (await load(input)) as Message;
  if (typeof module.default !== "function")
    throw new Error("the file has no default export function");
  // v0.9.4 servers send only timeouts and cap handlers at its maximum.
  const legacy =
    input.defaultTimeout === undefined ? input.timeouts : undefined;
  const timeout =
    typeof module.timeout === "number" &&
    Number.isFinite(module.timeout) &&
    module.timeout > 0
      ? Math.min(module.timeout, legacy?.max ?? Infinity)
      : (input.defaultTimeout ?? legacy!.fallback);
  await (module.default as (pi: unknown) => unknown)(pi);
  const loaded = { events: [...handlers.keys(), ...ignored], timeout };
  if (!input.event) return finish(loaded);
  send(loaded);
  const controller = new AbortController();
  const deadline = performance.now() + timeout;
  const check = () => {
    const left = deadline - performance.now();
    if (left > 0) return void setTimeout(check, Math.min(left, 2 ** 31 - 1));
    controller.abort();
    fail(new Error(`timed out after ${timeout / 1000} s`));
  };
  check();
  const ui = new Proxy({}, { get: () => () => undefined });
  const fields: Message = {
    cwd: process.cwd(),
    signal: controller.signal,
    hasUI: false,
    agentId: input.agentId,
    ui,
  };
  const ctx = new Proxy(fields, {
    get: (target, key) => {
      if (typeof key === "symbol" || key === "then" || key === "toJSON")
        return undefined;
      if (key in target) return target[key];
      throw new Error(`ctx.${key} is not supported in Recurse hooks`);
    },
  });
  const event: Message = { type: input.event, ...input.payload };
  const messages: unknown[] = [];
  const replaced = new Set<string>();
  let env: Message | undefined;
  for (const handler of handlers.get(input.event) ?? []) {
    const result = await handler(event, ctx);
    if (!object(result)) continue;
    if (input.event === "tool_call" && result.block) {
      return finish({ result: { block: true, reason: result.reason } });
    }
    if (input.event === "tool_call" && object(result.input))
      event.input = result.input;
    if (
      input.event === "session_before_compact" &&
      (result.cancel === true || result.compaction !== undefined)
    )
      return finish({ result });
    if (
      (input.event === "before_agent_start" || input.event === "tool_result") &&
      result.env !== undefined
    ) {
      if (!object(result.env))
        throw new Error("returned env that is not an object");
      env = { ...env, ...result.env };
    }
    if (input.event === "before_agent_start" && result.message !== undefined)
      messages.push(result.message);
    const keys = {
      tool_result: ["content", "details", "isError"],
      agent_before_settle: ["entries", "continue"],
      context: ["messages"],
    }[input.event];
    for (const key of keys ?? [])
      if (result[key] !== undefined) {
        event[key] = result[key];
        replaced.add(key);
      }
  }
  const { input: args, content, details, isError, entries } = event;
  finish({
    result: {
      tool_call: { input: args },
      tool_result: { content, details, isError, env },
      before_agent_start: { messages, env },
      agent_before_settle: { entries, continue: event.continue },
      context: replaced.has("messages") ? { messages: event.messages } : {},
      session_before_compact: {},
    }[input.event],
  });
}

process.on("unhandledRejection", fail);
process.on("uncaughtException", fail);
for await (const line of stdinLines()) {
  run(JSON.parse(line) as Input).catch(fail);
  break;
}
