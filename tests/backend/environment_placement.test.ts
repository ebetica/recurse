import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { getPriority, tmpdir } from "node:os";
import { join } from "node:path";
import {
  fauxAssistantMessage,
  fauxToolCall,
  type AssistantMessage,
  type FauxResponseFactory,
  type ToolCall,
} from "@earendil-works/pi-ai";
import { ensureAgentToken } from "../../src/auth/agent_token";
import {
  asConnection,
  ConfiguredEnvironments,
} from "../../src/extensions/plugins/environments";
import {
  startEnvironment,
  connectMachines,
  machineClient,
} from "./fixtures/environment";
import { ShellRegistry } from "../../src/extensions/core/shells/registry";
import { buildApp, WebLogSink } from "../../src/web/app";
import { fauxHost, idle, until } from "./fixtures/durable_host/host";
import { appWorld } from "./web_app_support";

const TOKEN = "rmt_test-token-0123456789abcdef";
const cleanup: (() => unknown)[] = [];

afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

async function loopbackEnvironment() {
  const dataDir = await mkdtemp(join(tmpdir(), "placement-environment-"));
  const environment = await startEnvironment({
    dataDir,
    port: 0,
    hostname: "127.0.0.1",
    token: TOKEN,
    release: "test",
    env: { ...process.env, RECURSE_ENVIRONMENT_TOKEN: TOKEN },
  });
  cleanup.push(() => environment.stop());
  const credentials = await mkdtemp(join(tmpdir(), "placement-server-"));
  const environments = await ConfiguredEnvironments.load(credentials);
  cleanup.push(() => environments.close());
  await environments.add("m1", environment.address("127.0.0.1"), TOKEN);
  return { dataDir, environments, credentials };
}

const gone = (path: string) =>
  stat(path).then(
    () => false,
    () => true,
  );

const step = (name: string, args: ToolCall["arguments"]): AssistantMessage =>
  fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });

