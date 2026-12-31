import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { once } from "node:events";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  stat,
  writeFile,
} from "node:fs/promises";
import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { RemoteExecutionEnv } from "@earendil-works/pi-env";
import {
  asConnection,
  encodeFrame,
  Kind,
  EnvironmentClient,
  environmentVersion,
  packJson,
} from "../../src/extensions/plugins/environments";
import { startEnvironment } from "./fixtures/environment";
import { ShellRegistry } from "../../src/extensions/core/shells/registry";

const TOKEN = "rmt_test-token-0123456789abcdef";
const SECRET_A = "a".repeat(64);
const SECRET_B = "b".repeat(64);
const cleanup: (() => unknown)[] = [];

afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

async function until<T>(read: () => T | Promise<T>): Promise<NonNullable<T>> {
  for (;;) {
    const value = await read();
    if (value) return value as NonNullable<T>;
    await Bun.sleep(20);
  }
}

async function world() {
  const dataDir = await mkdtemp(join(tmpdir(), "environment-serve-"));
  const clock = { now: 1_000_000 };
  const environment = await startEnvironment({
    dataDir,
    port: 0,
    hostname: "127.0.0.1",
    token: TOKEN,
    release: "test",
    env: { ...process.env, RECURSE_ENVIRONMENT_TOKEN: TOKEN },
    now: () => clock.now,
  });
  cleanup.push(() => environment.stop());
  const calls: Request[] = [];
  const client = (
    options: {
      serverId?: string;
      secret?: string;
      token?: string;
      address?: string;
    } = {},
  ) => {
    const states: EnvironmentClient["state"][] = [];
    const made = new EnvironmentClient({
      label: "m1",
      address: options.address ?? environment.address("127.0.0.1"),
      token: options.token ?? TOKEN,
      serverId: options.serverId ?? "s1",
      serverSecret: options.secret ?? SECRET_A,
      onRequest: async (request) => {
        calls.push(request);
        return Response.json({ path: new URL(request.url).pathname });
      },
      onState: (state) => states.push(state),
    });
    made.start();
    cleanup.push(() => made.close());
    return { client: made, states };
  };
  return { dataDir, clock, environment, client, calls };
}

function exec(
  client: EnvironmentClient,
  agent: string,
  command: string,
  cwd: string,
) {
  let output = "";
  const done = client.connection(agent).request(
    "exec",
    { command, cwd, env: {}, inheritEnv: true },
    {
      onEvent: (_json, payload) =>
        (output += new TextDecoder().decode(payload)),
    },
  );
  return { done, output: () => output };
}

async function connected(states: EnvironmentClient["state"][]) {
  await until(() => states.some((state) => state.state === "connected"));
}

test("a loopback environment runs commands and file tools through the tunnel and keeps output across a drop", async () => {
  const { dataDir, environment, client } = await world();
  const { client: server, states } = client();
  await connected(states);
  const agentDir = join(dataDir, "servers", "s1", "agents", "a1");
  const env = new RemoteExecutionEnv({
    connection: asConnection(server.connection("a1")),
    id: "m1",
    cwd: agentDir,
  });
  expect(
    (
      await env.writeFile(
        join(agentDir, "note.txt"),
        "hello",
        BACKGROUND_CONTEXT,
      )
    ).ok,
  ).toBe(true);
  const read = await env.readTextFile(
    join(agentDir, "note.txt"),
    BACKGROUND_CONTEXT,
  );
  expect(read.ok && read.value).toBe("hello");
  const large = "x".repeat(10 * 1024 * 1024);
  expect(
    (
      await env.writeFile(
        join(agentDir, "large.txt"),
        large,
        BACKGROUND_CONTEXT,
      )
    ).ok,
  ).toBe(true);
  const back = await env.readTextFile(
    join(agentDir, "large.txt"),
    BACKGROUND_CONTEXT,
  );
  expect(back.ok && back.value.length).toBe(large.length);

  const running = exec(
    server,
    "a1",
    "echo before; while [ ! -f go ]; do sleep 0.02; done; seq 1 50000; echo after",
    agentDir,
  );
  await until(() => running.output().includes("before"));
  environment.unreachable = true;
  environment.dropTunnels();
  await until(() => states.at(-1)?.state === "disconnected");
  await writeFile(join(agentDir, "go"), "");
  await until(async () => {
    const text = await readFile(
      join(dataDir, "servers", "s1", "commands.json"),
      "utf8",
    ).catch(() => "[]");
    return (JSON.parse(text) as { exitCode: number | null }[]).some(
      (record) => record.exitCode === 0,
    );
  });
  environment.unreachable = false;
  const result = await running.done;
  expect(result.json.exitCode).toBe(0);
  const numbers = Array.from({ length: 50_000 }, (_, i) => `${i + 1}\n`);
  expect(running.output()).toBe(`before\n${numbers.join("")}after\n`);
  expect(states.filter((state) => state.state === "connected")).toHaveLength(2);
});

