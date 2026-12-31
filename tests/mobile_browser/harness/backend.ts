import { pbkdf2Sync } from "node:crypto";
import { mkdir, mkdtemp, readFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { retire } from "../../../src/utils/trash";
import {
  browserProgress,
  currentGroup,
  currentGroupLog,
  logBarriers,
} from "./group_log";
import { modelTraceEnv } from "./model_steps";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { BrowserContext } from "playwright";

export const ROOT = join(import.meta.dir, "../../..");
export const LOGIN = "browser-test-password";
let rootId: string | undefined;
async function freePort(): Promise<number> {
  const probe = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response(),
  });
  const port = probe.port;
  await probe.stop(true);
  if (!port || port === 8000)
    throw new Error("browser tests require an explicit free non-default port");
  return port;
}

export const rootAgentId = (): string => {
  if (!rootId) throw new Error("browser test server has not started");
  return rootId;
};

async function waitReady(
  base: string,
  deadline = Date.now() + 30_000,
  headers: Record<string, string> = {},
): Promise<void> {
  let last = "unknown";
  while (Date.now() < deadline) {
    let failed = false;
    try {
      const response = await fetch(`${base}__browser-test/ready`, {
        headers,
        signal: AbortSignal.timeout(1000),
      });
      last = String(response.status);
      if (response.status === 200) return;
      failed = response.status === 500;
      if (failed) last = await response.text();
    } catch (error) {
      last = String(error);
    }
    if (failed) throw new Error(`browser test server setup failed: ${last}`);
    await Bun.sleep(100);
  }
  throw new Error(
    `browser test server did not become ready (/__browser-test/ready: ${last})`,
  );
}

export function scrubServerLogTail(lines: readonly string[]): string {
  return lines
    .slice(-40)
    .map((line) => {
      const text = line.replace(/^\S+ \d+ (?:stdout|stderr): /, "").trim();
      if (
        /^\[startup\] step=[a-z_]+ duration_seconds=[\d.]+(?: [a-z_]+=\d+)*$/.test(
          text,
        )
      )
        return text;
      const code = text.match(
        /\b(EADDRINUSE|EACCES|ENOENT|ENOSPC|ENOMEM|EMFILE|ENFILE|ECONNREFUSED|EROFS|EINVAL|EIO|EBUSY|ETIMEDOUT)\b/,
      );
      if (code) return `native error: ${code[1]}`;
      const frame = text.match(/^at ([\w.<> ]+) \(([^()]+):(\d+):(\d+)\)$/);
      if (frame)
        return `at ${frame[1]} (${basename(frame[2]!).replace(/[^\w.-]/g, "_")}:${frame[3]}:${frame[4]})`;
      const type = text.match(/^(\w*Error|error):/);
      if (type) return `${type[1]}: <message redacted>`;
      return "<redacted>";
    })
    .join("\n")
    .slice(-8192);
}

export async function drainedServerLog(
  base: string,
  pid: number,
): Promise<string> {
  const groupLog = currentGroupLog();
  if (!groupLog) throw new Error("browser group log is not open");
  const marker = `browser-log-barrier-${crypto.randomUUID()}`;
  const drained = ["stdout", "stderr"].map(
    (stream) =>
      new Promise<void>((resolve) => {
        logBarriers.set(`${pid}:${stream}:${marker}`, resolve);
      }),
  );
  await postFixture(base, "file-edit-log-barrier", { marker });
  await Promise.all(drained);
  await groupLog.file.sync();
  return readFile(groupLog.path, "utf8");
}

async function logIn(base: string, deadline: number): Promise<string> {
  const response = await fetch(`${base}login`, {
    method: "POST",
    redirect: "manual",
    body: new URLSearchParams({ password: LOGIN }),
    signal: AbortSignal.timeout(Math.max(0, deadline - Date.now())),
  });
  const cookie = response.headers.get("set-cookie")?.split(";")[0];
  if (response.status !== 303 || !cookie)
    throw new Error(`browser test login failed: ${response.status}`);
  return cookie;
}

type BrowserServer = {
  process: any;
  base: string;
  data: string;
  root: string;
  cookie: string | undefined;
};