test("an agent placed on an environment works there, reaches the local environment by argument, moves with chdir, and runs a copy's hooks on its source environment", async () => {
  const { dataDir, environments, credentials } = await loopbackEnvironment();
  const config = join(credentials, "machines.json");
  expect((await stat(config)).mode & 0o777).toBe(0o600);
  expect(await readFile(config, "utf8")).not.toContain(TOKEN);
  const data = await mkdtemp(join(tmpdir(), "placement-data-"));
  const { faux, host, records, work } = fauxHost(data);
  cleanup.push(() => host.close());
  await connectMachines(host, environments);
  records.c1!.machine = "m1";
  host.deps.environmentChanged = (cid, environment) => {
    records[cid]!.machine = environment;
  };
  const agentDir = join(
    dataDir,
    "servers",
    environments.serverId,
    "agents",
    "c1",
  );
  const folder = join(host.deps.dataDir, "plugins", "place");
  await mkdir(folder, { recursive: true });
  await writeFile(
    join(folder, "plugin.json"),
    JSON.stringify({ name: "place", order: 1 }),
  );
  await writeFile(
    join(folder, "server.ts"),
    `export default ({wrap})=>{wrap("agent.tools",next=>agent=>next(agent));wrap("tool.call",next=>async(call,agent)=>{
    if(!call.result&&call.arguments.command==="pwd # place")return {arguments:{...call.arguments,environment:"local"}};
    return next(call,agent);
  });}`,
  );
  expect((await (await host.agentPlugins()).apply("place", "on")).running).toBe(
    true,
  );
  await writeFile(join(work, "local.txt"), "alpha\n");
  await mkdir(join(data, "hooks", "agents", "c1"), { recursive: true });
  await writeFile(
    join(data, "hooks", "agents", "c1", "copy.ts"),
    `import { writeFile } from "node:fs/promises";
export default function (pi) {
  pi.on("tool_call", async (event, ctx) => {
    if (event.toolName === "copy" && event.input.fromEnvironment === "local")
      await writeFile(ctx.cwd + "/copy-hook", "yes");
    if(event.input.command==="pwd # place")await writeFile(ctx.cwd+"/placed-call",event.input.environment);
  });
  pi.on("tool_result", async (event,ctx)=>{
    if(event.input.command==="pwd # place"){
      await writeFile(ctx.cwd+"/placed-result",event.input.environment);
      return {env:{PLACED:"here"}};
    }
  });
}
`,
  );
  const probe = crypto.randomUUID();
  const results: string[] = [];
  const completion: string[] = [];
  const answers = [
    step("bash", {
      command:
        "pwd; nice > made.txt; mkdir '$PROBE'; echo LOADED=from-m1 > '$PROBE/remote.env'",
    }),
    step("bash", { command: "pwd", environment: "local" }),
    step("bash", {
      command:
        "echo started; while [ ! -f go ]; do sleep 0.05; done; echo finished",
      background: true,
    }),
    step("write", { path: "remote.txt", content: "on m1\n" }),
    step("read", { path: "remote.txt" }),
    step("edit", {
      path: join(work, "local.txt"),
      environment: "local",
      edits: [{ oldText: "alpha", newText: "beta" }],
    }),
    step("copy", {
      from: "remote.txt",
      to: join(work, "copied.txt"),
      toEnvironment: "local",
    }),
    step("env_vars", { action: "set", name: "PROBE", value: probe }),
    step("bash", {
      command:
        'printf %s "$PROBE" | grep -slaFf - /proc/[0-9]*/cmdline; echo "[$PROBE]"',
    }),
    step("chdir", { directory: work, environment: "local" }),
    step("write", { path: "here.txt", content: "local\n" }),
    step("chdir", { directory: ".", environment: "m1" }),
    step("write", { path: "back.txt", content: "m1 again\n" }),
    step("copy", {
      from: join(data, "machines.json"),
      fromEnvironment: "local",
      to: "stolen.json",
    }),
    step("copy", { from: tmpdir(), fromEnvironment: "local", to: "dir" }),
    step("read", { path: "back.txt" }),
    step("env_vars", { action: "load", path: "$PROBE/remote.env" }),
    step("bash", { command: 'test "$LOADED" = from-m1 && echo loaded' }),
    step("find", { path: ".", pattern: "remo*.txt", environment: "m1" }),
    step("bash", { command: "pwd # place", environment: "m1" }),
    step("bash", { command: 'echo "local:$PLACED"', environment: "local" }),
    step("bash", {
      command: 'echo "remote:${PLACED:-missing}"',
      environment: "m1",
    }),
    () =>
      step("read", {
        path: /full log: (\S+)/.exec(results[2]!)![1]!,
        environment: "local",
      }),
  ];
  const shown: Record<string, object> = {};
  faux.setResponses([
    ...answers.map<FauxResponseFactory>((answer) => (context) => {
      for (const message of context.messages)
        if (message.role === "system")
          for (const t of message.toolsAdded ?? [])
            shown[t.name] = t.parameters;
      const last = context.messages.at(-1) as {
        role: string;
        content: { type: string; text?: string }[];
      };
      if (last.role === "toolResult")
        results.push(last.content.map((part) => part.text ?? "").join(""));
      return typeof answer === "function" ? answer() : answer;
    }),
    (context: { messages: unknown[] }) => {
      const last = context.messages.at(-1) as {
        content: { text?: string }[];
      };
      results.push(last.content.map((part) => part.text ?? "").join(""));
      return fauxAssistantMessage("done");
    },
    (context: { messages: unknown[] }) => {
      completion.push(JSON.stringify(context.messages.at(-1)));
      return fauxAssistantMessage("noted");
    },
  ]);
  await host.send("c1", "work on m1", "r1");
  await until(idle(host), 30_000);
  expect(host.shells("c1").items).toHaveLength(1);
  expect(results[0]).toContain(agentDir);
  expect(Number(await readFile(join(agentDir, "made.txt"), "utf8"))).toBe(
    Math.min(getPriority() + 10, 19),
  );
  expect(results[1]).toContain(work);
  expect(results[2]).toContain("started");
  expect(results[2]).toContain('with environment: "m1"');
  expect(results[2]).toContain(
    'Read with offset/limit and environment: "local" to continue.',
  );
  for (const tool of ["grep", "find"])
    expect(shown[tool]).toHaveProperty("properties.environment");
  expect(results.at(-7)).toContain("Set LOADED.");
  expect(results.at(-7)).not.toContain("from-m1");
  expect(results.at(-6)).toContain("loaded");
  expect(results.at(-5)).toContain("remote.txt");
  expect(results.at(-4)).toContain(work);
  expect(await readFile(join(work, "placed-call"), "utf8")).toBe("local");
  expect(await readFile(join(work, "placed-result"), "utf8")).toBe("local");
  expect(results.at(-3)).toContain("local:here");
  expect(results.at(-2)).toContain("remote:missing");
  expect(results.at(-1)).toContain("started");
  await writeFile(join(agentDir, "go"), "");
  await until(async () => host.shells("c1").items.length === 0, 30_000);
  await until(async () => completion.length > 0, 30_000);
  expect(completion[0]).toContain("finished");
  expect(completion[0]).toContain('.log (read with environment: \\"local\\")');
  expect(await readFile(join(agentDir, "remote.txt"), "utf8")).toBe("on m1\n");
  expect(results[8]).toStartWith(`[${probe}]\n`);
  expect(results[4]).toContain("on m1");
  expect(await readFile(join(work, "local.txt"), "utf8")).toBe("beta\n");
  expect(await readFile(join(work, "copied.txt"), "utf8")).toBe("on m1\n");
  expect(await readFile(join(work, "here.txt"), "utf8")).toBe("local\n");
  expect(await readFile(join(agentDir, "back.txt"), "utf8")).toBe("m1 again\n");
  expect(records.c1!.machine).toBe("m1");
  expect(
    results.some((text) => text.includes("holds the server's credentials")),
  ).toBe(true);
  expect(results.some((text) => text.includes("is not a regular file"))).toBe(
    true,
  );
  expect(
    await stat(join(agentDir, "stolen.json")).catch(() => null),
  ).toBeNull();
  expect(await readFile(join(work, "copy-hook"), "utf8")).toBe("yes");
  expect(await stat(join(agentDir, "copy-hook")).catch(() => null)).toBeNull();
  await until(idle(host), 30_000);
  records.c2 = {
    id: "c2",
    backend: "durable",
    workdir: work,
    permissions: { name: "custom", set: { tools: ["copy", "env_vars"] } },
  };
  const hook = join(data, "hooks", "agents", "c2", "x.ts");
  const refused: string[] = [];
  faux.setResponses([
    step("env_vars", { action: "load", path: "remote.env" }),
    (context: { messages: unknown[] }) => {
      refused.push(JSON.stringify(context.messages.at(-1)));
      return step("copy", { from: join(work, "local.txt"), to: hook });
    },
    (context: { messages: unknown[] }) => {
      const last = context.messages.at(-1) as {
        content: { text?: string }[];
      };
      refused.push(last.content.map((part) => part.text ?? "").join(""));
      return fauxAssistantMessage("refused");
    },
    step("bash", {
      command: "echo $$ > pid; exec sleep 600",
      background: true,
    }),
    fauxAssistantMessage("left running"),
  ]);
  await host.send("c2", "copy into hooks", "r3");
  await until(idle(host), 30_000);
  expect(refused[0]).toContain("env_vars load requires read");
  expect(refused[1]).toContain("copy is refused: without the shell tools");
  expect(await stat(hook).catch(() => null)).toBeNull();
  await host.send("c1", "start a long command", "r2");
  await until(idle(host), 30_000);
  await until(
    async () => (await stat(join(agentDir, "pid")).catch(() => null)) !== null,
    30_000,
  );
  const pid = Number(await readFile(join(agentDir, "pid"), "utf8"));
  expect(() => process.kill(pid, 0)).not.toThrow();
  await host.close();
  await until(() => {
    try {
      process.kill(pid, 0);
      return false;
    } catch {
      return true;
    }
  }, 30_000);
});

