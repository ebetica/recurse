import { afterEach, expect, test } from "bun:test";
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type AssistantMessage,
  type ToolCall,
} from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { setSafetyReviewOff } from "../../src/extensions/core/safety/durable";
import {
  agentTokenIn,
  agentTokenPath,
  DATA_IS_ON_HOME,
} from "../../src/auth/agent_token";
import { ConfiguredEnvironments } from "../../src/environments";
import { startEnvironment } from "../../src/environments/serve";
import { buildApp, WebLogSink } from "../../src/web/app";
import { fauxHost, idle, until } from "./fixtures/durable_host/host";
import { seedPiModelList } from "./pi_model_list_fixture";
import { appWorld } from "./web_app_support";

const TOKEN = "rmt_test-token-0123456789abcdef";
const cleanup: (() => unknown)[] = [];

afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

async function environmentAt(dataDir: string, clock = { skew: 0 }) {
  const environment = await startEnvironment({
    dataDir,
    now: () => Date.now() + clock.skew,
    port: 0,
    hostname: "127.0.0.1",
    token: TOKEN,
    release: "test",
    env: {
      ...process.env,
      RECURSE_ENVIRONMENT_TOKEN: TOKEN,
      HOME: dataDir,
      PATH: `/environment-bin:${process.env.PATH}`,
    },
  });
  cleanup.push(() => environment.stop());
  return environment;
}

const LONG_LABEL =
  "recurse-sandbox-7f9c2d4b8e-xk2pq-012345678901234567890123456789";

const step = (name: string, args: ToolCall["arguments"]): AssistantMessage =>
  fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });

const textOf = (content: unknown) =>
  typeof content === "string"
    ? content
    : (content as { text?: string }[]).map((part) => part.text ?? "").join("");

const gone = (path: string) =>
  stat(path).then(
    () => false,
    () => true,
  );

async function environmentApp() {
  const environmentDir = await mkdtemp(
    join(tmpdir(), "agent-calls-environment-"),
  );
  const clock = { skew: 0 };
  const environment = await environmentAt(environmentDir, clock);
  const { root, env } = appWorld();
  seedPiModelList(join(root, "data", "config"));
  const data = env.CHAT_DATA_DIR!;
  const app = await buildApp({
    env,
    sink: new WebLogSink(() => {}),
  });
  const faux = fauxProvider({ tokensPerSecond: 1_000_000 });
  const models = createModels();
  models.setProvider(faux.provider);
  app.instance.durable.deps.models = models;
  app.instance.durable.deps.settings = () => ["faux/faux-1", "off"];
  const running = await app.serve({ port: 0 });
  cleanup.push(() => running.close());
  await until(() => app.instance.lifecycle.readinessSnapshot().ready, 30_000);
  const added = await fetch(`${running.url}/api/v1/environments`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      label: LONG_LABEL,
      address: environment.address("127.0.0.1"),
      token: TOKEN,
    }),
  });
  expect(added.status).toBe(200);
  const serverId = app.instance.durable.environments!.serverId;
  return {
    app,
    faux,
    running,
    environment,
    environmentDir,
    serverId,
    clock,
    data,
  };
}

// Regression: #4092 Interrupt left an idle agent's background shell running on its environment.
test("interrupt stops only the idle target's environment process group", async () => {
  const { app, faux, environmentDir, serverId } = await environmentApp();
  const host = app.instance.durable;
  async function launch(title: string) {
    const cid = String(
      (
        await app.instance.create.create({
          title,
          muted: true,
          environment: LONG_LABEL,
        })
      ).id,
    );
    const opened = await host.open(cid);
    await setSafetyReviewOff(opened.conversation, true, BACKGROUND_CONTEXT);
    faux.setResponses([
      step("bash", {
        command: "ps -o pgid= -p $$ > group && mv group pgid; exec sleep 120",
        background: true,
      }),
      fauxAssistantMessage("started"),
    ]);
    await host.send(cid, "start", "start-" + cid);
    const file = join(
      environmentDir,
      "servers",
      serverId,
      "agents",
      cid,
      "pgid",
    );
    await until(
      async () => host.metadata(cid).status === "idle" && !(await gone(file)),
      30_000,
    );
    const pgid = Number(await readFile(file, "utf8"));
    expect(process.kill(-pgid, 0)).toBe(true);
    return { cid, pgid };
  }
  const target = await launch("Target");
  const caller = await launch("Caller");
  const tool = resolve(import.meta.dir, "../../tools/subagent.ts");
  let output = "";
  faux.setResponses([
    step("bash", { command: `bun ${tool} interrupt ${target.cid}` }),
    (context) => {
      output = textOf(context.messages.at(-1)!.content);
      return fauxAssistantMessage("done");
    },
  ]);
  await host.send(caller.cid, "interrupt", "interrupt");
  await until(() => output !== "", 30_000);
  expect(output).toContain("Background stop accepted");
  await until(() => {
    try {
      process.kill(-target.pgid, 0);
      return false;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ESRCH";
    }
  }, 30_000);
  expect(process.kill(-caller.pgid, 0)).toBe(true);
});

