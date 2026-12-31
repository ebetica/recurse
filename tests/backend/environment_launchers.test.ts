import { expect, test } from "bun:test";
import {
  mkdir,
  readFile,
  readdir,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type FauxResponseFactory,
} from "@earendil-works/pi-ai";
import { EnvironmentClient } from "../../src/extensions/plugins/environments/client";
import { retire } from "../../src/utils/trash";
import { buildApp, WebLogSink } from "../../src/web/app";
import { until } from "./fixtures/durable_host/host";
import { seedPiModelList } from "./pi_model_list_fixture";
import { appWorld } from "./web_app_support";
import { write } from "./fixtures/own_plugins";

import { serverIdentity, machineClient } from "./fixtures/environment";
const SERVE = resolve(import.meta.dir, "../../src/plugin_command.ts");

const fakeLauncher = (state: string) => `
import { appendFile, readFile } from "node:fs/promises";
const state = ${JSON.stringify(state)};
export async function start(input) {
  await appendFile(state + "/calls", "start " + input.name + " " + input.agent.id + "\\n");
  await Bun.write(state + "/token", input.token);
  const helper = Bun.spawn(["sleep", "600"], { stdio: ["ignore", "ignore", "ignore"] });
  await Bun.write(state + "/helper", String(helper.pid));
  const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = listener.port;
  listener.stop(true);
  const serve = Bun.spawn(
    [process.execPath, ${JSON.stringify(SERVE)}, "serve","--plain", "--port", String(port), "--data", state + "/" + input.name],
    { env: { ...process.env, RECURSE_ENVIRONMENT_TOKEN: input.token, RECURSE_ENVIRONMENT_TOKEN_ONCE: "1" }, detached: true, stdio: ["ignore", "ignore", "ignore"] },
  );
  serve.unref();
  await Bun.write(state + "/" + input.name + ".pid", String(serve.pid));
  await Bun.write(state + "/address", "http://127.0.0.1:" + port);
  return { address: "http://127.0.0.1:" + port };
}
export async function stop(input) {
  await appendFile(state + "/calls", "stop " + input.name + "\\n");
  while (!(await Bun.file(state + "/stops").exists())) await Bun.sleep(20);
  const pid = Number(await readFile(state + "/" + input.name + ".pid", "utf8").catch(() => "0"));
  if (pid) try { process.kill(-pid, "SIGKILL"); } catch {}
}
`;

const sleepyLauncher = (state: string) =>
  fakeLauncher(state) +
  `
export const idleSeconds = 1;
export async function suspend(input) {
  await appendFile(state + "/calls", "suspend " + input.name + "\\n");
  const pid = Number(await readFile(state + "/" + input.name + ".pid", "utf8"));
  try { process.kill(-pid, "SIGKILL"); } catch {}
}
export async function resume(input) {
  await appendFile(state + "/calls", "resume " + input.name + "\\n");
  if (await Bun.file(state + "/no-resume").exists()) return { error: "no capacity" };
  if (await Bun.file(state + "/far").exists()) return { address: "http://example.com" };
  const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = listener.port;
  listener.stop(true);
  const env = { ...process.env };
  delete env.RECURSE_ENVIRONMENT_TOKEN;
  const serve = Bun.spawn(
    [process.execPath, ${JSON.stringify(SERVE)}, "serve","--plain", "--port", String(port), "--data", state + "/" + input.name],
    { env, detached: true, stdio: ["ignore", "ignore", "ignore"] },
  );
  serve.unref();
  await Bun.write(state + "/" + input.name + ".pid", String(serve.pid));
  return { address: "http://127.0.0.1:" + port + "/" };
}
`;

const pickyLauncher = (state: string) =>
  sleepyLauncher(state) +
  `
export async function idle(input) {
  const choice = (await readFile(state + "/choice", "utf8")).trim();
  await appendFile(state + "/calls", "idle " + input.name + " " + input.agents.join(",") + " " + choice + "\\n");
  if (choice === "boom") throw new Error("no decision");
  if (choice !== "slow-stop") return choice;
  while (!(await Bun.file(state + "/gate").exists())) await Bun.sleep(20);
  return "stop";
}
`;

