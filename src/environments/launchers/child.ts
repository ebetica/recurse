// One launcher call in a fresh Bun process, answering run.ts in JSON lines.
import { pathToFileURL } from "node:url";
import {
  jsonLine,
  stdinLines,
} from "../../extensions/extra/json-lines/index.ts";

type Launcher = {
  start(input: {
    name: string;
    label: string;
    token: string;
    release: unknown;
    agent: { id: string };
  }): Promise<{ address: string } | { error: string }>;
  stop(input: { name: string; label: string }): Promise<void>;
  suspend?(input: { name: string; label: string }): Promise<void>;
  resume?(input: {
    name: string;
    label: string;
    release: unknown;
  }): Promise<{ address: string } | { error: string }>;
  idle?(input: {
    name: string;
    label: string;
    agents: string[];
    idleSeconds: number;
    lastUsedAt: string;
  }): Promise<"stop" | "suspend" | "keep">;
  idleSeconds?: number;
  timeout?: number;
};

type Input = {
  file: string;
  call: string;
  input: unknown;
  prefix: string;
  timeouts: { fallback: number; max: number };
  idleSeconds: number;
};

// Captured before the file loads, so the launcher cannot redirect replies.
const write = process.stdout.write.bind(process.stdout);
let prefix = "";
const finish = (message: Record<string, unknown>, code = 0): void =>
  void write(jsonLine(message, prefix), () => process.exit(code));
const fail = (error: unknown) =>
  finish({ error: error instanceof Error ? error.message : String(error) }, 1);

async function run(input: Input): Promise<void> {
  prefix = input.prefix;
  const module = (await import(pathToFileURL(input.file).href)) as Partial<
    Record<string, unknown> & Launcher
  >;
  const call = module[input.call];
  if (typeof call !== "function")
    throw new Error(`the launcher exports no ${input.call} function`);
  const timeout =
    typeof module.timeout === "number" && module.timeout > 0
      ? Math.min(module.timeout, input.timeouts.max)
      : input.timeouts.fallback;
  setTimeout(
    () => fail(new Error(`timed out after ${timeout / 1000} s`)),
    timeout,
  );
  const suspends =
    typeof module.suspend === "function" && typeof module.resume === "function";
  const decides = typeof module.idle === "function";
  const seconds = module.idleSeconds;
  const idle =
    suspends || decides
      ? {
          seconds:
            typeof seconds === "number" &&
            Number.isFinite(seconds) &&
            seconds > 0
              ? seconds
              : input.idleSeconds,
          suspends,
          decides,
        }
      : null;
  finish({ result: (await call(input.input)) ?? null, idle });
}

process.on("unhandledRejection", fail);
process.on("uncaughtException", fail);
for await (const line of stdinLines()) {
  run(JSON.parse(line) as Input).catch(fail);
  break;
}