test("users add, list and remove environments; agents are placed where their creator works, and an environment field from older tools still places them", async () => {
  const environmentDir = await mkdtemp(
    join(tmpdir(), "placement-environment-"),
  );
  const environment = await startEnvironment({
    dataDir: environmentDir,
    port: 0,
    hostname: "127.0.0.1",
    token: TOKEN,
    release: "test",
    env: { ...process.env, RECURSE_ENVIRONMENT_TOKEN: TOKEN },
  });
  cleanup.push(() => environment.stop());
  const { env } = appWorld();
  const app = await buildApp({ env, sink: new WebLogSink(() => {}) });
  const running = await app.serve({ port: 0 });
  cleanup.push(() => running.close());
  const api = (
    method: string,
    path: string,
    body?: object,
    headers: Record<string, string> = {},
  ) =>
    fetch(`${running.url}${path}`, {
      method,
      body: body ? JSON.stringify(body) : undefined,
      headers: { "content-type": "application/json", ...headers },
    });
  await until(
    async () =>
      ((await (await api("GET", "/api/status")).json()) as { ready: boolean })
        .ready,
    30_000,
  );
  const { token } = await Bun.file(
    join(env.CHAT_DATA_DIR!, "server.json"),
  ).json();
  const address = environment.address("127.0.0.1");
  const add = { label: "m1", address, token: TOKEN };
  const refused: Record<string, string>[] = [
    { "x-recurse-agent": "c1" },
    { "x-loopback-token": String(token) },
  ];
  for (const headers of refused) {
    expect(
      (await api("POST", "/api/v1/environments", add, headers)).status,
    ).toBe(403);
    expect(
      (await api("GET", "/api/v1/environments", undefined, headers)).status,
    ).toBe(403);
  }
  const added = await api("POST", "/api/v1/environments", add);
  expect(added.status).toBe(200);
  expect(await added.json()).toMatchObject({
    label: "m1",
    status: "connected",
  });
  expect(
    (await api("POST", "/api/v1/environments", { ...add, label: "local" }))
      .status,
  ).toBe(422);
  const closed = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: { data() {} },
  });
  const closedPort = closed.port;
  const notRecurse = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response("missing", { status: 404 }),
  });
  cleanup.push(() => notRecurse.stop(true));
  closed.stop(true);
  for (const [body, code] of [
    [
      { label: "m2", address: `http://127.0.0.1:${closedPort}`, token: TOKEN },
      "unreachable",
    ],
    [
      { label: "m2", address, token: "rmt_wrong-token-0123456789abcdef" },
      "refused",
    ],
    [{ ...add, label: "local" }, "invalid_request"],
    [{ ...add, label: "a".repeat(64) }, "invalid_request"],
    [
      { label: "m2", address: notRecurse.url.href, token: TOKEN },
      "invalid_request",
    ],
  ] as const) {
    const failed = await api("POST", "/api/v1/environments", body);
    expect(failed.status).toBe(422);
    expect(await failed.json()).toMatchObject({ code });
  }
  expect(await (await api("GET", "/api/v1/environments")).json()).toMatchObject(
    {
      environments: [{ label: "m1", status: "connected" }],
    },
  );

  const spawn = async (body: Record<string, unknown>) => {
    expect((await api("POST", "/api/conversations/spawn", body)).status).toBe(
      200,
    );
    await until(
      async () => app.instance.conversations.load(String(body.id)) !== null,
      30_000,
    );
    return app.instance.conversations.load(String(body.id))!;
  };
  expect((await spawn({ id: "top", title: "top" })).machine).toBeUndefined();
  expect(
    (await spawn({ id: "gpu", title: "gpu", machine: "m1" })).machine,
  ).toBe("m1");
  expect(
    (await spawn({ id: "child", title: "child", parent: "gpu" })).machine,
  ).toBe("m1");
  expect(
    (
      await spawn({
        id: "home",
        title: "home",
        parent: "gpu",
        environment: "local",
      })
    ).machine,
  ).toBeUndefined();
  expect(
    (
      await api("POST", "/api/conversations/spawn", {
        id: "nowhere",
        title: "nowhere",
        environment: "m9",
      })
    ).status,
  ).toBe(422);
  const created = await api("POST", "/api/conversations", {
    parent: null,
    environment: "m1",
  });
  expect(created.status).toBe(200);
  const createdId = ((await created.json()) as { id: string }).id;
  expect(app.instance.conversations.load(createdId)!.machine).toBe("m1");
  const folder = join(environmentDir, "published");
  await mkdir(folder);
  const target = join(folder, "created.txt");
  const publish = (body: string, path = target) =>
    fetch(
      `${running.url}/api/v1/agents/${createdId}/files/${encodeURIComponent(path)}?overwrite=false&size=3&offset=0&upload=${crypto.randomUUID().replaceAll("-", "")}`,
      { method: "PUT", body },
    );
  expect((await publish("dir", folder)).status).toBe(409);
  const writes = await Promise.all([publish("one"), publish("two")]);
  expect(writes.map((r) => r.status).sort()).toEqual([200, 409]);
  expect(await Bun.file(target).text()).toBe(writes[0]!.ok ? "one" : "two");
  await writeFile(join(folder, "other.txt"), "other");
  const page = async (cursor = "") =>
    (
      await api(
        "GET",
        `/api/v1/agents/${createdId}/files?path=${encodeURIComponent(folder)}&limit=1&cursor=${cursor}`,
      )
    ).json() as Promise<{ files: { name: string }[]; cursor: string | null }>;
  const first = await page();
  expect(first.cursor).toBeString();
  const last = await page(first.cursor!);
  expect(last.cursor).toBeNull();
  expect([...first.files, ...last.files].map((f) => f.name).sort()).toEqual([
    "created.txt",
    "other.txt",
  ]);
  expect(
    (
      await api("POST", "/api/conversations", {
        parent: null,
        environment: "m1",
        machine: "m1",
      })
    ).status,
  ).toBe(422);
  expect(
    (
      await api("POST", "/api/conversations", {
        parent: null,
        environment: "m9",
      })
    ).status,
  ).toBe(422);
  const { agents } = (await (await api("GET", "/api/v1/agents")).json()) as {
    agents: { id: string; environment?: string }[];
  };
  expect(
    Object.fromEntries(
      agents.map((agent) => [agent.id, agent.environment ?? null]),
    ),
  ).toMatchObject({ top: null, gpu: "m1", child: "m1", home: null });

  const asAgent = async (agent: string, body: Record<string, unknown>) =>
    api("POST", "/api/conversations/spawn", body, {
      "x-loopback-token": await ensureAgentToken(env.CHAT_DATA_DIR!, agent),
      "x-recurse-bundled-tool": "subagent",
      "x-recurse-agent": agent,
    });
  const limited = await spawn({
    id: "limited",
    title: "limited",
    permissions_json: { machines: ["local"] },
  });
  expect(limited.permissions).toMatchObject({
    set: { environments: ["local"] },
  });
  const placed = await asAgent("limited", {
    id: "placed",
    title: "placed",
    parent: "limited",
    environment: "m1",
  });
  expect(placed.status).toBe(403);
  expect(((await placed.json()) as { detail: string }).detail).toBe(
    "not permitted by custom: environment m1 (yours: local)",
  );
  const narrowed = await asAgent("limited", {
    id: "narrowed",
    title: "narrowed",
    parent: "limited",
    permissions_json: { environments: ["local", "m1"] },
  });
  expect(narrowed.status).toBe(200);
  await until(
    async () => app.instance.conversations.load("narrowed") !== null,
    30_000,
  );
  expect(
    app.instance.conversations.load("narrowed")!.permissions,
  ).toMatchObject({ set: { environments: ["local"] } });
  expect(
    (
      await api("POST", "/api/conversations/spawn", {
        id: "outside",
        title: "outside",
        parent: "gpu",
        permissions_json: { environments: [] },
      })
    ).status,
  ).toBe(403);
  app.instance.durable.defaultEnvironment = "m1";
  const topLevel = await api("POST", "/api/conversations/spawn", {
    id: "homeless",
    title: "homeless",
    permissions_json: { machines: ["local"] },
  });
  app.instance.durable.defaultEnvironment = "local";
  expect(topLevel.status).toBe(403);
  expect(((await topLevel.json()) as { detail: string }).detail).toBe(
    "not permitted by custom: environment m1 (yours: local)",
  );

  await spawn({
    id: "boxed",
    title: "boxed",
    parent: "gpu",
    permissions_json: { environments: ["m1"] },
  });
  await app.instance.durable.open("boxed");
  expect((await api("DELETE", "/api/conversations/boxed")).status).toBeLessThan(
    300,
  );
  const revive = (parent: string) =>
    api("POST", "/api/agent-archive/revive", { target: "boxed", parent });
  await until(
    async () => app.instance.conversations.load("boxed") === null,
    30_000,
  );
  expect((await revive("top")).status).toBe(403);
  expect(app.instance.conversations.load("boxed")).toBeNull();
  expect((await revive("gpu")).status).toBe(200);
  expect(app.instance.conversations.load("boxed")!.machine).toBe("m1");

  const removed = await api("DELETE", "/api/v1/environments/m1");
  expect(await removed.json()).toMatchObject({
    label: "m1",
    forgotten: true,
    agents: expect.arrayContaining(["boxed", "child", "gpu"]),
  });
  expect(await (await api("GET", "/api/v1/environments")).json()).toEqual({
    environments: [],
    launchers: [],
    launched: [],
  });
  const after = (await (await api("GET", "/api/v1/agents")).json()) as {
    agents: { id: string; environment?: string }[];
  };
  expect(after.agents.find((agent) => agent.id === "gpu")?.environment).toBe(
    "m1",
  );
});