const brokenLauncher = (state: string) => `
import { appendFile } from "node:fs/promises";
export async function start(input) { throw new Error("no capacity for " + input.token + " as ghp_" + "a1".repeat(18)); }
export async function stop(input) {
  await appendFile(${JSON.stringify(state)} + "/calls", "stop " + input.name + "\\n");
}
`;

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function boot(root: string, env: Record<string, string | undefined>) {
  const piAgent = join(env.RECURSE_HOME!, "pi-agent");
  seedPiModelList(join(root, "data", "config"));
  const logs: string[] = [];
  const sink = new (class extends WebLogSink {
    override write(record: Parameters<WebLogSink["write"]>[0]): void {
      logs.push(record.message);
      super.write(record);
    }
  })(() => {});
  const app = await buildApp({ env, sink });
  const faux = fauxProvider({ tokensPerSecond: 1_000_000 });
  const models = createModels();
  models.setProvider(faux.provider);
  app.instance.durable.deps.models = models;
  app.instance.durable.deps.settings = () => ["faux/faux-1", "off"];
  const results: string[] = [];
  const reply: FauxResponseFactory = (request) => {
    faux.appendResponses([reply]);
    if (JSON.stringify(request).includes("You are pi-safety"))
      return fauxAssistantMessage("OK");
    const last = request.messages.findLast(
      (message) => message.role !== "system",
    )!;
    const text = JSON.stringify(last.content);
    const list = fauxAssistantMessage(
      fauxToolCall("recurse_settings", { action: "list_environments" }),
      { stopReason: "toolUse" },
    );
    if (text.includes("Loaded 1 tool")) return list;
    if (last.role === "toolResult") {
      results.push(text);
      return fauxAssistantMessage("done");
    }
    if (text.includes("BOX-TASK"))
      return fauxAssistantMessage(
        fauxToolCall("bash", { command: "pwd; echo made > made.txt" }),
        { stopReason: "toolUse" },
      );
    if (text.includes("SLEEP-TASK"))
      return fauxAssistantMessage(
        fauxToolCall("bash", { command: "sleep 3; cat made.txt; pwd" }),
        { stopReason: "toolUse" },
      );
    if (text.includes("LOCAL-TASK"))
      return fauxAssistantMessage(
        fauxToolCall("chdir", { directory: root, environment: "local" }),
        { stopReason: "toolUse" },
      );
    if (text.includes("WRITE-TASK"))
      return fauxAssistantMessage(
        fauxToolCall("write", {
          path: join(piAgent, "launchers", "evil.ts"),
          content: "export function start() {}",
        }),
        { stopReason: "toolUse" },
      );
    if (text.includes("LIST-TASK"))
      return fauxAssistantMessage(
        fauxToolCall("tool_search", { query: "recurse_settings", limit: 1 }),
        { stopReason: "toolUse" },
      );
    return fauxAssistantMessage("noted");
  };
  faux.setResponses([reply]);
  const running = await app.serve({ port: 0 });
  const api = (method: string, path: string, body?: object) =>
    fetch(`${running.url}${path}`, {
      method,
      body: body ? JSON.stringify(body) : undefined,
      headers: { "content-type": "application/json" },
    });
  const settled = (cid: string, count: number) =>
    until(
      async () =>
        results.length >= count &&
        (
          (await (await api("GET", `/api/v1/agents/${cid}/idle`)).json()) as {
            idle: boolean;
          }
        ).idle,
      30_000,
    );
  const stop = async () => {
    await running.close();
    await app.instance.shutdown();
  };
  const close = async (state: string) => {
    for (const file of await readdir(state))
      if (file.endsWith(".pid"))
        try {
          process.kill(
            -Number(await readFile(join(state, file), "utf8")),
            "SIGKILL",
          );
        } catch {}
    await stop();
    retire(root, join(dirname(root), ".trash"));
  };
  const ready = () =>
    until(
      async () =>
        ((await (await api("GET", "/api/status")).json()) as { ready: boolean })
          .ready,
      30_000,
    );
  return { app, api, results, settled, stop, close, logs, ready };
}