type BrowserServerOptions = {
  auth?: boolean;
  pluginSwitches?: Record<string, boolean>;
  sourceRoot?: string;
  frontendRoot?: string;
};

export function startServer(
  options: BrowserServerOptions & { auth: true },
): Promise<BrowserServer & { cookie: string }>;
export function startServer(
  options?: BrowserServerOptions,
): Promise<BrowserServer>;
export async function startServer(
  options: BrowserServerOptions = {},
): Promise<BrowserServer> {
  browserProgress("server-prepare");
  if (!options.auth) rootId = undefined;
  const data = await mkdtemp(join(tmpdir(), "recurse-browser-"));
  await mkdir(join(data, "home"), { recursive: true });
  await mkdir(join(data, "data"), { recursive: true });
  if (options.pluginSwitches)
    await Bun.write(
      join(data, "data", "config", "plugins.json"),
      JSON.stringify(options.pluginSwitches),
    );
  await mkdir(join(data, "settings", "pi-agent"), {
    recursive: true,
    mode: 0o700,
  });
  const target = join(data, "target-repo");
  await mkdir(target, { recursive: true });
  const requestedPort = await freePort();
  const env: Record<string, string> = {
    HOME: join(data, "home"),
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    LANG: "C.UTF-8",
    TZ: "UTC",
    CHAT_DATA_DIR: join(data, "data"),
    CHAT_REPO_URL: target,
    RECURSE_HOME: join(data, "settings"),
    PI_CODING_AGENT_DIR: join(data, "settings", "pi-agent"),
    RECURSE_TEMP_ROOT: join(data, "scratch"),
    PI_BG_SHELL_STATE_DIR: join(data, "pi-bg"),
    RECURSE_BROWSER_VERSION: "browser-e2e-current",
    RECURSE_FRONTEND_LIVE: options.frontendRoot ? "1" : "0",
    ...(options.frontendRoot && {
      RECURSE_BROWSER_TEST_FRONTEND_ROOT: options.frontendRoot,
    }),
    RECURSE_ISOLATED_ROOT: data,
    ...modelTraceEnv(),
    PORT: String(requestedPort),
  };
  if (currentGroup() === "settings-sign-in") {
    env.ANTHROPIC_FEDERATION_RULE_ID = "test-rule";
    env.ANTHROPIC_ORGANIZATION_ID = "org-browser-test";
    env.ANTHROPIC_IDENTITY_TOKEN_FILE = join(data, "identity");
    await Bun.write(env.ANTHROPIC_IDENTITY_TOKEN_FILE, "browser-test-identity");
  }
  if (options.auth) {
    const salt = "00112233445566778899aabbccddeeff";
    env.CHAT_AUTH_SALT = salt;
    env.CHAT_AUTH_HASH = pbkdf2Sync(
      LOGIN,
      Buffer.from(salt, "hex") as unknown as Uint8Array<ArrayBuffer>,
      600_000,
      32,
      "sha256",
    ).toString("hex");
  }
  const recording = options.sourceRoot
    ? undefined
    : process.env.RECURSE_BROWSER_COVERAGE;
  if (recording) env.RECURSE_SERVER_COVERAGE_PORT = String(requestedPort);
  let announce!: (port: number) => void;
  const listening = new Promise<number>((resolve) => (announce = resolve));
  const deadline = Date.now() + 30_000;
  const child = Bun.spawn(
    recording
      ? [
          "bun",
          "test",
          "--coverage",
          "--coverage-reporter=lcov",
          `--coverage-dir=${join(recording, "server", currentGroup(), basename(data))}`,
          join(import.meta.dir, "../server_coverage.test.ts"),
        ]
      : [
          "bun",
          join(
            options.sourceRoot ?? ROOT,
            "tests/mobile_browser/browser_test_app.ts",
          ),
          String(requestedPort),
        ],
    {
      cwd: ROOT,
      env,
      stdout: "pipe",
      stderr: "pipe",
      detached: true,
      ipc(message) {
        if (
          message?.type === "browser-test-listening" &&
          Number.isSafeInteger(message.port) &&
          message.port > 0 &&
          message.port <= 65535
        )
          announce(message.port);
      },
    },
  );
  browserProgress(`server-listen pid=${child.pid}`);
  const log = currentGroupLog();
  const tail: string[] = [];
  const readers = (
    [
      ["stdout", child.stdout],
      ["stderr", child.stderr],
    ] as const
  ).map(([name, stream]) => {
    const capture = (async () => {
      for await (const line of createInterface({
        input: Readable.fromWeb(stream as any),
      })) {
        tail.push(line.slice(0, 2048));
        if (tail.length > 40) tail.shift();
        await log?.file.write(
          `${new Date().toISOString()} ${child.pid} ${name}: ${line}\n`,
        );
        const key = `${child.pid}:${name}:${line}`;
        logBarriers.get(key)?.();
        logBarriers.delete(key);
      }
    })();
    void capture.catch(() => undefined);
    log?.readers.push(capture);
    return capture;
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const port = await Promise.race([
      listening,
      child.exited.then((code) => {
        throw new Error(
          `browser test server exited before listening (exit ${code})`,
        );
      }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new Error(
                "browser test server did not announce its listening port",
              ),
            ),
          Math.max(0, deadline - Date.now()),
        );
      }),
    ]);
    clearTimeout(timer);
    const listeningMs = Date.now() - (deadline - 30_000);
    const base = `http://127.0.0.1:${port}/`;
    browserProgress(`server-ready pid=${child.pid}`);
    const cookie = options.auth ? await logIn(base, deadline) : undefined;
    const headers: Record<string, string> = cookie ? { cookie } : {};
    await waitReady(base, deadline, headers);
    console.log(
      `Server startup: ${JSON.stringify({ group: currentGroup(), pid: child.pid, listening_ms: listeningMs, ready_ms: Date.now() - (deadline - 30_000) })}`,
    );
    browserProgress(`server-root pid=${child.pid}`);
    const rootDeadline = Date.now() + 5_000;
    let root: string | undefined;
    while (Date.now() < rootDeadline && !root) {
      const response = await fetch(`${base}api/tree`, { headers });
      if (response.status === 200) {
        const tree = (await response.json()) as any[];
        root = tree.find((node) => node.parent == null)?.id;
      }
      if (!root) await Bun.sleep(50);
    }
    if (!root) throw new Error("browser test server returned no root agent");
    if (!options.auth) rootId = root;
    return { process: child, base, data, root, cookie };
  } catch (error) {
    await stopServer({ process: child, data });
    await Promise.allSettled(readers);
    console.error(
      `Browser server log tail (exit ${child.exitCode}, scrubbed):\n${scrubServerLogTail(tail) || "<no output>"}`,
    );
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export function addServerCookie(
  context: BrowserContext,
  server: { base: string; cookie: string },
): Promise<void> {
  return context.addCookies([
    {
      name: "chat_auth",
      value: server.cookie.slice("chat_auth=".length),
      url: server.base,
      httpOnly: true,
      sameSite: "Lax",
    },
  ]);
}

export async function stopServer(server: {
  process: any;
  data: string;
}): Promise<void> {
  const pid = Number(server.process.pid);
  const signalGroup = (signal: NodeJS.Signals): void => {
    try {
      process.kill(-pid, signal);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  };
  const groupExists = (): boolean => {
    try {
      process.kill(-pid, 0);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
      throw error;
    }
  };
  const waitForExit = async (ms: number): Promise<void> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        server.process.exited,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, ms);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };
  browserProgress(`server-stop pid=${pid}`);
  signalGroup("SIGTERM");
  await waitForExit(10_000);
  if (groupExists()) signalGroup("SIGKILL");
  await waitForExit(5_000);
  for (let attempt = 0; attempt < 250 && groupExists(); attempt++) {
    signalGroup("SIGKILL");
    await Bun.sleep(20);
  }
  if (groupExists())
    throw new Error(`browser backend process group ${pid} survived cleanup`);
  browserProgress(`server-data-remove pid=${pid}`);
  retire(server.data, join(tmpdir(), ".trash"));
}

export async function postFixture(
  base: string,
  name: string,
  data?: unknown,
): Promise<any> {
  const response = await fetch(`${base}__browser-test/${name}`, {
    method: "POST",
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  if (!response.ok)
    throw new Error(`${name}: ${response.status} ${await response.text()}`);
  return response.json();
}