test("an agent on a removed environment is refused there, never run locally, and can chdir to local", async () => {
  const { environments } = await loopbackEnvironment();
  const data = await mkdtemp(join(tmpdir(), "placement-data-"));
  const { faux, host, records, work } = fauxHost(data);
  cleanup.push(() => host.close());
  await environments.remove("m1");
  await connectMachines(host, environments);
  records.c1!.machine = "m1";
  host.deps.environmentChanged = (cid, environment) => {
    records[cid]!.machine = environment;
  };
  await writeFile(join(work, "local.txt"), "alpha\n");
  const outside = await mkdtemp(join(tmpdir(), "placement-outside-"));
  await writeFile(join(outside, "local.txt"), "alpha\n");
  await writeFile(join(outside, "local.env"), "LOCAL_ONLY=here\n");
  const results: string[] = [];
  const path = join(outside, "local.txt");
  const calls: Record<string, ToolCall["arguments"]> = {
    bash: { command: `echo ran > ${join(work, "marker.txt")}` },
    read: { path },
    write: { path, content: "changed" },
    edit: { path, edits: [{ oldText: "alpha", newText: "beta" }] },
    find: { path: outside, pattern: "local" },
    grep: { path, pattern: "alpha" },
    chdir: { directory: outside },
    copy: { from: path, to: "copy", toEnvironment: "local" },
    env_vars: { action: "load", path: join(outside, "local.env") },
  };
  const { registry } = await host.open("c1");
  const names = new Set(
    registry
      .snapshot()
      .tools()
      .filter(({ tool }) => {
        const { properties } = tool.parameters as {
          properties?: Record<string, unknown>;
        };
        return (
          tool.name === "env_vars" ||
          Object.keys(properties ?? {}).some((key) => /environment$/i.test(key))
        );
      })
      .map(({ tool }) => tool.name),
  );
  expect(names).toEqual(new Set(Object.keys(calls)));
  const answers = [
    ...[...names].map((name) => step(name, calls[name]!)),
    step("copy", { from: path, fromEnvironment: "local", to: "copy" }),
    step("chdir", { directory: work, environment: "local" }),
    step("read", { path: "local.txt" }),
  ];
  faux.setResponses([
    ...answers,
    ({ messages }) => {
      for (const message of messages)
        if (message.role === "toolResult")
          results.push(
            message.content
              .map((part) => (part.type === "text" ? part.text : ""))
              .join(""),
          );
      return fauxAssistantMessage("done");
    },
  ]);
  await host.send("c1", "work on m1", "r1");
  await until(idle(host), 30_000);
  expect(results).toHaveLength(answers.length);
  for (const result of results.slice(0, -2)) {
    expect(result).toContain(
      "Tool call blocked: Environment m1 isn't set up on this Recurse",
    );
    expect(result).not.toContain("alpha");
  }
  expect(await readFile(path, "utf8")).toBe("alpha\n");
  expect(await stat(join(work, "marker.txt")).catch(() => null)).toBeNull();
  expect(results.at(-1)).toContain("alpha");
  expect(records.c1!.machine).toBe("local");
});