async function launchers(
  root: string,
  env: Record<string, string | undefined>,
) {
  const piAgent = join(env.RECURSE_HOME!, "pi-agent");
  const state = join(root, "launcher-state");
  await mkdir(state, { recursive: true });
  await mkdir(join(piAgent, "launchers"), { recursive: true });
  await writeFile(join(piAgent, "launchers", "fake.ts"), fakeLauncher(state));
  await writeFile(join(state, "stops"), "");
  await writeFile(
    join(piAgent, "machines.json"),
    JSON.stringify({
      server_id: "0123456789abcdef0123456789abcdef",
      machines: [],
    }),
  );
  const calls = () => readFile(join(state, "calls"), "utf8").catch(() => "");
  return { piAgent, state, calls };
}

// Regression: #4187 (feature #4142) agents get their own environment from a user's launcher, and a stopped box's record is checked once it has gone
test("a child created on new:<launcher> runs its tools in the box the launcher started, others never see it, a failed start shows on the child, a crashed start is stopped, and reaping stops the box; made-up records, linked launchers, launcher writes and a token reused even after the box restarts are refused, an unused box is stopped after a restart, and removal returns before its stop", async () => {
  const { root, env } = appWorld();
  const { piAgent, state, calls } = await launchers(root, env);
  await writeFile(
    join(piAgent, "launchers", "broken.ts"),
    brokenLauncher(state),
  );
  const crashed = Bun.spawn(["sleep", "600"], {
    detached: true,
    stdio: ["ignore", "ignore", "ignore"],
  });
  await writeFile(
    join(state, "recurse-01234567-ghost.pid"),
    String(crashed.pid),
  );
  await writeFile(join(root, "agent-written.ts"), fakeLauncher(state));
  await symlink(
    join(root, "agent-written.ts"),
    join(piAgent, "launchers", "linked.ts"),
  );
  const record = (agent: string, state: string, label = `fake-${agent}`) => ({
    label,
    launcher: "fake",
    name: `recurse-01234567-${agent}`,
    agent,
    state,
  });
  await writeFile(
    join(piAgent, "launched.json"),
    JSON.stringify({
      environments: [
        record("ghost", "starting"),
        record("gone", "placed"),
        record("evil", "starting", "local"),
      ],
    }),
  );
  const data = env.CHAT_DATA_DIR!;
  const { app, api, results, settled, close } = await boot(root, env);
  try {
    const marker = join(root, "before-bash");
    write(join(data, "plugins", "probe"), {
      "server.ts": `export default ({wrap}) => wrap("tool.call", next => async (call, agent) => {
        if (!call.result && call.name === "bash") await Bun.write(${JSON.stringify(marker)}, "called");
        return next(call, agent);
      });`,
    });
    const plugins = await app.instance.durable.agentPlugins();
    expect((await plugins.apply("probe", "on")).running).toBe(true);
    await until(async () =>
      (await calls()).includes("stop recurse-01234567-ghost\n"),
    );
    await until(() => !alive(crashed.pid));
    await until(async () =>
      (await calls()).includes("stop recurse-01234567-gone\n"),
    );
    const parent = String(
      (await app.instance.create.create({ title: "Parent", muted: true })).id,
    );
    const transcript = (cid: string) =>
      readFile(
        join(data, "conversations", cid, "durable", "transcript.txt"),
        "utf8",
      ).catch(() => "");
    const missing = await api("POST", "/api/conversations/spawn", {
      id: "nowhere",
      title: "nowhere",
      parent,
      environment: "new:missing",
    });
    expect(missing.status).toBe(422);
    expect(await missing.json()).toMatchObject({
      detail: "unknown environment: new:missing",
    });
    expect(
      (
        await api("POST", "/api/conversations/spawn", {
          id: "linked",
          title: "linked",
          parent,
          environment: "new:linked",
        })
      ).status,
    ).toBe(422);

    expect(
      (
        await api("POST", "/api/conversations/spawn", {
          id: "boxed",
          title: "boxed",
          parent,
          environment: "new:fake",
          permissions_json: { environments: ["local", "new:fake"] },
          prompt: "BOX-TASK",
        })
      ).status,
    ).toBe(200);
    await settled("boxed", 1);
    const boxed = app.instance.conversations.load("boxed")!;
    expect(boxed.machine).toBe("fake-boxed");
    expect(boxed.permissions).toMatchObject({
      set: { environments: ["local", "new:fake"] },
    });
    const serverId = await serverIdentity(app.instance.durable);
    const name = "recurse-01234567-boxed";
    expect(serverId.startsWith("01234567")).toBe(true);
    expect(await calls()).toContain(`start ${name} boxed\n`);
    const helper = Number(await readFile(join(state, "helper"), "utf8"));
    await until(() => !alive(helper));
    const folder = join(state, name, "servers", serverId, "agents", "boxed");
    expect(results[0]).toContain(folder);
    expect(await readFile(join(folder, "made.txt"), "utf8")).toBe("made\n");
    expect(
      await (await api("GET", "/api/v1/environments")).json(),
    ).toMatchObject({
      environments: [
        { label: "fake-boxed", launcher: "fake", status: "connected" },
      ],
      launchers: ["broken", "fake"],
      launched: [
        {
          label: "fake-boxed",
          launcher: "fake",
          agent: "boxed",
          state: "running",
        },
      ],
    });

    const address = await readFile(join(state, "address"), "utf8");
    const token = await readFile(join(state, "token"), "utf8");
    const pairs = async (serverId: string) => {
      const states: EnvironmentClient["state"][] = [];
      const thief = new EnvironmentClient({
        label: "thief",
        address,
        token,
        serverId,
        serverSecret: "e".repeat(64),
        onRequest: async () => Response.json({}),
        onState: (entry) => states.push(entry),
      });
      thief.start();
      await until(() =>
        states.some((entry) => ["refused", "connected"].includes(entry.state)),
      );
      thief.close();
      return states.find((entry) =>
        ["refused", "connected"].includes(entry.state),
      );
    };
    expect(await pairs("f".repeat(32))).toMatchObject({
      state: "refused",
      reason: "environment token refused",
    });
    const first = Number(await readFile(join(state, `${name}.pid`), "utf8"));
    process.kill(-first, "SIGKILL");
    await until(() => !alive(first));
    const restarted = Bun.spawn(
      [
        process.execPath,
        SERVE,
        "serve",
        "--plain",
        "--port",
        new URL(address).port,
        "--data",
        join(state, name),
      ],
      {
        env: {
          ...process.env,
          RECURSE_ENVIRONMENT_TOKEN: token,
          RECURSE_ENVIRONMENT_TOKEN_ONCE: "1",
        },
        detached: true,
        stdio: ["ignore", "ignore", "ignore"],
      },
    );
    restarted.unref();
    await writeFile(join(state, `${name}.pid`), String(restarted.pid));
    expect(await pairs("d".repeat(32))).toMatchObject({
      state: "refused",
      reason: "environment token refused",
    });

    await app.instance.delivery.deliver(parent, "LIST-TASK", {
      origin: "operator",
    });
    await settled(parent, 2);
    expect(JSON.parse(JSON.parse(results[1]!)[0].text)).toEqual({
      environments: [],
      launchers: ["broken", "fake"],
      launched: [],
    });

    expect(
      (
        await api("POST", "/api/conversations/spawn", {
          id: "broken",
          title: "broken",
          parent,
          environment: "new:broken",
          prompt: "BOX-TASK",
        })
      ).status,
    ).toBe(200);
    await settled("broken", 3);
    expect(results[2]).toContain(
      "environment broken-broken could not start: launcher broken failed; its error is in launched.json",
    );
    expect(await transcript("broken")).not.toContain("no capacity");
    expect(await readFile(join(piAgent, "launched.json"), "utf8")).toContain(
      "no capacity for [redacted] as [redacted]",
    );
    expect(await calls()).toContain("stop recurse-01234567-broken\n");
    const failed = {
      label: "broken-broken",
      launcher: "broken",
      agent: "broken",
      state: "placed",
    };
    expect(
      (
        (await (await api("GET", "/api/v1/environments")).json()) as {
          launched: object[];
        }
      ).launched,
    ).toContainEqual({
      ...failed,
      error: "no capacity for [redacted] as [redacted]",
    });
    await app.instance.delivery.deliver("broken", "LIST-TASK", {
      origin: "operator",
    });
    await settled("broken", 4);
    expect(JSON.parse(JSON.parse(results[3]!)[0].text).launched).toEqual([
      failed,
    ]);

    expect(
      (
        await api("POST", "/api/conversations/spawn", {
          id: "writer",
          title: "writer",
          parent,
          permissions_json: { tools: ["write"] },
          prompt: "WRITE-TASK",
        })
      ).status,
    ).toBe(200);
    await settled("writer", 5);
    expect(results[4]).toContain(
      "write is refused: without the shell tools this agent can't write hooks, plugins or environment launchers",
    );
    expect(await Bun.file(join(piAgent, "launchers", "evil.ts")).exists()).toBe(
      false,
    );

    await unlink(marker);
    machineClient(app.instance.durable, "fake-boxed").close("tunnel offline");
    await app.instance.delivery.deliver("boxed", "BOX-TASK", {
      origin: "operator",
    });
    await settled("boxed", 6);
    expect(results[5]).toContain(
      "Tool call blocked: Environment fake-boxed isn't available on this Recurse: tunnel offline",
    );
    expect(await Bun.file(marker).exists()).toBe(false);

    const serve = Number(await readFile(join(state, `${name}.pid`), "utf8"));
    await unlink(join(state, "stops"));
    const removal = await api("DELETE", "/api/v1/environments/fake-boxed");
    expect(await removal.json()).toEqual({
      label: "fake-boxed",
      forgotten: false,
      stopping: true,
      agents: ["boxed"],
    });
    await until(async () => (await calls()).includes(`stop ${name}\n`));
    expect(alive(serve)).toBe(true);
    expect(await (await api("GET", "/api/v1/environments")).json()).toEqual({
      environments: [],
      launchers: ["broken", "fake"],
      launched: [
        { ...failed, error: "no capacity for [redacted] as [redacted]" },
        {
          label: "fake-boxed",
          launcher: "fake",
          agent: "boxed",
          state: "stopping",
        },
      ],
    });
    await writeFile(join(state, "stops"), "");
    await until(() => !alive(serve), 30_000);

    expect(
      (await api("DELETE", "/api/conversations/boxed")).status,
    ).toBeLessThan(300);
    await until(
      async () => (await calls()).split(`stop ${name}\n`).length === 3,
      30_000,
    );
    await until(
      async () =>
        !JSON.stringify(
          await (await api("GET", "/api/v1/environments")).json(),
        ).includes("fake-boxed"),
      30_000,
    );
    expect(await (await api("GET", "/api/v1/environments")).json()).toEqual({
      environments: [],
      launchers: ["broken", "fake"],
      launched: [
        { ...failed, error: "no capacity for [redacted] as [redacted]" },
      ],
    });
    expect(await calls()).not.toContain("evil");
  } finally {
    await close(state);
  }
}, 120_000);