async function throttled() {
  const { environment, client, ...rest } = await world();
  const address = new URL(environment.address("127.0.0.1"));
  const downstream: Socket[] = [];
  const upstream: Socket[] = [];
  const proxy = createServer((near) => {
    const far = connect(environment.port, "127.0.0.1");
    near.pipe(far);
    far.pipe(near);
    near.on("error", () => far.destroy());
    far.on("error", () => near.destroy());
    far.on("close", () => near.destroy());
    downstream.push(far);
    upstream.push(near);
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  cleanup.push(() => {
    proxy.close();
    for (const far of downstream) far.destroy();
  });
  address.port = String((proxy.address() as AddressInfo).port);
  const stall = () => {
    downstream.at(-1)!.unpipe();
    downstream.at(-1)!.pause();
  };
  const block = () => {
    upstream.at(-1)!.unpipe();
    upstream.at(-1)!.pause();
  };
  const cut = async (states: EnvironmentClient["state"][]) => {
    environment.unreachable = true;
    downstream.at(-1)!.destroy();
    await until(() => states.at(-1)?.state === "disconnected");
  };
  const dir = await mkdtemp(join(tmpdir(), "environment-serve-logs-"));
  const registry = new ShellRegistry(
    { send: () => {}, error: () => {} },
    { logDir: dir, killGraceMs: 200 },
  );
  const run = (server: EnvironmentClient, command: string, agent = "a1") =>
    registry.run(command, "background", "/", undefined, undefined, {
      label: "m1",
      pairing: server.pairing,
      connection: asConnection(server.connection(agent)),
      env: {},
    });
  const flood = async (
    server: EnvironmentClient,
    name: string,
    mib: string,
  ) => {
    const file = join(dir, name);
    const shell = run(
      server,
      `echo $$ >${file}.pid; until [ -f ${file}.go ]; do sleep 0.02; done; for i in ${mib}; do head -c 1048576 /dev/zero; printf x >>${file}; done; echo LAST`,
    );
    const pid = Number(
      await until(() => readFile(`${file}.pid`, "utf8").catch(() => "")),
    );
    await until(() => shell.process);
    const printed = async (size: number) => {
      await writeFile(`${file}.go`, "");
      await until(
        async () => existsSync(file) && (await stat(file)).size >= size,
      );
    };
    return { shell, printed, ended: () => until(() => !alive(pid)) };
  };
  return {
    ...rest,
    environment,
    client: () => client({ address: address.href }),
    stall,
    block,
    cut,
    registry,
    run,
    flood,
  };
}

function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// Regression: #4428 output faster than the tunnel was dropped, so the command never ended and could not be stopped
test("a command on an environment that prints far more than the tunnel holds ends with all of it, and one whose output nobody reads holds up no other agent and can be stopped", async () => {
  const { dataDir, client, stall, registry, run, flood } = await throttled();
  const { client: server, states } = client();
  await connected(states);
  const long = run(server, "seq 1 12000000; echo LAST");
  await until(() => long.completed);
  expect(long.exitCode).toBe(0);
  expect((await stat(long.logPath)).size).toBe(96_888_902);

  await exec(server, "a2", "true", "/").done;
  const { shell, printed, ended } = await flood(
    server,
    "endless",
    "$(seq 100000)",
  );
  stall();
  await printed(8);
  run(server, "exec sleep 1000", "a2");
  await until(async () => {
    void exec(server, "a1", "true", "/").done.catch(() => {});
    const records = JSON.parse(
      await readFile(join(dataDir, "servers", "s1", "commands.json"), "utf8"),
    ) as { agent: string; pid?: number }[];
    return records.some((record) => record.agent === "a2" && record.pid);
  });
  await registry.stop(shell);
  expect(shell.completed).toBe(true);
  await ended();
});

// Regression: #4471 a command stopped before the environment's answer to its start arrived went on running
test("stopping a command whose start the environment has not answered ends it, at once or when the environment can be reached again", async () => {
  const { dataDir, environment, client, stall, block, cut, registry, run } =
    await throttled();
  const { client: server, states } = client();
  await connected(states);
  await exec(server, "a1", "true", "/").done;
  stall();
  const start = async (name: string) => {
    const file = join(dataDir, `${name}.pid`);
    const shell = run(server, `echo $$ >${file}; exec sleep 1000`);
    const pid = await until(() => readFile(file, "utf8").catch(() => ""));
    return { shell, pid: Number(pid) };
  };
  const turn = await start("turn");
  const task = await start("task");
  const unreached = await start("unreached");
  const abort = new AbortController();
  const waiting = registry.waitForLaunch(turn.shell, abort.signal);
  abort.abort();
  await waiting;
  await registry.stop(task.shell);
  await until(() => !alive(turn.pid) && !alive(task.pid));

  block();
  await registry.stop(unreached.shell);
  expect(alive(unreached.pid)).toBe(true);
  for (const { shell } of [turn, task, unreached]) {
    expect(shell.process).toBeUndefined();
    expect(shell.completed).toBe(true);
    expect(shell.launchErrorMessage).toBe(
      "Stopped before the environment confirmed the start; it may have run.",
    );
  }
  await cut(states);
  environment.unreachable = false;
  await until(() => !alive(unreached.pid));
}, 30_000);

// Regression: #4428 a command that had printed more than the tunnel holds was lost when the connection dropped
test("a command whose output is held back goes on after a dropped connection or a server restart, and ends after 24 h alone", async () => {
  const { clock, environment, client, stall, cut, flood } = await throttled();
  const first = client();
  await connected(first.states);
  const long = await flood(first.client, "long", "$(seq 24)");
  stall();
  await long.printed(8);
  await cut(first.states);
  environment.unreachable = false;
  await until(() => long.shell.completed);
  expect(long.shell.exitCode).toBe(0);
  expect((await stat(long.shell.logPath)).size).toBe(24 * 1048576 + 5);

  const orphan = await flood(first.client, "orphan", "$(seq 24)");
  await cut(first.states);
  await orphan.printed(8);
  first.client.close();
  environment.unreachable = false;
  const second = client();
  await connected(second.states);
  await orphan.printed(24);

  const alone = await flood(second.client, "alone", "$(seq 24)");
  await cut(second.states);
  await alone.printed(8);
  clock.now += 24 * 60 * 60 * 1000;
  environment.sweep();
  await alone.ended();
});

test("a restarted server re-adopts its commands, and 24 h without it stops them", async () => {
  const { dataDir, clock, environment, client } = await world();
  const first = client();
  await connected(first.states);
  const agentDir = join(dataDir, "servers", "s1", "agents", "a1");
  void exec(
    first.client,
    "a1",
    "echo $$ > pid; exec sleep 1000",
    agentDir,
  ).done.catch(() => {});
  const pid = Number(
    await until(() => readFile(join(agentDir, "pid"), "utf8").catch(() => "")),
  );
  first.client.close();

  const second = client();
  await connected(second.states);
  const commands = await second.client.commands();
  expect(commands).toMatchObject([
    { agent: "a1", op: "exec", exitCode: null, endedAt: null },
  ]);
  expect(process.kill(pid, 0)).toBe(true);

  clock.now += 1;
  second.client.close();
  await until(
    async () =>
      JSON.parse(
        await readFile(join(dataDir, "servers", "s1", "contact.json"), "utf8"),
      ).at === clock.now,
  );
  clock.now += 23 * 60 * 60 * 1000;
  environment.sweep();
  expect(process.kill(pid, 0)).toBe(true);
  clock.now += 60 * 60 * 1000;
  environment.sweep();
  await until(() => {
    try {
      process.kill(pid, 0);
      return false;
    } catch {
      return true;
    }
  });
});

// Regression: #4157 a long-running command fell out of the command list after 500 newer ones, so its box could be suspended under it
test("a running command stays in the command list however many commands finish after it", async () => {
  const { dataDir, client } = await world();
  const { client: server, states } = client();
  await connected(states);
  const agentDir = join(dataDir, "servers", "s1", "agents", "a1");
  const long = exec(server, "a1", "exec sleep 1000", agentDir);
  void long.done.catch(() => {});
  for (let batch = 0; batch < 11; batch++)
    await Promise.all(
      Array.from(
        { length: 50 },
        () => exec(server, "a1", "true", agentDir).done,
      ),
    );
  const commands = await server.commands();
  expect(commands).toHaveLength(500);
  expect(commands).toContainEqual(
    expect.objectContaining({ command: "exec sleep 1000", endedAt: null }),
  );
  server.connection("a1").stop();
});

test("two servers on one environment see only their own commands and folders", async () => {
  const { dataDir, client } = await world();
  const a = client();
  const b = client({ serverId: "s2", secret: SECRET_B });
  await connected(a.states);
  await connected(b.states);
  const fromA = exec(
    a.client,
    "x",
    "echo from-a $RECURSE_ENVIRONMENT_TOKEN",
    join(dataDir, "servers", "s1", "agents", "x"),
  );
  await fromA.done;
  expect(fromA.output()).toBe("from-a\n");
  await exec(
    b.client,
    "x",
    "echo from-b",
    join(dataDir, "servers", "s2", "agents", "x"),
  ).done;
  expect((await a.client.commands()).map((record) => record.command)).toEqual([
    "echo from-a $RECURSE_ENVIRONMENT_TOKEN",
  ]);
  expect((await b.client.commands()).map((record) => record.command)).toEqual([
    "echo from-b",
  ]);
  const info = await b.client.connection("x").info();
  expect(info.cwd).toBe(join(dataDir, "servers", "s2", "agents", "x"));
});

test("a new server needs the token, a paired one only its secret, and a changed certificate is refused", async () => {
  const { environment, client } = await world();
  const first = client();
  await connected(first.states);
  const refused = async (options: Parameters<typeof client>[0]) => {
    const { states } = client(options);
    const state = await until(() =>
      states.find((entry) => entry.state === "refused"),
    );
    return state.state === "refused" ? state.reason : "";
  };
  expect(await refused({ token: "rmt_wrong", serverId: "s9" })).toBe(
    "environment token refused",
  );
  const paired = client({ token: "rmt_replaced" });
  await connected(paired.states);
  expect(await refused({ secret: "c".repeat(64) })).toBe(
    "server secret refused for s1: run `recurse serve forget s1` on m1, then remove and add it again",
  );
  const address = environment
    .address("127.0.0.1")
    .replace(/sha256=.*/u, `sha256=${"0".repeat(64)}`);
  expect(await refused({ address })).toBe("127.0.0.1's certificate changed");
  const hello = await fetch(
    environment
      .address("127.0.0.1")
      .replace(/#.*/u, "/api/v1/environment/hello"),
    { tls: { rejectUnauthorized: false } } as RequestInit,
  );
  expect(await hello.json()).toEqual({
    api: { major: 1, revision: 10 },
    piEnv: { protocol: 1 },
  });
});

test("wrong credentials are held and limited without delaying a paired server", async () => {
  const { environment, client } = await world();
  const first = client();
  await connected(first.states);
  first.client.close();
  const tunnel = environment
    .address("127.0.0.1")
    .replace(/#.*/u, "/api/v1/environment/tunnel");
  const attempt = (serverId: string, secret: string, token: string) =>
    fetch(tunnel, {
      headers: {
        authorization: `Bearer ${token}`,
        "x-recurse-server-id": serverId,
        "x-recurse-server-secret": secret,
        "x-recurse-session": "probe",
      },
      tls: { rejectUnauthorized: false },
    } as RequestInit).then((response) => response.status);
  const statuses: number[] = [];
  const wrongSecrets = Array.from({ length: 100 }, () =>
    attempt("s1", "c".repeat(64), TOKEN).then((status) =>
      statuses.push(status),
    ),
  );
  await until(() => environment.heldRefusals() === 100);
  const again = client({ token: "rmt_unused-token-0123456789abcdef" });
  await connected(again.states);
  await Promise.all(wrongSecrets);
  expect(statuses.filter((status) => status === 403)).toHaveLength(100);
  const tokens = await Promise.all(
    Array.from({ length: 31 }, () =>
      attempt("s9", SECRET_B, "rmt_wrong-token-0123456789abcdef"),
    ),
  );
  expect(tokens.filter((status) => status === 401)).toHaveLength(30);
  expect(tokens.filter((status) => status === 429)).toHaveLength(1);
  await expect(
    startEnvironment({
      dataDir: await mkdtemp(join(tmpdir(), "environment-serve-")),
      port: 0,
      hostname: "127.0.0.1",
      token: "too-short",
      release: "test",
    }),
  ).rejects.toThrow("RECURSE_ENVIRONMENT_TOKEN must be at least 24 characters");
});

test("agents' calls go up their server's tunnel with their token, and fail fast while it is down", async () => {
  const { dataDir, environment, client, calls } = await world();
  const { client: server, states } = client();
  await connected(states);
  await server.connection("a2").info();
  const agent = server.connection("a2", "rat_agent-token");
  await agent.info();
  const file = join(
    dataDir,
    "servers",
    "s1",
    "agents",
    "a2",
    ".recurse",
    "server.json",
  );
  const published = JSON.parse(await readFile(file, "utf8")) as {
    port: number;
    token: string;
  };
  expect(published.token).toBe("rat_agent-token");
  const call = (token: string) =>
    fetch(`http://127.0.0.1:${published.port}/api/v1/agents?root=a2`, {
      headers: {
        "x-loopback-token": token,
        "x-forwarded-for": "evil",
        "x-recurse-machine-agent": "other",
      },
    });
  const answer = await call("rat_agent-token");
  expect(await answer.json()).toEqual({ path: "/api/v1/agents" });
  expect(calls[0]!.headers.get("x-loopback-token")).toBe("rat_agent-token");
  expect(calls[0]!.headers.get("x-forwarded-for")).toBeNull();
  expect(calls[0]!.headers.get("x-recurse-machine-agent")).toBeNull();
  expect((await call("rat_other")).status).toBe(401);
  environment.unreachable = true;
  environment.dropTunnels();
  await until(() => states.at(-1)?.state === "disconnected");
  const down = await call("rat_agent-token");
  expect(down.status).toBe(503);
  expect(await down.json()).toEqual({ detail: "server not connected" });
});

async function cli(...args: string[]) {
  return await cliWith(process.env, ...args);
}

async function cliWith(
  env: Record<string, string | undefined>,
  ...args: string[]
) {
  const child = Bun.spawn(
    [process.execPath, "src/plugin_command.ts", "serve", ...args],
    {
      stdout: "pipe",
      stderr: "pipe",
      env,
    },
  );
  const [out, code] = await Promise.all([
    new Response(child.stdout).text(),
    child.exited,
  ]);
  return { out, code };
}

test("serve status, forget and new-token manage servers from the command line", async () => {
  const { dataDir, environment, client } = await world();
  const { client: server, states } = client();
  await connected(states);
  const agentDir = join(dataDir, "servers", "s1", "agents", "a1");
  void exec(
    server,
    "a1",
    "echo $$ > pid; exec sleep 1000",
    agentDir,
  ).done.catch(() => {});
  const pid = Number(
    await until(() => readFile(join(agentDir, "pid"), "utf8").catch(() => "")),
  );
  expect((await cli("status", "--data", dataDir)).out).toMatch(
    /^s1 {2}last contact \d+ h ago {2}[\d.]+ MiB\n$/u,
  );
  expect(await cli("forget", "s1", "--data", dataDir)).toEqual({
    out: "Forgot s1; a running serve stops its commands within a minute.\n",
    code: 0,
  });
  environment.sweep();
  await until(() => {
    try {
      process.kill(pid, 0);
      return false;
    } catch {
      return true;
    }
  });
  await until(() => states.at(-1)?.state === "disconnected");
  expect((await cli("status", "--data", dataDir)).out).toBe(
    "No servers have connected.\n",
  );
  server.close();
  const again = client();
  await connected(again.states);
  const rerun = exec(again.client, "a1", "echo back", dataDir);
  expect((await rerun.done).json.exitCode).toBe(0);
  expect(rerun.output()).toBe("back\n");
  const fresh = await cli("new-token", "--data", dataDir);
  expect(fresh.out).toMatch(/^Token: rmt_[\w-]{43} {3}\(shown once/u);
  const token = fresh.out.slice(7, 7 + 47);
  const files = await readdir(dataDir, {
    recursive: true,
    withFileTypes: true,
  });
  for (const entry of files.filter((file) => file.isFile()))
    expect(
      await readFile(join(entry.parentPath, entry.name), "utf8"),
    ).not.toContain(token);
  expect(await readFile(join(dataDir, "token.scrypt"), "utf8")).toMatch(
    /^[0-9a-f]{32}:[0-9a-f]{64}\n$/u,
  );
});

test("a welcome naming a relative, over-long or control-character folder is refused", async () => {
  const good = { data: "/m/data", agents: "/m/agents", root: "/m/install" };
  const reasons: string[] = [];
  for (const [field, path] of [
    ["data", "relative/data"],
    ["agents", `/${"a".repeat(4096)}`],
    ["root", "/m/in\u0007stall"],
  ] as const) {
    const paths = { ...good, [field]: path };
    const fake = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request, server) =>
        server.upgrade(request)
          ? undefined
          : new Response(null, { status: 400 }),
      websocket: {
        open: (socket) => {
          socket.send(
            encodeFrame({
              kind: Kind.welcome,
              seq: 0,
              ack: 0,
              channel: 0,
              body: packJson({
                ...environmentVersion("test"),
                install: { bun: process.execPath, root: paths.root },
                agents: paths.agents,
                data: paths.data,
                resumed: false,
                received: 0,
              }),
            }),
          );
        },
        message: () => {},
      },
    });
    cleanup.push(() => fake.stop(true));
    const states: EnvironmentClient["state"][] = [];
    const client = new EnvironmentClient({
      label: "m1",
      address: `http://127.0.0.1:${fake.port}`,
      token: TOKEN,
      serverId: "s1",
      serverSecret: SECRET_A,
      onRequest: async () => new Response(null),
      onState: (state) => states.push(state),
    });
    client.start();
    cleanup.push(() => client.close());
    const state = await until(() =>
      states.find((entry) => entry.state === "refused"),
    );
    reasons.push(state.state === "refused" ? state.reason : "");
    expect(states.some((entry) => entry.state === "connected")).toBe(false);
  }
  expect(reasons).toEqual([
    "m1 reported an unusable data folder: it must be an absolute path of at most 4096 characters without control characters",
    "m1 reported an unusable agents folder: it must be an absolute path of at most 4096 characters without control characters",
    "m1 reported an unusable install folder: it must be an absolute path of at most 4096 characters without control characters",
  ]);
});

test("the server's tunnel client delivers a fragmented message but drops the connection once fragments pass the message limit", async () => {
  const { createHash } = await import("node:crypto");
  const { dialWebSocket, parseAddress } =
    await import("../../src/extensions/plugins/environments/ws_client");
  const { MAX_MESSAGE } =
    await import("../../src/extensions/plugins/environments");
  const fragment = (opcode: number, fin: boolean, size: number) => {
    const head = new Uint8Array(10);
    head[0] = (fin ? 0x80 : 0) | opcode;
    head[1] = 127;
    new DataView(head.buffer).setBigUint64(2, BigInt(size));
    const out = new Uint8Array(10 + size).fill(7);
    out.set(head);
    return out;
  };
  let frames: Uint8Array[] = [];
  const { createServer } = await import("node:net");
  const server = createServer((socket) => {
    socket.on("data", (chunk) => {
      const key = /Sec-WebSocket-Key: (\S+)/u.exec(chunk.toString())?.[1];
      if (!key) return;
      const accept = createHash("sha1")
        .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest("base64");
      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      setTimeout(() => {
        for (const frame of frames) socket.write(frame);
      }, 50);
    });
  });
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  const port = (server.address() as { port: number }).port;
  cleanup.push(() => server.close());
  const dial = async (sent: Uint8Array[]) => {
    frames = sent;
    const got: number[] = [];
    let closed = false;
    const link = await dialWebSocket(
      parseAddress(`http://127.0.0.1:${port}`),
      "/",
      {},
      {
        onMessage: (data) => got.push(data.length),
        onClose: () => {
          closed = true;
        },
      },
    );
    return { got, closed: () => closed, link };
  };
  const small = await dial([fragment(2, false, 100), fragment(0, true, 50)]);
  await until(() => small.got.length);
  expect(small.got).toEqual([150]);
  small.link.close();
  const half = Math.ceil(MAX_MESSAGE / 2) + 1;
  const big = await dial([fragment(2, false, half), fragment(0, true, half)]);
  await until(big.closed);
  expect(big.got).toEqual([]);
});

test("a worktree sweep request uses the environment's clock, keeps a worktree claimed just now, retires an old unheld one, and is refused when it names an earlier tunnel", async () => {
  const { dataDir, client } = await world();
  const { client: server, states } = client();
  await connected(states);
  const worktrees = join(dataDir, "servers", "s1", "data", "worktrees");
  const hold = async (name: string, stamp: number) => {
    await mkdir(join(worktrees, name), { recursive: true });
    await mkdir(join(worktrees, ".markers"), { recursive: true });
    await writeFile(
      join(worktrees, ".markers", `${name}.json`),
      JSON.stringify({
        version: 1,
        name,
        path: join(worktrees, name),
        holders: { gone: stamp },
      }),
    );
  };
  await hold("old", 1);
  expect(await server.sweepWorktrees([{ id: "live" }])).toBe(true);
  await until(async () => !(await readdir(worktrees)).includes("old"));
  const finished = async () =>
    (
      (await readFile(join(worktrees, ".markers", ".sweep.log"), "utf8")).match(
        /finished/gu,
      ) ?? []
    ).length;
  await until(async () => (await finished()) === 1);
  await hold("fresh", Date.now() / 1000);
  expect(await server.sweepWorktrees([{ id: "live" }])).toBe(true);
  await until(async () => (await finished()) === 2);
  await hold("old", 1);
  const state = server.state;
  if (state.state !== "connected") throw new Error("not connected");
  state.welcome.link = "earlier";
  expect(await server.sweepWorktrees([{ id: "live" }])).toBe(false);
  expect((await readdir(worktrees)).sort()).toEqual([
    ".markers",
    ".trash",
    "fresh",
    "old",
  ]);
});

test("a live-agents list reaps an old unlisted agent's folders, keeps ones changed since shortly before it arrived, and is refused when it names an earlier tunnel", async () => {
  const { dataDir, clock, client } = await world();
  const { client: server, states } = client();
  await connected(states);
  const serverDir = join(dataDir, "servers", "s1");
  const folders = (agent: string) => [
    join(serverDir, "agents", agent),
    join(serverDir, "data", "conversations", agent),
    join(serverDir, "data", "agent-archive", `${agent}.clear-ab12cd34`),
  ];
  for (const path of [...folders("old"), ...folders("new")])
    await mkdir(path, { recursive: true });
  clock.now = Date.now() + 60_000;
  const state = server.state;
  if (state.state !== "connected") throw new Error("not connected");
  const link = state.welcome.link;
  state.welcome.link = "earlier";
  expect(await server.keepOnly(["live"])).toBe(false);
  for (const path of folders("old")) expect(existsSync(path)).toBe(true);
  state.welcome.link = link;
  clock.now = Date.now();
  expect(await server.keepOnly(["live"])).toBe(true);
  for (const path of [...folders("old"), ...folders("new")])
    expect(existsSync(path)).toBe(true);
  clock.now = Date.now() + 60_000;
  expect(await server.keepOnly(["live", "new"])).toBe(true);
  for (const path of folders("old")) expect(existsSync(path)).toBe(false);
  for (const path of folders("new")) expect(existsSync(path)).toBe(true);
});

test("malformed welcome, request and data frames from an environment drop the tunnel or answer 502 without ending the server", async () => {
  const welcome = (body: Uint8Array) =>
    encodeFrame({ kind: Kind.welcome, seq: 0, ack: 0, channel: 0, body });
  const goodWelcome = welcome(
    packJson({
      ...environmentVersion("test"),
      install: { bun: process.execPath, root: "/m/install" },
      agents: "/m/agents",
      data: "/m/data",
      resumed: false,
      received: 0,
    }),
  );
  const garbage = new Uint8Array([0, 0, 0, 9, 123, 34]);
  const replies: Uint8Array[] = [];
  let opens = 0;
  const fake = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request, server) =>
      server.upgrade(request) ? undefined : new Response(null, { status: 400 }),
    websocket: {
      open: (socket) => {
        opens += 1;
        if (opens === 1) {
          socket.send(welcome(garbage));
          return;
        }
        socket.send(goodWelcome);
        socket.send(
          encodeFrame({
            kind: Kind.httpRequest,
            seq: 1,
            ack: 0,
            channel: 7,
            body: garbage,
          }),
        );
      },
      message: (socket, message) => {
        const reply = new Uint8Array(message as Buffer);
        replies.push(reply);
        if (reply[0] === Kind.open && opens === 2)
          socket.send(
            encodeFrame({
              kind: Kind.data,
              seq: 2,
              ack: 0,
              channel: new DataView(reply.buffer).getUint32(9),
              body: garbage,
            }),
          );
      },
    },
  });
  cleanup.push(() => fake.stop(true));
  const states: EnvironmentClient["state"][] = [];
  const client = new EnvironmentClient({
    label: "m1",
    address: `http://127.0.0.1:${fake.port}`,
    token: TOKEN,
    serverId: "s1",
    serverSecret: SECRET_A,
    onRequest: async () => new Response(null),
    onState: (state) => states.push(state),
  });
  client.start();
  cleanup.push(() => client.close());
  await connected(states);
  expect(states.some((state) => state.state === "disconnected")).toBe(true);
  const answer = await until(() =>
    replies.find((reply) => reply[0] === Kind.httpResponse),
  );
  expect(answer[0]).toBe(Kind.httpResponse);
  expect(
    new TextDecoder().decode(answer.subarray(13)).includes('"status":502'),
  ).toBe(true);
  const lost = await client
    .connection("a1")
    .info()
    .catch((error: Error) => error);
  expect(lost).toBeInstanceOf(Error);
  await until(() => opens === 3);
});