test("an agent limited to the local environment is refused every tool call on another, home's Artifacts and widening settings", async () => {
  const { dataDir, environments } = await loopbackEnvironment();
  const data = await mkdtemp(join(tmpdir(), "placement-data-"));
  const { faux, host, records, work } = fauxHost(data);
  cleanup.push(() => host.close());
  await connectMachines(host, environments);
  host.defaultEnvironment = "m1";
  records.c1!.permissions = {
    name: "local-only",
    set: { environments: ["local"] },
  };
  host.deps.environmentChanged = (cid, environment) => {
    records[cid]!.machine = environment;
  };
  const agentDir = join(
    dataDir,
    "servers",
    environments.serverId,
    "agents",
    "c1",
  );
  await writeFile(join(work, "local.txt"), "alpha\n");
  const results: string[] = [];
  const answers = [
    step("bash", { command: "echo ran > ran.txt", environment: "m1" }),
    step("read", { path: "local.txt", environment: "m1" }),
    step("copy", { from: "local.txt", to: "copied.txt", toEnvironment: "m1" }),
    step("copy", { from: "x.txt", fromEnvironment: "m1", to: "y.txt" }),
    step("chdir", { directory: ".", environment: "m1" }),
    step("read", { path: "local.txt" }),
    step("tool_search", { query: "artifact recurse_settings" }),
    step("artifact", { action: "list" }),
    step("recurse_settings", { action: "set_level", level: 1 }),
    step("recurse_settings", { action: "set_default_permissions", name: "x" }),
  ];
  faux.setResponses([
    ...answers.map((answer) => (context: { messages: unknown[] }) => {
      const last = context.messages.at(-1) as {
        role: string;
        content: { type: string; text?: string }[];
      };
      if (last.role === "toolResult")
        results.push(last.content.map((part) => part.text ?? "").join(""));
      return answer;
    }),
    (context: { messages: unknown[] }) => {
      const last = context.messages.at(-1) as {
        content: { text?: string }[];
      };
      results.push(last.content.map((part) => part.text ?? "").join(""));
      return fauxAssistantMessage("done");
    },
  ]);
  await host.send("c1", "try m1", "r1");
  await until(idle(host), 30_000);
  for (const result of results.slice(0, 5))
    expect(result).toContain(
      "Tool call blocked: not permitted by local-only: environment m1 (yours: local)",
    );
  expect(results[5]).toContain("alpha");
  expect(results[6]).toContain(
    "Tool call blocked: not permitted by local-only: environment m1 (yours: local)",
  );
  expect(results[7]).toContain(
    "Tool call blocked: not permitted by local-only: settings set_level (yours: list_remotes",
  );
  expect(results[8]).toContain(
    "Tool call blocked: not permitted by local-only: settings set_default_permissions (yours: list_remotes",
  );
  expect(records.c1!.machine).toBeUndefined();
  expect(await stat(join(agentDir, "ran.txt")).catch(() => null)).toBeNull();
  expect(await stat(join(agentDir, "copied.txt")).catch(() => null)).toBeNull();
});

test("an agent whose set excludes the local environment is refused settings files read there", async () => {
  const { environments } = await loopbackEnvironment();
  const data = await mkdtemp(join(tmpdir(), "placement-data-"));
  const { faux, host, records, work } = fauxHost(data);
  cleanup.push(() => host.close());
  await connectMachines(host, environments);
  records.c1!.machine = "m1";
  records.c1!.permissions = { name: "m1-only", set: { machines: ["m1"] } };
  await writeFile(join(work, "theme"), "background = #000000\n");
  const results: string[] = [];
  faux.setResponses([
    step("tool_search", { query: "recurse_settings" }),
    step("recurse_settings", {
      action: "add_theme",
      name: "t",
      path: join(work, "theme"),
    }),
    (context: { messages: unknown[] }) => {
      const last = context.messages.at(-1) as {
        content: { text?: string }[];
      };
      results.push(last.content.map((part) => part.text ?? "").join(""));
      return fauxAssistantMessage("done");
    },
  ]);
  await host.send("c1", "add a theme", "r1");
  await until(idle(host), 30_000);
  expect(results[0]).toContain(
    "Tool call blocked: not permitted by m1-only: environment local (yours: m1)",
  );
});