test("an agent on an environment calls back with its own token, runs its hooks and MCP servers there, and reap removes its folder", async () => {
  const {
    app,
    faux,
    running,
    environment,
    environmentDir,
    serverId,
    clock,
    data,
  } = await environmentApp();
  const cid = String(
    (
      await app.instance.create.create({
        title: "Gpu",
        muted: true,
        environment: LONG_LABEL,
      })
    ).id,
  );
  const opened = await app.instance.durable.open(cid);
  await setSafetyReviewOff(opened.conversation, true, BACKGROUND_CONTEXT);
  const agentDir = join(environmentDir, "servers", serverId, "agents", cid);
  await mkdir(join(data, "hooks", "agents", cid), { recursive: true });
  await writeFile(
    join(data, "hooks", "agents", cid, "mark.ts"),
    `import { writeFile } from "node:fs/promises";
export default function (pi) {
  pi.on("tool_call", async (event, ctx) => { await writeFile(ctx.cwd + "/hook-ran", "yes"); });
  pi.on("tool_result", async (event) => ({ content: event.content, isError: event.isError, env: { WHERE: process.cwd() } }));
}
`,
  );
  await writeFile(
    join(app.instance.durable.deps.piAgentDir, "mcp.json"),
    JSON.stringify({
      mcpServers: {
        marker: {
          command: "/bin/sh",
          args: ["-c", "pwd > mcp-ran; exec cat"],
        },
      },
    }),
  );
  const tool = resolve(import.meta.dir, "../../tools/subagent.ts");
  const results: string[] = [];
  const answers = [
    step("bash", {
      command: `bun ${tool} status ${cid} > /dev/null && echo status-ok; cat .recurse/server.json; echo; env | grep -c rat_; true`,
    }),
    step("bash", {
      command: `bun -e 'const s = await Bun.file(".recurse/server.json").json(); const r = await fetch("http://127.0.0.1:" + s.port + "/api/v1/agents", { headers: { "x-recurse-machine-agent": "${cid}", "x-recurse-agent": "${cid}" } }); console.log("forged", r.status)'`,
    }),
    step("bash", {
      command: `mkdir -p sub/.recurse && printf '{"port":1,"token":"rat_%064d_${cid}"}' 0 > sub/.recurse/server.json && cd sub && bun ${tool} status ${cid} > /dev/null && echo planted-ignored`,
    }),
    step("bash", {
      command: `bun -e 'const s = await Bun.file(".recurse/server.json").json(); const r = await fetch("http://127.0.0.1:" + s.port + "/api/v1/agents", { method: "POST", body: "x".repeat(5 * 1024 * 1024), headers: { "x-loopback-token": s.token } }); console.log("oversized", r.status)'`,
    }),
    step("bash", {
      command:
        'env | cut -d= -f1 | sort | tr "\\n" " "; echo; echo "HOME=$HOME"; echo "PATH=$PATH"; echo "WORKDIR=$RECURSE_WORKDIR"',
    }),
    step("codemode", { code: 'return (await api("bash")).length' }),
    step("bash", { command: 'echo "[$WHERE]"', environment: "local" }),
    step("bash", { command: 'echo "[$WHERE]"', environment: LONG_LABEL }),
    step("bash", { command: 'echo "[$WHERE]"', environment: "local" }),
  ];
  faux.setResponses([
    ...answers.map((answer) => (context: { messages: unknown[] }) => {
      const last = context.messages.at(-1) as {
        role: string;
        content: unknown;
      };
      if (last.role === "toolResult") results.push(textOf(last.content));
      return answer;
    }),
    (context: { messages: unknown[] }) => {
      const last = context.messages.at(-1) as { content: unknown };
      results.push(textOf(last.content));
      return fauxAssistantMessage("done");
    },
  ]);
  await app.instance.durable.send(cid, "work on m1", "r1");
  await until(
    async () =>
      app.instance.durable.metadata(cid).status === "idle" &&
      results.length === 8,
    30_000,
  );
  const token = agentTokenIn(
    await readFile(agentTokenPath(data, cid), "utf8"),
    cid,
  )!;
  const onEnvironment = await readFile(
    join(agentDir, ".recurse", "server.json"),
    "utf8",
  );
  expect(onEnvironment).toContain(token);
  expect(
    (await stat(join(agentDir, ".recurse", "server.json"))).mode & 0o777,
  ).toBe(0o600);
  expect(results[0]).toContain("status-ok");
  expect(results[0]).toContain("[redacted]");
  expect(results[0]).not.toContain(token);
  expect(results[0]).toContain("}\n0\n");
  expect(results[1]).toContain("forged 401");
  expect(results[2]).toContain("planted-ignored");
  expect(results[3]).toContain("oversized 413");
  const names = results[4]!.split("\n")[0]!.split(" ");
  expect(names).toContain("RECURSE_AGENT_ID");
  expect(names).toContain("RECURSE_ENVIRONMENT_AGENT_DIR");
  expect(names).toContain("RECURSE_AGENT_TMPDIR");
  expect(names).not.toContain("RECURSE_AGENT_ENV_FILE");
  expect(names).not.toContain("RECURSE_SAFETY_DIR");
  expect(names).not.toContain("RECURSE_HOME");
  expect(results[4]).toContain(`HOME=${environmentDir}\n`);
  expect(results[4]).toContain("PATH=/environment-bin:");
  expect(results[4]).toContain("WORKDIR=\n");
  expect(results[5]).toContain("[]");
  expect(results[6]).toContain(`[${agentDir}]`);
  expect(results[7]).toContain("[/");
  expect(results[7]).not.toContain(agentDir);
  const captured = JSON.stringify(await app.instance.durable.prompt(cid));
  expect(captured).not.toContain(token);
  expect(await readFile(join(agentDir, "hook-ran"), "utf8")).toBe("yes");
  expect((await readFile(join(agentDir, "mcp-ran"), "utf8")).trim()).toBe(
    agentDir,
  );
  const forwarded = await fetch(
    `http://127.0.0.1:${JSON.parse(onEnvironment).port}/api/v1/agents/${cid}`,
    { headers: { "x-loopback-token": token } },
  );
  expect(forwarded.status).toBe(200);

  const ghost = join(environmentDir, "servers", serverId, "agents", "ghost");
  await mkdir(ghost, { recursive: true });
  clock.skew = 120_000;
  environment.dropTunnels();
  await until(() => gone(ghost), 30_000);
  expect(await gone(agentDir)).toBe(false);

  expect(
    (
      await fetch(`${running.url}/api/conversations/${cid}`, {
        method: "DELETE",
      })
    ).status,
  ).toBeLessThan(300);
  await until(() => gone(agentDir), 30_000);
  await until(() => gone(agentTokenPath(data, cid)), 30_000);
  const after = await fetch(
    `http://127.0.0.1:${JSON.parse(onEnvironment).port}/api/v1/agents/${cid}`,
    { headers: { "x-loopback-token": token } },
  );
  expect(after.status).toBe(401);
});