test("a dial or probe of an environment that accepts and never answers fails at its deadline and may be retried", async () => {
  const { createServer } = await import("node:net");
  const { DialError, dialWebSocket, parseAddress, probeEnvironment } =
    await import("../../src/extensions/plugins/environments/ws_client");
  const silent = createServer(() => {});
  await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => silent.close());
  const port = (silent.address() as { port: number }).port;
  const address = parseAddress(`http://127.0.0.1:${port}`);
  const failures = await Promise.all([
    probeEnvironment(address, "/hello", 200).catch((error: Error) => error),
    dialWebSocket(
      address,
      "/tunnel",
      {},
      { onMessage: () => {}, onClose: () => {} },
      200,
    ).catch((error: Error) => error),
  ]);
  for (const failure of failures) {
    expect(failure).toBeInstanceOf(DialError);
    expect((failure as InstanceType<typeof DialError>).permanent).toBe(false);
    expect((failure as Error).message).toBe(
      "127.0.0.1 did not answer within 0.2 s",
    );
  }
});

test("a paired server whose secret the environment refuses shows how to fix it and keeps redialing", async () => {
  const { environment, client } = await world();
  const { client: first, states: firstStates } = client();
  await connected(firstStates);
  first.close();
  const states: EnvironmentClient["state"][] = [];
  const paired = new EnvironmentClient({
    label: "m1",
    address: environment.address("127.0.0.1"),
    serverId: "s1",
    serverSecret: SECRET_B,
    onState: (state) => states.push(state),
  });
  paired.start();
  cleanup.push(() => paired.close());
  const refused = await until(() =>
    states.find((state) => state.state === "refused"),
  );
  expect(refused.state === "refused" && refused.reason).toBe(
    "server secret refused for s1: run `recurse serve forget s1` on m1, then remove and add it again",
  );
  await until(() => states.at(-1)?.state === "connecting");
});