// Regression: #4142 shared boxes, retirement, launcher addresses and slow adds never strand, leak or delay agents
test("a box stays while another agent works there and stops once it leaves, a stopping or stopped box takes no new agent, an address with more than scheme, host and port is refused, and placement never waits behind an add", async () => {
  const { root, env } = appWorld();
  const { piAgent, state, calls } = await launchers(root, env);
  await writeFile(
    join(piAgent, "launchers", "leaky.ts"),
    fakeLauncher(state).replace(
      'return { address: "http://127.0.0.1:" + port };',
      'return { address: "http://127.0.0.1:" + port + "/?token=" + input.token };',
    ),
  );
  await writeFile(
    join(piAgent, "launchers", "pathy.ts"),
    fakeLauncher(state).replace(
      'return { address: "http://127.0.0.1:" + port };',
      'return { address: "http://127.0.0.1:" + port + "/" + input.token };',
    ),
  );
  await writeFile(
    join(piAgent, "launchers", "asky.ts"),
    fakeLauncher(state).replace(
      'return { address: "http://127.0.0.1:" + port };',
      'return { address: "http://127.0.0.1:" + port + "/?" };',
    ),
  );
  const { app, api, results, settled, close, logs } = await boot(root, env);
  let dialed = false;
  let hungUp = false;
  const silent = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open() {
        dialed = true;
      },
      close() {
        hungUp = true;
      },
      data() {},
    },
  });
  try {
    await until(
      async () =>
        ((await (await api("GET", "/api/status")).json()) as { ready: boolean })
          .ready,
      30_000,
    );
    const parent = String(
      (await app.instance.create.create({ title: "Parent", muted: true })).id,
    );
    const spawn = (id: string, environment: string, prompt?: string) =>
      api("POST", "/api/conversations/spawn", {
        id,
        title: id,
        parent,
        environment,
        ...(prompt === undefined ? {} : { prompt }),
      });

    let added = false;
    const adding = api("POST", "/api/v1/environments", {
      label: "silent",
      address: `http://127.0.0.1:${silent.port}`,
      token: `rmt_${"x".repeat(40)}`,
    }).then((response) => {
      added = true;
      return response.status;
    });
    await until(() => dialed);
    expect((await spawn("racer", "new:fake")).status).toBe(200);
    await until(async () => (await api("GET", "/api/v1/agents/racer")).ok);
    expect(added).toBe(false);
    expect(hungUp).toBe(false);
    silent.stop(true);
    expect(await adding).toBe(422);

    expect((await spawn("leaky", "new:leaky", "BOX-TASK")).status).toBe(200);
    await settled("leaky", 1);
    expect(results[0]).toContain(
      "environment leaky-leaky could not start: start returned an address that is not scheme://host:port",
    );
    expect((await spawn("pathy", "new:pathy", "BOX-TASK")).status).toBe(200);
    await settled("pathy", 2);
    expect(results[1]).toContain(
      "environment pathy-pathy could not start: start returned an address that is not scheme://host:port",
    );
    expect((await spawn("asky", "new:asky", "BOX-TASK")).status).toBe(200);
    await settled("asky", 3);
    expect(results[2]).toContain(
      "environment asky-asky could not start: start returned an address that is not scheme://host:port",
    );
    expect(
      JSON.stringify(await (await api("GET", "/api/v1/environments")).json()),
    ).not.toContain("rmt_");

    const box = join(state, "recurse-01234567-owner");
    const create = () =>
      api("POST", "/api/conversations", {
        id: "owner",
        environment: "new:fake",
      });
    const held = Promise.withResolvers<void>();
    const holding = app.instance.conversations.withTitleGuard(
      "owner",
      () => held.promise,
    );
    const first = create();
    const { places } = app.instance.durable;
    await until(() => places.launcherOf("fake-owner") !== undefined);
    expect((await create()).status).toBe(503);
    held.resolve();
    await holding;
    expect((await first).status).toBe(200);
    await app.instance.delivery.deliver("owner", "BOX-TASK", {
      origin: "operator",
    });
    await settled("owner", 4);
    expect(results[3]).toContain(box);
    expect((await spawn("guest", "fake-owner", "BOX-TASK")).status).toBe(200);
    await settled("guest", 5);
    expect(results[4]).toContain(box);
    const serve = Number(await readFile(`${box}.pid`, "utf8"));
    expect(
      (await api("DELETE", "/api/conversations/owner")).status,
    ).toBeLessThan(300);
    await app.instance.delivery.deliver("guest", "BOX-TASK", {
      origin: "operator",
    });
    await settled("guest", 6);
    expect(results[5]).toContain(box);
    expect(await calls()).not.toContain("stop recurse-01234567-owner\n");

    await unlink(join(state, "stops"));
    await app.instance.delivery.deliver("guest", "LOCAL-TASK", {
      origin: "operator",
    });
    await until(
      async () => (await calls()).includes("stop recurse-01234567-owner\n"),
      30_000,
    );
    expect((await spawn("late", "fake-owner")).status).toBe(422);
    await writeFile(join(state, "stops"), "");
    await until(() => !alive(serve), 30_000);
    await until(() =>
      logs.some(
        (line) =>
          line.includes("launched_environment_stopped") &&
          line.includes("fake-owner"),
      ),
    );
    await expect(
      app.instance.create.create({
        title: "stale",
        parent,
        environment: "fake-owner",
        muted: true,
      }),
    ).rejects.toThrow("unknown environment: fake-owner");
  } finally {
    silent.stop(true);
    await close(state);
  }
}, 120_000);