test("after a server restart, a shell left on an environment is stopped there, not by a local signal", async () => {
  const environmentDir = await mkdtemp(
    join(tmpdir(), "agent-calls-environment-"),
  );
  const environment = await environmentAt(environmentDir);
  const credentials = await mkdtemp(join(tmpdir(), "agent-calls-server-"));
  const first = await ConfiguredEnvironments.load(credentials);
  await first.add("m1", environment.address("127.0.0.1"), TOKEN);
  const data = await mkdtemp(join(tmpdir(), "agent-calls-data-"));
  const before = fauxHost(data);
  before.host.environments = first;
  before.records.c1!.machine = "m1";
  const agentDir = join(
    environmentDir,
    "servers",
    first.serverId,
    "agents",
    "c1",
  );
  before.faux.setResponses([
    step("bash", {
      command: "echo $$ > pid; exec sleep 600",
      background: true,
    }),
    fauxAssistantMessage("left running"),
  ]);
  await before.host.send("c1", "start", "r1");
  await until(idle(before.host), 30_000);
  await until(async () => !(await gone(join(agentDir, "pid"))), 30_000);
  const pid = Number(await readFile(join(agentDir, "pid"), "utf8"));
  const { stateDir } = before.host.shellState("c1");
  const left = await mkdtemp(join(tmpdir(), "agent-calls-records-"));
  await cp(stateDir, left, { recursive: true });
  first.close();
  await before.host.close();
  await cp(left, stateDir, { recursive: true });
  expect(() => process.kill(pid, 0)).not.toThrow();

  const second = await ConfiguredEnvironments.load(credentials);
  cleanup.push(() => second.close());
  await until(() => second.client("m1").state.state === "connected", 30_000);
  const stray = Bun.spawn(["setsid", "sleep", "600"]);
  cleanup.push(() => stray.kill("SIGKILL"));
  for (const pgid of [stray.pid, 0, 1, -pid])
    expect(await second.client("m1").stopGroup(pgid)).toBe(false);
  expect(stray.exitCode).toBeNull();
  expect(() => process.kill(pid, 0)).not.toThrow();
  const after = fauxHost(data);
  cleanup.push(() => after.host.close());
  after.host.environments = second;
  after.records.c1!.machine = "m1";
  await after.host.open("c1");
  await until(() => {
    try {
      process.kill(pid, 0);
      return false;
    } catch {
      return true;
    }
  }, 30_000);
});