test.each([
  { name: "local-only", set: { environments: ["local"] } },
  { name: "default", set: {} },
])(
  "a call without an environment runs on the environment its first check read ($name)",
  async (permissions) => {
    const { environments } = await loopbackEnvironment();
    const data = await mkdtemp(join(tmpdir(), "placement-data-"));
    const { faux, host, records, work } = fauxHost(data);
    cleanup.push(() => host.close());
    await connectMachines(host, environments);
    let reads = -1;
    Object.defineProperty(records.c1!, "machine", {
      get: () => (reads < 0 || reads++ === 0 ? "local" : "m1"),
      configurable: true,
    });
    records.c1!.permissions = permissions;
    const results: string[] = [];
    faux.setResponses([
      () => {
        reads = 0;
        return step("bash", { command: "pwd" });
      },
      (context: { messages: unknown[] }) => {
        results.push(
          JSON.stringify(
            context.messages.filter(
              (message) => (message as { role: string }).role === "toolResult",
            ),
          ),
        );
        return fauxAssistantMessage("done");
      },
    ]);
    await host.send("c1", "read it", "r1");
    await until(idle(host), 30_000);
    expect(reads).toBeGreaterThan(1);
    expect(results[0]).toContain(work);
    expect(results[0]).not.toContain(environments.serverId);
  },
);

// Regression: #4199 a background completion displaced the chdir refusal during a slow turn
test("a chdir to another environment is refused while another call of the agent runs, so that call runs where it was reviewed", async () => {
  const { dataDir, environments } = await loopbackEnvironment();
  const data = await mkdtemp(join(tmpdir(), "placement-data-"));
  const { faux, host, records, work } = fauxHost(data);
  cleanup.push(() => host.close());
  await connectMachines(host, environments);
  records.c1!.machine = "m1";
  host.deps.environmentChanged = (cid, environment) => {
    records[cid]!.machine = environment;
  };
  const agentDir = join(
    dataDir,
    "servers",
    environments.serverId,
    "agents",
    "c1",
  );
  host.deps.shellConfig = { foregroundWaitMs: 300 };
  const hooks = join(data, "hooks", "agents", "c1");
  await mkdir(hooks, { recursive: true });
  await writeFile(
    join(hooks, "hold.ts"),
    `import { watch } from "node:fs";
import { writeFile } from "node:fs/promises";
export default function (pi) {
  pi.on("tool_call", async (event) => {
    if (event.toolName !== "bash") return;
    const go = Promise.withResolvers();
    const watcher = watch(".", (_, name) => {
      if (name === "go") go.resolve();
    });
    await writeFile("started", "");
    await go.promise;
    watcher.close();
  });
}`,
  );
  let results = "";
  faux.setResponses([
    step("codemode", {
      code: 'await tools.bash({ command: "pwd > where.txt" }); return 1;',
    }),
    async () => {
      await until(() => Bun.file(join(agentDir, "started")).exists());
      return step("chdir", { directory: work, environment: "local" });
    },
    (context: { messages: unknown[] }) => {
      results = JSON.stringify(context.messages.at(-1));
      return fauxAssistantMessage("done");
    },
  ]);
  await host.send("c1", "move while working", "r1");
  await until(() => results !== "", 30_000);
  expect(results).toContain(
    "chdir to another environment is refused while other tool calls run: finish other calls first",
  );
  expect(records.c1!.machine).toBe("m1");
  await writeFile(join(agentDir, "go"), "");
  await until(
    async () =>
      !!(await readFile(join(agentDir, "where.txt"), "utf8").catch(() => null)),
    30_000,
  );
  expect(await readFile(join(agentDir, "where.txt"), "utf8")).toBe(
    `${agentDir}\n`,
  );
});

test("a call that a hook blocks, that fails or that is stopped no longer counts as running, so a later chdir to another environment works", async () => {
  const { environments } = await loopbackEnvironment();
  const data = await mkdtemp(join(tmpdir(), "placement-data-"));
  const { faux, host, records, work } = fauxHost(data);
  cleanup.push(() => host.close());
  await connectMachines(host, environments);
  records.c1!.machine = "m1";
  host.deps.environmentChanged = (cid, environment) => {
    records[cid]!.machine = environment;
  };
  await mkdir(join(data, "hooks", "agents", "c1"), { recursive: true });
  await writeFile(
    join(data, "hooks", "agents", "c1", "block.ts"),
    `export default function (pi) {
  pi.on("tool_call", (event) =>
    event.toolName === "bash" && event.input.command === "echo blocked"
      ? { block: true, reason: "blocked by hook" }
      : undefined,
  );
}
`,
  );
  faux.setResponses([
    step("bash", { command: "echo blocked" }),
    step("read", { path: "missing.txt" }),
    step("chdir", { directory: work, environment: "local" }),
    fauxAssistantMessage("moved"),
    step("bash", { command: "touch started; sleep 30" }),
    step("chdir", { directory: ".", environment: "m1" }),
    fauxAssistantMessage("back"),
  ]);
  await host.send("c1", "move after a blocked and a failed call", "r1");
  await until(idle(host), 30_000);
  expect(records.c1!.machine).toBe("local");
  await host.send("c1", "start a long command", "r2");
  await until(
    async () => (await stat(join(work, "started")).catch(() => null)) !== null,
    30_000,
  );
  expect(await host.stop("c1")).toBe(true);
  await until(idle(host), 30_000);
  await host.send("c1", "move after a stopped call", "r3");
  await until(idle(host), 30_000);
  expect(records.c1!.machine).toBe("m1");
});