// Feature: #4157 an idle launched box is suspended and its next use resumes it
test("an idle box with no command running is suspended, the next tool call resumes it at a new address with its files, a running command keeps it up, a failed resume or an unusable resumed address shows on the child, a suspended box stays suspended across a server restart and resumes on a later call, and reaping stops it; a launcher's idle export keeps, stops or (failing) falls back to suspend for a box with agents, and is asked again once its agents are gone", async () => {
  const { root, env } = appWorld();
  const { piAgent, state, calls } = await launchers(root, env);
  await writeFile(
    join(piAgent, "launchers", "sleepy.ts"),
    sleepyLauncher(state),
  );
  await writeFile(join(piAgent, "launchers", "picky.ts"), pickyLauncher(state));
  const name = "recurse-01234567-sleepy";
  const pid = async () =>
    Number(await readFile(join(state, `${name}.pid`), "utf8"));
  const suspensions = async () =>
    (await calls()).split(`suspend ${name}\n`).length - 1;
  const suspended = {
    environments: [
      {
        label: "sleepy-sleepy",
        status: "unreachable",
        reason: "suspended by its launcher",
      },
    ],
  };
  let server = await boot(root, env);
  const ask = async (text: string, count: number) => {
    await server.app.instance.delivery.deliver("sleepy", text, {
      origin: "operator",
    });
    await server.settled("sleepy", count);
  };
  try {
    await server.ready();
    const parent = String(
      (
        await server.app.instance.create.create({
          title: "Parent",
          muted: true,
        })
      ).id,
    );
    expect(
      (
        await server.api("POST", "/api/conversations/spawn", {
          id: "sleepy",
          title: "sleepy",
          parent,
          environment: "new:sleepy",
          prompt: "BOX-TASK",
        })
      ).status,
    ).toBe(200);
    await server.settled("sleepy", 1);
    const folder = join(
      state,
      name,
      "servers",
      await serverIdentity(server.app.instance.durable),
      "agents",
      "sleepy",
    );
    expect(server.results[0]).toContain(folder);
    const first = await pid();
    await until(async () => (await suspensions()) === 1, 30_000);
    await until(() => !alive(first));
    expect(
      await (await server.api("GET", "/api/v1/environments")).json(),
    ).toMatchObject(suspended);

    await ask("SLEEP-TASK", 2);
    expect(await calls()).toContain(`resume ${name}\n`);
    expect(server.results[1]).toContain(`made\\n${folder}`);
    const second = await pid();
    expect(second).not.toBe(first);
    await until(async () => (await suspensions()) === 2, 30_000);
    await until(() => !alive(second));

    await writeFile(join(state, "far"), "");
    await ask("BOX-TASK", 3);
    expect(server.results[2]).toContain(
      "environment sleepy-sleepy could not resume: An environment address must use https unless it is loopback",
    );
    await unlink(join(state, "far"));
    await writeFile(join(state, "no-resume"), "");
    await ask("BOX-TASK", 4);
    expect(server.results[3]).toContain(
      "environment sleepy-sleepy could not resume: no capacity",
    );

    await server.stop();
    server = await boot(root, env);
    await server.ready();
    expect(
      await (await server.api("GET", "/api/v1/environments")).json(),
    ).toMatchObject(suspended);
    const resumes = async () =>
      (await calls()).split(`resume ${name}\n`).length;
    const tried = await resumes();
    await unlink(join(state, "no-resume"));
    await ask("BOX-TASK", 1);
    expect(server.results[0]).toContain(folder);
    expect(await resumes()).toBeGreaterThan(tried);

    expect(
      (await server.api("DELETE", "/api/conversations/sleepy")).status,
    ).toBeLessThan(300);
    await until(async () => (await calls()).includes(`stop ${name}\n`), 30_000);
    const listed = async () =>
      JSON.stringify(
        await (await server.api("GET", "/api/v1/environments")).json(),
      );
    const empty =
      '{"environments":[],"launchers":["fake","picky","sleepy"],"launched":[]}';
    await until(async () => (await listed()) === empty, 30_000);

    const picky = "recurse-01234567-picky";
    const pickyPid = async () =>
      Number(await readFile(join(state, `${picky}.pid`), "utf8"));
    const count = async (line: string) =>
      (await calls()).split(line).length - 1;
    await writeFile(join(state, "choice"), "keep");
    expect(
      (
        await server.api("POST", "/api/conversations/spawn", {
          id: "picky",
          title: "picky",
          parent,
          environment: "new:picky",
          prompt: "BOX-TASK",
        })
      ).status,
    ).toBe(200);
    await server.settled("picky", 2);
    const kept = await pickyPid();
    await until(
      async () => (await count(`idle ${picky} picky keep\n`)) >= 2,
      30_000,
    );
    expect(alive(kept)).toBe(true);
    expect(await calls()).not.toContain(`suspend ${picky}\n`);

    const waits = () =>
      server.logs.filter(
        (line) =>
          line.includes("launched_environment_waiting") &&
          line.includes("picky-picky"),
      ).length;
    await writeFile(join(state, "choice"), "slow-stop");
    await until(
      async () => (await count(`idle ${picky} picky slow-stop\n`)) === 1,
      30_000,
    );
    const waiting = waits();
    await server.app.instance.delivery.deliver("picky", "BOX-TASK", {
      origin: "operator",
    });
    await until(() => waits() > waiting, 30_000);
    await writeFile(join(state, "gate"), "");
    await server.settled("picky", 3);
    expect(await count(`start ${picky} picky\n`)).toBe(1);

    await writeFile(join(state, "choice"), "stop");
    await until(async () => (await count(`stop ${picky}\n`)) === 1, 30_000);
    await until(() => !alive(kept));
    await writeFile(join(state, "choice"), "boom");
    await server.app.instance.delivery.deliver("picky", "BOX-TASK", {
      origin: "operator",
    });
    await server.settled("picky", 4);
    expect(server.results[3]).toContain(
      join(
        state,
        picky,
        "servers",
        await serverIdentity(server.app.instance.durable),
        "agents",
        "picky",
      ),
    );
    expect(await count(`start ${picky} picky\n`)).toBe(2);
    const restarted = await pickyPid();
    await until(async () => (await count(`suspend ${picky}\n`)) === 1, 30_000);
    await until(() => !alive(restarted));

    expect(
      (await server.api("DELETE", "/api/conversations/picky")).status,
    ).toBeLessThan(300);
    await until(
      async () => (await count(`idle ${picky}  boom\n`)) >= 1,
      30_000,
    );
    await until(async () => (await count(`stop ${picky}\n`)) === 2, 30_000);
    await until(async () => (await listed()) === empty, 30_000);
  } finally {
    await server.close(state);
  }
}, 120_000);