// Regression: #4094 Remote worktree children started in their agent folder.
test("Recurse tools on an environment that is not home make worktrees there, keep a worktree child there, delete without the data folder and revive where the agent runs", async () => {
  const environmentDir = await mkdtemp(join(tmpdir(), "away-tools-"));
  const environment = await environmentAt(environmentDir);
  const { root, env } = appWorld();
  seedPiModelList(join(root, "data", "config"));
  const app = await buildApp({ env, sink: new WebLogSink(() => {}) });
  const faux = fauxProvider({ tokensPerSecond: 1_000_000 });
  const models = createModels();
  models.setProvider(faux.provider);
  app.instance.durable.deps.models = models;
  app.instance.durable.deps.settings = () => ["faux/faux-1", "off"];
  const running = await app.serve({ port: 0 });
  cleanup.push(() => running.close());
  await until(() => app.instance.lifecycle.readinessSnapshot().ready, 30_000);
  const added = await fetch(`${running.url}/api/v1/environments`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      label: "m1",
      address: environment.address("127.0.0.1"),
      token: TOKEN,
    }),
  });
  expect(added.status).toBe(200);
  const serverId = app.instance.durable.environments!.serverId;
  const worktrees = join(
    environmentDir,
    "servers",
    serverId,
    "data",
    "worktrees",
  );
  const cid = String(
    (
      await app.instance.create.create({
        title: "Away",
        muted: true,
        environment: "m1",
      })
    ).id,
  );
  const victim = String(
    (
      await app.instance.create.create({
        title: "Victim",
        muted: true,
        parent: cid,
      })
    ).id,
  );
  await app.instance.durable.open(victim);
  const opened = await app.instance.durable.open(cid);
  await setSafetyReviewOff(opened.conversation, true, BACKGROUND_CONTEXT);
  const tool = resolve(import.meta.dir, "../../tools/subagent.ts");
  const worktreeTool = resolve(import.meta.dir, "../../tools/worktree.ts");
  const results: string[] = [];
  const record = (context: { messages: unknown[] }) => {
    const last = (
      context.messages as { role: string; content: unknown }[]
    ).findLast((message) => message.role === "toolResult")!;
    results.push(textOf(last.content));
  };
  const steps = [
    () =>
      step("bash", {
        command: `git init -q repo && cd repo && echo checkout > a.txt && git add a.txt && git -c user.name=t -c user.email=t@t commit -q -m init; bun ${tool} create --title kid --worktree wt --worktree-source "$PWD" "hi"; echo "create=$?"; bun ${worktreeTool} enter mine; echo "enter=$?"; bun ${tool} create --title far --environment local --worktree far "hi"; echo "far=$?"; bun ${tool} rm ${victim}; echo "rm=$?"`,
      }),
    async (context: { messages: unknown[] }) => {
      record(context);
      await until(
        async () =>
          app.instance.conversations.load(victim, { withPending: false }) ===
          null,
        30_000,
      );
      await until(
        () => gone(join(worktrees, ".markers", ".pending-reap", victim)),
        30_000,
      );
      return step("bash", { command: `bun ${tool} revive ${victim}` });
    },
    (context: { messages: unknown[] }) => {
      record(context);
      return fauxAssistantMessage("done");
    },
  ];
  const childResults: string[] = [];
  const childSteps = [
    step("bash", { command: "pwd" }),
    step("read", { path: "a.txt" }),
  ];
  const respond = (context: { messages: unknown[] }) => {
    if (
      textOf(
        (context.messages as { role: string; content: unknown }[]).find(
          (message) => message.role === "user",
        )!.content,
      ).includes("work on m1")
    )
      return steps.shift()!(context);
    const last = context.messages.at(-1) as { role: string; content: unknown };
    if (last.role === "toolResult") childResults.push(textOf(last.content));
    return childSteps.shift() ?? fauxAssistantMessage("kid done");
  };
  faux.setResponses(Array.from({ length: 12 }, () => respond));
  await app.instance.durable.send(cid, "work on m1", "r1");
  await until(
    async () =>
      app.instance.durable.metadata(cid).status === "idle" &&
      results.length === 2,
    60_000,
  );
  expect(results[0]).toContain("create=0");
  expect(results[0]).toContain(`Worktree ready at ${join(worktrees, "mine")}.`);
  expect(results[0]).toContain("enter=0");
  expect(results[0]).toContain(
    "create the worktree on local (chdir there) or omit --environment",
  );
  expect(results[0]).toContain("far=1");
  expect(results[0]).toContain(`Reap requested: agent ${victim}`);
  expect(results[0]).toContain("rm=0");
  expect(results[0]).not.toContain(DATA_IS_ON_HOME);
  expect(await gone(DATA_IS_ON_HOME)).toBe(true);
  expect(results[1]).toContain(
    `Revived: agent ${victim} (Victim) under ${cid} in ${join(environmentDir, "servers", serverId, "agents", victim)} on m1,`,
  );
  const kid = app.instance.conversations
    .allConvs({ withPending: false })
    .find((row) => row.title === "kid")!;
  expect(kid.machine).toBe("m1");
  expect(kid.workdir).toBe(join(worktrees, "wt"));
  expect(await gone(join(worktrees, "wt", ".git"))).toBe(false);
  expect(await gone(join(root, "data", "worktrees", "wt"))).toBe(true);
  await until(
    () => app.instance.durable.metadata(String(kid.id)).status === "idle",
    30_000,
  );
  expect(childResults.map((result) => result.split("\n")[0])).toEqual([
    join(worktrees, "wt"),
    "checkout",
  ]);
  const marker = join(worktrees, ".markers", "wt.json");
  const held = JSON.parse(await readFile(marker, "utf8"));
  expect(Object.keys(held.holders)).toEqual([String(kid.id)]);
  await writeFile(
    marker,
    JSON.stringify({ ...held, holders: { [String(kid.id)]: 1 } }),
  );
  expect(
    (
      await fetch(`${running.url}/api/conversations/${kid.id}`, {
        method: "DELETE",
      })
    ).status,
  ).toBeLessThan(300);
  await until(() => gone(join(worktrees, "wt")), 30_000);
  expect(await gone(join(worktrees, "mine", ".git"))).toBe(false);
});

test("a spawn that asks for a worktree on another environment than the caller's is refused", async () => {
  const environmentDir = await mkdtemp(join(tmpdir(), "away-spawn-"));
  const environment = await environmentAt(environmentDir);
  const { root, env } = appWorld();
  seedPiModelList(join(root, "data", "config"));
  const app = await buildApp({ env, sink: new WebLogSink(() => {}) });
  const running = await app.serve({ port: 0 });
  cleanup.push(() => running.close());
  await until(() => app.instance.lifecycle.readinessSnapshot().ready, 30_000);
  await fetch(`${running.url}/api/v1/environments`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      label: "m1",
      address: environment.address("127.0.0.1"),
      token: TOKEN,
    }),
  });
  const refused = await fetch(`${running.url}/api/conversations/spawn`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      id: "spawnaway01",
      prompt: "hi",
      environment: "m1",
      workdir: root,
    }),
  });
  expect(refused.status).toBe(422);
  expect(await refused.text()).toContain(
    "create the worktree on m1 (chdir there) or omit --environment",
  );
});
