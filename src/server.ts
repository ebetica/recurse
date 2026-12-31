// Probe loopback and the configured address before loading the app and opening TCP.
import { createConnection } from "node:net";
import { leaveAgentShell } from "./local_roots";

/** `bun src/server.ts --host H --port P [--check]`, as src/local.ts runs it. */
function parseArgs(argv: readonly string[]): {
  host: string;
  port: number;
  check: boolean;
} {
  const out = { host: "127.0.0.1", port: 8000, check: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const [name, inline] = arg.includes("=") ? arg.split("=", 2) : [arg, null];
    const value = () => {
      const next = inline ?? argv[++i];
      if (next === undefined) throw new Error(`${name} needs a value`);
      return next;
    };
    if (name === "--check") out.check = true;
    else if (name === "--host") out.host = value();
    else if (name === "--port") {
      const text = value();
      if (!/^\d{1,5}$/.test(text) || Number(text) > 65535)
        throw new Error(`invalid --port: ${text}`);
      out.port = Number(text);
    } else throw new Error(`unknown argument: ${arg}`);
  }
  return out;
}

// Compose --check without listening or writing live server state.
// Use private temp CHAT_DATA_DIR/RECURSE_HOME/HOME; drop PI_CODING_AGENT_DIR
// so Settings follows that root. Remove it afterward; other env stays caller's.
async function checkCompose(
  buildApp: typeof import("./web").buildApp,
): Promise<void> {
  const { mkdir, mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const scratch = await mkdtemp(join(tmpdir(), "recurse-check-"));
  try {
    const env = {
      ...process.env,
      CHAT_DATA_DIR: join(scratch, "data"),
      RECURSE_HOME: join(scratch, "settings"),
      HOME: join(scratch, "home"),
    } as Record<string, string | undefined>;
    await mkdir(env.CHAT_DATA_DIR!, { recursive: true });
    delete env.PI_CODING_AGENT_DIR;
    const { WebLogSink } = await import("./web");
    const app = await buildApp({ env, sink: new WebLogSink() });
    await app.instance.shutdown();
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

async function assertPortAvailable(host: string, port: number): Promise<void> {
  if (port === 0) return;
  const addresses = new Set([
    "127.0.0.1",
    ...(host === "::" ? ["::1"] : host === "0.0.0.0" ? [] : [host]),
  ]);
  for (const address of addresses) {
    await new Promise<void>((resolve, reject) => {
      const probe = createConnection({ host: address, port });
      probe.once("connect", () => {
        probe.destroy();
        reject(new Error(`port ${port} is already in use by another server`));
      });
      probe.once("error", () => resolve());
      probe.setTimeout(1000, () => {
        probe.destroy();
        reject(
          new Error(`port ${port} startup probe timed out for ${address}`),
        );
      });
    });
  }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (!args.check) {
    // A server started from an agent's shell: what it starts isn't that shell's.
    // Bun.spawn without `env` still passes the id on; the launch sweep spares those.
    await leaveAgentShell();
    await assertPortAvailable(args.host, args.port);
  }
  const { buildApp } = await import("./web");
  if (args.check) {
    await checkCompose(buildApp);
    process.exit(0);
  }
  const app = await buildApp({ env: process.env });
  const running = await app.serve({
    host: args.host,
    port: args.port,
    installSignals: true,
  });
  console.log(`recurse server listening on ${running.url}`);
  // Invariant: The signal handlers close the server; exit once shutdown has
  // finished.
  await new Promise<void>((resolve) => {
    let stopping = false;
    const done = () => {
      if (stopping) return;
      stopping = true;
      running.close().then(resolve, resolve);
    };
    process.on("SIGINT", done);
    process.on("SIGTERM", done);
  });
  process.exit(0);
}

if (import.meta.main)
  main().catch((error) => {
    console.error(
      error instanceof Error ? (error.stack ?? error.message) : error,
    );
    process.exit(1);
  });