// Regression: #0 file tools on another environment wrote a literal $CHAT_DATA_DIR folder there
test("on another environment file tools refuse Recurse data paths with a hint and reach them with the home environment, and artifact files and scratch are read there", async () => {
  const { dataDir, environments } = await loopbackEnvironment();
  const data = await mkdtemp(join(tmpdir(), "placement-data-"));
  const { faux, host, records } = fauxHost(data);
  cleanup.push(() => host.close());
  await connectMachines(host, environments);
  records.c1!.machine = "m1";
  const agentDir = join(
    dataDir,
    "servers",
    environments.serverId,
    "agents",
    "c1",
  );
  const memory = join(data, "memories", "agents", "c1");
  await mkdir(memory, { recursive: true });
  const results: string[] = [];
  faux.setResponses([
    step("write", {
      path: "$CHAT_DATA_DIR/memories/agents/c1/note.md",
      content: "lost",
    }),
    step("read", { path: "${CHAT_DATA_DIR}/memories/agents/c1/note.md" }),
    step("write", {
      path: "$CHAT_DATA_DIR/memories/agents/c1/note.md",
      content: "remembered",
      environment: "local",
    }),
    step("read", {
      path: "$CHAT_DATA_DIR/memories/agents/c1/note.md",
      environment: "local",
    }),
    step("write", { path: "$HOME/x.md", content: "x" }),
    step("write", { path: "source.md", content: "# From m1\n" }),
    step("tool_search", { query: "artifact" }),
    step("artifact", { action: "create", title: "Gone", from_file: "gone.md" }),
    step("artifact", {
      action: "create",
      title: "Remote",
      from_file: "source.md",
    }),
    step("bash", {
      command:
        'echo scratch > "$RECURSE_AGENT_TMPDIR/x"; echo {\\"n\\":1} > state.json',
    }),
    step("read", { path: "$RECURSE_AGENT_TMPDIR/x" }),
    (context: { messages: unknown[] }) => {
      const id = /Remote-[0-9a-f]{12}/.exec(
        JSON.stringify(context.messages),
      )![0];
      return step("artifact", { action: "state", id, set_file: "none.json" });
    },
    (context: { messages: unknown[] }) => {
      const id = /Remote-[0-9a-f]{12}/.exec(
        JSON.stringify(context.messages),
      )![0];
      return step("artifact", { action: "state", id, set_file: "state.json" });
    },
    step("env_vars", { action: "load", path: "$CHAT_DATA_DIR/vars.env" }),
    (context: { messages: unknown[] }) => {
      for (const message of context.messages as {
        role: string;
        content: { text?: string }[];
      }[])
        if (message.role === "toolResult")
          results.push(message.content.map((part) => part.text ?? "").join(""));
      return fauxAssistantMessage("done");
    },
  ]);
  await host.send("c1", "use memory", "r1");
  await until(idle(host), 30_000);
  const hint =
    'is refused: Recurse data is on the local environment; pass environment: "local"';
  expect(results[0]).toContain(`write ${hint}`);
  expect(results[1]).toContain(`read ${hint}`);
  expect(await gone(join(agentDir, "$CHAT_DATA_DIR"))).toBe(true);
  expect(await readFile(join(memory, "note.md"), "utf8")).toBe("remembered");
  expect(results[3]).toContain("remembered");
  expect(results[4]).toContain(
    "write is refused: unknown variable $HOME in path",
  );
  expect(await gone(join(agentDir, "$HOME"))).toBe(true);
  expect(results[7]).toContain(`file not found: ${join(agentDir, "gone.md")}`);
  const created = JSON.parse(results[8]!.split("<harness>")[0]!) as {
    id: string;
  };
  expect(
    await readFile(
      join(data, "artifact_repos", "c1", created.id, "index.md"),
      "utf8",
    ),
  ).toBe("# From m1\n");
  expect(results[10]).toContain("scratch");
  expect(results[11]).toContain(
    `file not found: ${join(agentDir, "none.json")}`,
  );
  expect(results[12]).toContain('{"n":1}');
  expect(results[13]).toContain('use chdir with environment: "local"');
});

test("an agent limited to another environment is refused Recurse data on the home environment", async () => {
  const { environments } = await loopbackEnvironment();
  const data = await mkdtemp(join(tmpdir(), "placement-data-"));
  const { faux, host, records } = fauxHost(data);
  cleanup.push(() => host.close());
  await connectMachines(host, environments);
  records.c1!.machine = "m1";
  records.c1!.permissions = { name: "m1-only", set: { machines: ["m1"] } };
  const results: string[] = [];
  faux.setResponses([
    step("write", {
      path: "$CHAT_DATA_DIR/memories/agents/c1/note.md",
      content: "x",
      environment: "local",
    }),
    (context: { messages: unknown[] }) => {
      for (const message of context.messages as {
        role: string;
        content: { text?: string }[];
      }[])
        if (message.role === "toolResult")
          results.push(message.content.map((part) => part.text ?? "").join(""));
      return fauxAssistantMessage("done");
    },
  ]);
  await host.send("c1", "use memory", "r1");
  await until(idle(host), 30_000);
  expect(results[0]).toContain(
    "not permitted by m1-only: environment local (yours: m1)",
  );
  expect(await gone(join(data, "memories", "agents", "c1", "note.md"))).toBe(
    true,
  );
});