test("a control the environment never answers fails at its deadline and is forgotten", async () => {
  const fake = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request, server) =>
      server.upgrade(request) ? undefined : new Response(null, { status: 400 }),
    websocket: {
      open: (socket) => {
        socket.send(
          encodeFrame({
            kind: Kind.welcome,
            seq: 0,
            ack: 0,
            channel: 0,
            body: packJson({
              ...environmentVersion("test"),
              install: { bun: process.execPath, root: "/m/install" },
              agents: "/m/agents",
              data: "/m/data",
              resumed: false,
              received: 0,
            }),
          }),
        );
      },
      message: () => {},
    },
  });
  cleanup.push(() => fake.stop(true));
  const states: EnvironmentClient["state"][] = [];
  const client = new EnvironmentClient({
    label: "m1",
    address: `http://127.0.0.1:${fake.port}`,
    token: TOKEN,
    serverId: "s1",
    serverSecret: SECRET_A,
    controlTimeoutMs: 200,
    onState: (state) => states.push(state),
  });
  client.start();
  cleanup.push(() => client.close());
  await connected(states);
  const failure = await client.reap("a1").catch((error: Error) => error);
  expect((failure as Error).message).toBe(
    "m1 did not answer reap within 0.2 s",
  );
});

test("names from before the rename keep working: serve answers the old routes, the client falls back to them on 404, and serve keeps an old data folder", async () => {
  const { dialWebSocket, parseAddress, probeEnvironment } =
    await import("../../src/extensions/plugins/environments/ws_client");
  const { environment } = await world();
  const address = parseAddress(environment.address("127.0.0.1"));
  const hello = await probeEnvironment(address, "/api/v1/machine/hello");
  const { api, piEnv } = environmentVersion("test");
  expect(hello.hello).toEqual({ api, piEnv });
  let welcome = false;
  const link = await dialWebSocket(
    address,
    "/api/v1/machine/tunnel",
    {
      authorization: `Bearer ${TOKEN}`,
      "x-recurse-server-id": "s1",
      "x-recurse-server-secret": SECRET_A,
      "x-recurse-session": "legacy",
      "x-recurse-received": "0",
    },
    { onMessage: () => (welcome = true), onClose: () => {} },
  );
  cleanup.push(() => link.close());
  await until(() => welcome);

  const asked: string[] = [];
  const old = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      asked.push(new URL(request.url).pathname);
      return new Response("not found", { status: 404 });
    },
  });
  cleanup.push(() => old.stop(true));
  const states: EnvironmentClient["state"][] = [];
  const client = new EnvironmentClient({
    label: "m2",
    address: `http://127.0.0.1:${old.port}`,
    token: TOKEN,
    serverId: "s1",
    serverSecret: SECRET_A,
    onRequest: async () => new Response(null, { status: 404 }),
    onState: (state) => states.push(state),
  });
  client.start();
  cleanup.push(() => client.close());
  await until(() => asked.length >= 2);
  expect(asked.slice(0, 2)).toEqual([
    "/api/v1/environment/tunnel",
    "/api/v1/machine/tunnel",
  ]);

  const home = await mkdtemp(join(tmpdir(), "serve-home-"));
  await mkdir(join(home, ".recurse-machine"));
  const env = { ...process.env, HOME: home };
  expect((await cliWith(env, "new-token")).code).toBe(0);
  expect(existsSync(join(home, ".recurse-machine", "token.scrypt"))).toBe(true);
  expect(existsSync(join(home, ".recurse-environment"))).toBe(false);
  const fresh = await mkdtemp(join(tmpdir(), "serve-home-"));
  expect((await cliWith({ ...env, HOME: fresh }, "new-token")).code).toBe(0);
  expect(existsSync(join(fresh, ".recurse-environment", "token.scrypt"))).toBe(
    true,
  );
});