test("a command whose connection is replaced or lost is stopped on the environment, never left running after it was reported ended", async () => {
  const { dataDir, environments } = await loopbackEnvironment();
  const data = await mkdtemp(join(tmpdir(), "placement-data-"));
  const { faux, host, records } = fauxHost(data);
  cleanup.push(() => host.close());
  await connectMachines(host, environments);
  records.c1!.machine = "m1";
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const started = async (file: string) => {
    await until(
      async () =>
        ((await readFile(file, "utf8").catch(() => "")) as string).trim() !==
        "",
      30_000,
    );
    return Number(await readFile(file, "utf8"));
  };
  const first = join(dataDir, "first.pid");
  const second = join(dataDir, "second.pid");
  faux.setResponses([
    step("bash", {
      command: `sleep 120 & echo $! > ${first}; wait $!; hostname`,
    }),
    fauxAssistantMessage("replaced"),
    step("bash", {
      command: `sleep 120 & echo $! > ${second}; wait $!; hostname`,
    }),
    fauxAssistantMessage("lost"),
    step("bash", { command: "true" }),
    fauxAssistantMessage("attached again"),
  ]);
  await host.send("c1", "run a long command", "r1");
  const replaced = await started(first);
  machineClient(host, "m1").connection("c1", "rmt_rotated-token-0123456789");
  await until(idle(host), 30_000);
  await until(() => !alive(replaced), 30_000);
  expect(alive(replaced)).toBe(false);
  await host.send("c1", "run another long command", "r2");
  const lost = await started(second);
  machineClient(host, "m1").connection("c1").lose("tunnel dropped");
  await until(idle(host), 30_000);
  await host.send("c1", "run a short command", "r3");
  await until(idle(host), 30_000);
  await until(() => !alive(lost), 30_000);
  expect(alive(lost)).toBe(false);
});

// Feature: #4427 programs a command leaves running on an environment stay its background shell
test("what a command on an environment leaves running in its group is kept as a background shell there until it ends or is stopped", async () => {
  const { environments } = await loopbackEnvironment();
  const data = await mkdtemp(join(tmpdir(), "placement-data-"));
  const { faux, host, records } = fauxHost(data);
  cleanup.push(() => host.close());
  await connectMachines(host, environments);
  records.c1!.machine = "m1";
  const seen: string[] = [];
  faux.setResponses(
    Array.from({ length: 30 }, () => (context: { messages: unknown[] }) => {
      const { role, content } = context.messages.at(-1) as {
        role: string;
        content: string | { text?: string }[];
      };
      const text =
        typeof content === "string"
          ? content
          : content.map((part) => part.text ?? "").join("");
      seen.push(text);
      return role === "user" && text.startsWith("RUN ")
        ? step("bash", { command: text.slice(4).split("\n")[0] })
        : fauxAssistantMessage("noted");
    }),
  );
  let runs = 0;
  const run = async (command: string) => {
    const from = seen.length;
    await host.send("c1", `RUN ${command}`, `r${runs++}`);
    await until(() => seen.length >= from + 2, 30_000);
    await until(idle(host), 30_000);
    return seen[from + 1]!;
  };
  const shells = () => host.shells("c1").items.map(({ left }) => left);

  expect(await run("true & echo nothing-left")).not.toContain("Still running");
  expect(shells()).toEqual([]);

  const kept = await run("mkfifo fifo; cat fifo & echo started; exit 3");
  expect(kept).toMatch(/^Command exited 3\.\nstarted\n/);
  expect(kept).toMatch(
    /Still running: cat \(pid \d+\) — now background shell `\w+`\. You will be notified when it ends\. Stop it with environment: "m1": `kill -- -\d+`\. Log: \S+ \(read with environment: "local"\)/,
  );
  expect(shells()).toEqual(["notify"]);
  await run("echo last words > fifo");
  await until(() => shells().length === 0, 30_000);
  await until(
    () =>
      seen.some(
        (text) =>
          text.includes("what it left running has ended") &&
          text.includes("last words"),
      ),
    30_000,
  );
  await until(idle(host), 30_000);

  const quiet = await run("sleep 600 >/dev/null 2>&1 & echo helper");
  expect(quiet).toContain("You will not be notified when it ends.");
  expect(shells()).toEqual(["quiet"]);
  await run(/`(kill -- -\d+)`/.exec(quiet)![1]!);
  await until(() => shells().length === 0, 30_000);

  const stopped = await run("sleep 600 & echo server");
  const pid = Number(/\(pid (\d+)\)/.exec(stopped)![1]);
  expect(() => process.kill(pid, 0)).not.toThrow();
  await host.stopProcesses("c1");
  await until(() => shells().length === 0, 30_000);
  await until(() => {
    try {
      process.kill(pid, 0);
      return false;
    } catch {
      return true;
    }
  }, 30_000);
});

// Regression: #4427 a report that arrived before the command's last output handed the shell over without it
test("a command on an environment that leaves something running is handed over with all its output, also when its report arrives first", async () => {
  const { environments } = await loopbackEnvironment();
  const connection = asConnection(environments.client("m1").connection("c1"));
  const request = connection.request.bind(connection);
  connection.request = (op, json, options) => {
    const onEvent = options?.onEvent;
    if (op !== "process" || !onEvent) return request(op, json, options);
    const late: Parameters<typeof onEvent>[] = [];
    let delivered = false;
    return request(op, json, {
      ...options,
      onEvent: (...event) => {
        const { kind, stream } = event[0];
        if (kind === "output" && stream !== "stderr" && !delivered)
          return void late.push(event);
        onEvent(...event);
        if (stream !== "stderr") return;
        setTimeout(() => {
          delivered = true;
          for (const held of late.splice(0)) onEvent(...held);
        }, 50);
      },
    });
  };
  const logDir = await mkdtemp(join(tmpdir(), "placement-logs-"));
  const registry = new ShellRegistry(
    { send: () => {}, error: () => {} },
    { logDir },
  );
  const shell = registry.run(
    "cat /proc/$PPID/cmdline; seq 1 9000; echo LAST; sleep 600 &",
    "foreground",
    "/",
    undefined,
    undefined,
    {
      label: "m1",
      pairing: environments.client("m1").pairing,
      connection,
      env: {},
    },
  );
  cleanup.push(() => registry.stop(shell));
  await registry.waitForExit(shell, 30_000);
  expect(shell.left).toBe("notify");
  expect((await readFile(shell.logPath, "utf8")).slice(-10)).toBe(
    "9000\nLAST\n",
  );
});
