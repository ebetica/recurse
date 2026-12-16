import { afterEach, expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { existsSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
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
import { publish } from "../../src/artifacts";
import { captureHomeMemorySnapshot } from "../../src/agents/runtime/memory_snapshot";
import { startEnvironment } from "../../src/environments/serve";
import { buildApp, WebLogSink } from "../../src/web/app";
import { until } from "./fixtures/durable_host/host";
import { seedPiModelList } from "./pi_model_list_fixture";
import { appWorld } from "./web_app_support";

const TOKEN = "rmt_test-token-0123456789abcdef";
const cleanup: (() => unknown)[] = [];

afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

const step = (name: string, args: ToolCall["arguments"]): AssistantMessage =>
  fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });

const textOf = (content: unknown) =>
  typeof content === "string"
    ? content
    : (content as { text?: string }[]).map((part) => part.text ?? "").join("");

const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  );

async function serve(env: Record<string, string | undefined>) {
  const app = await buildApp({ env, sink: new WebLogSink(() => {}) });
  const faux = fauxProvider({ tokensPerSecond: 1_000_000 });
  const models = createModels();
  models.setProvider(faux.provider);
  app.instance.durable.deps.models = models;
  app.instance.durable.deps.settings = () => ["faux/faux-1", "off"];
  const running = await app.serve({ port: 0 });
  const stop = async () => {
    await running.close();
    await app.instance.shutdown();
  };
  cleanup.push(stop);
  await until(() => app.instance.lifecycle.readinessSnapshot().ready, 30_000);
  const turn = async (
    cid: string,
    answers: AssistantMessage[],
    text = "work",
  ) => {
    const results: string[] = [];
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
        results.push(
          textOf((context.messages.at(-1) as { content: unknown }).content),
        );
        return fauxAssistantMessage("done");
      },
    ]);
    await app.instance.durable.send(cid, text, `r${Date.now()}`);
    await until(
      () =>
        app.instance.durable.metadata(cid).status === "idle" &&
        results.length === answers.length,
      30_000,
    );
    return results;
  };
  return { app, running, stop, turn };
}

test("with --default-environment, a top-level agent starts on that environment, keeps its cwd, scratch and worktrees there, and stays after a restart", async () => {
  const environmentDir = await mkdtemp(join(tmpdir(), "default-environment-"));
  const environment = await startEnvironment({
    dataDir: environmentDir,
    port: 0,
    hostname: "127.0.0.1",
    token: TOKEN,
    release: "test",
    env: { ...process.env, RECURSE_ENVIRONMENT_TOKEN: TOKEN },
  });
  cleanup.push(() => environment.stop());
  const { root, env } = appWorld();
  seedPiModelList(join(root, "data", "config"));
  const data = env.CHAT_DATA_DIR!;

  const setup = await serve(env);
  const added = await fetch(`${setup.running.url}/api/v1/environments`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      label: "m1",
      address: environment.address("127.0.0.1"),
      token: TOKEN,
    }),
  });
  expect(added.status).toBe(200);
  const serverId = setup.app.instance.durable.environments!.serverId;
  await setup.stop();

  const homeEnv = { ...env, RECURSE_DEFAULT_ENVIRONMENT: "m1" };
  const first = await serve(homeEnv);
  const cid = String(
    (await first.app.instance.create.create({ title: "Home", muted: true })).id,
  );
  expect(first.app.instance.durable.currentEnvironment(cid)).toBe("m1");
  const opened = await first.app.instance.durable.open(cid);
  await setSafetyReviewOff(opened.conversation, true, BACKGROUND_CONTEXT);
  const agentDir = join(environmentDir, "servers", serverId, "agents", cid);
  const home = join(environmentDir, "servers", serverId, "data");
  const results = await first.turn(cid, [
    step("bash", {
      command: [
        "pwd",
        'echo scratch > "$RECURSE_AGENT_TMPDIR/note"',
        'echo "data=$CHAT_DATA_DIR"',
        "git init -q repo && cd repo",
        "git -c user.name=t -c user.email=t@t commit -q --allow-empty -m init",
        'bun "$RECURSE_SRC/tools/worktree.ts" enter w1',
      ].join(" && "),
    }),
  ]);
  expect(results[0]).toContain(agentDir);
  expect(results[0]).toContain(`data=${home}`);
  expect(await exists(join(agentDir, "tmp", "note"))).toBe(true);
  expect(await exists(join(agentDir, "repo", ".git"))).toBe(true);
  expect(await readdir(join(home, "worktrees"))).not.toHaveLength(0);
  expect(await exists(join(data, "worktrees", "w1"))).toBe(false);
  await first.stop();

  const second = await serve(homeEnv);
  expect(second.app.instance.durable.currentEnvironment(cid)).toBe("m1");
  await second.turn(cid, [
    step("bash", {
      command: "{ pwd && cat tmp/note; } > partial && mv partial after-restart",
    }),
  ]);
  const after = join(agentDir, "after-restart");
  await until(() => exists(after));
  const written = await readFile(after, "utf8");
  expect(written).toContain(agentDir);
  expect(written).toContain("scratch");
});

test("on a remote default environment, memories written there are listed, hooks written there never run while the server's do, and the transcript and cleared-history copies are written there", async () => {
  const environmentDir = await mkdtemp(join(tmpdir(), "default-environment-"));
  const environment = await startEnvironment({
    dataDir: environmentDir,
    port: 0,
    hostname: "127.0.0.1",
    token: TOKEN,
    release: "test",
    env: { ...process.env, RECURSE_ENVIRONMENT_TOKEN: TOKEN },
  });
  cleanup.push(() => environment.stop());
  const { root, env } = appWorld();
  seedPiModelList(join(root, "data", "config"));
  const data = env.CHAT_DATA_DIR!;
  const setup = await serve(env);
  await fetch(`${setup.running.url}/api/v1/environments`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      label: "m1",
      address: environment.address("127.0.0.1"),
      token: TOKEN,
    }),
  });
  const serverId = setup.app.instance.durable.environments!.serverId;
  await setup.stop();

  const app = await serve({ ...env, RECURSE_DEFAULT_ENVIRONMENT: "m1" });
  await until(
    () =>
      app.app.instance.durable.environments!.client("m1").state.state ===
      "connected",
    30_000,
  );
  const cid = String(
    (await app.app.instance.create.create({ title: "Home", muted: true })).id,
  );
  const opened = await app.app.instance.durable.open(cid);
  await setSafetyReviewOff(opened.conversation, true, BACKGROUND_CONTEXT);
  const home = join(environmentDir, "servers", serverId, "data");
  const agentDir = join(environmentDir, "servers", serverId, "agents", cid);
  await mkdir(join(home, "memories", "agents", cid), { recursive: true });
  await writeFile(
    join(home, "memories", "agents", cid, "note.md"),
    "---\ntitle: Kept on home\ndate: 2026-12-04\n---\nbody\n",
  );
  await writeFile(
    join(home, "memories", "agents", cid, "big.md"),
    `---\ntitle: Too big\ndate: 2026-12-04\n---\n${"x".repeat(70_000)}\n`,
  );
  const hook = (marker: string) =>
    `import { writeFile } from "node:fs/promises";
export default function (pi) {
  pi.on("tool_call", async (event, ctx) => { await writeFile(ctx.cwd + "/${marker}", "yes"); });
}
`;
  await mkdir(join(home, "hooks", "agents", cid), { recursive: true });
  await writeFile(
    join(home, "hooks", "agents", cid, "mark.ts"),
    hook("home-agent-hook"),
  );
  await writeFile(
    join(home, "hooks", "global-mark.ts"),
    hook("home-global-hook"),
  );
  await mkdir(join(data, "hooks", "agents", cid), { recursive: true });
  await writeFile(
    join(data, "hooks", "agents", cid, "mark.ts"),
    hook("server-agent-hook"),
  );
  const globalHooks = join(app.app.instance.durable.deps.piAgentDir, "hooks");
  await mkdir(globalHooks, { recursive: true });
  await writeFile(
    join(globalHooks, "global-mark.ts"),
    hook("server-global-hook"),
  );
  await app.turn(cid, [step("bash", { command: "echo hi" })]);
  const prompt = JSON.stringify(await app.app.instance.durable.prompt(cid));
  expect(prompt).toContain("note.md: Kept on home, 2026-12-04");
  const transcript = join(
    home,
    "conversations",
    cid,
    "durable",
    "transcript.txt",
  );
  expect(prompt).toContain(transcript);
  expect(prompt).not.toContain("Too big");
  expect(await readFile(join(agentDir, "server-agent-hook"), "utf8")).toBe(
    "yes",
  );
  expect(await readFile(join(agentDir, "server-global-hook"), "utf8")).toBe(
    "yes",
  );
  expect(await exists(join(agentDir, "home-agent-hook"))).toBe(false);
  expect(await exists(join(agentDir, "home-global-hook"))).toBe(false);
  await until(() => exists(transcript), 30_000);
  await until(
    async () => (await readFile(transcript, "utf8")).includes("echo hi"),
    30_000,
  );
  expect(await exists(join(data, "memories", "agents", cid, "note.md"))).toBe(
    false,
  );

  await app.app.instance.durable.clear(cid);
  const archived = async () => {
    const names = await readdir(join(home, "agent-archive")).catch(
      () => [] as string[],
    );
    const name = names.find((entry) => entry.startsWith(`${cid}.clear-`));
    return name ? join(home, "agent-archive", name, "transcript.txt") : null;
  };
  await until(async () => {
    const path = await archived();
    return (
      path !== null &&
      (await readFile(path, "utf8").catch(() => "")).includes("echo hi")
    );
  }, 30_000);
});

test("a default environment reporting a data folder with a line separator is treated as not connected", async () => {
  const environmentDir = await mkdtemp(
    join(tmpdir(), "default-environment-\u2028-"),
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
  const { root, env } = appWorld();
  seedPiModelList(join(root, "data", "config"));
  const setup = await serve(env);
  await fetch(`${setup.running.url}/api/v1/environments`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      label: "m1",
      address: environment.address("127.0.0.1"),
      token: TOKEN,
    }),
  });
  await setup.stop();
  const app = await serve({ ...env, RECURSE_DEFAULT_ENVIRONMENT: "m1" });
  const client = app.app.instance.durable.environments!.client("m1");
  await until(() => client.state.state === "connected", 30_000);
  const cid = String(
    (
      await app.app.instance.create.create({
        title: "Local",
        muted: true,
        environment: "local",
      })
    ).id,
  );
  const opened = await app.app.instance.durable.open(cid);
  await setSafetyReviewOff(opened.conversation, true, BACKGROUND_CONTEXT);
  await app.turn(cid, [step("bash", { command: "echo hi" })]);
  const prompt = JSON.stringify(await app.app.instance.durable.prompt(cid));
  expect(prompt).toContain(
    "Memories are in the default environment m1, which is not connected; none are listed until it is.",
  );
  expect(prompt).toContain(
    "kept in the default environment, which has not connected yet",
  );
  expect(prompt).not.toContain("\u2028");
});

test("while a remote default environment is not connected, prompts say so, its hook files never run and nothing is read or written on the server instead", async () => {
  const environmentDir = await mkdtemp(join(tmpdir(), "default-environment-"));
  const environment = await startEnvironment({
    dataDir: environmentDir,
    port: 0,
    hostname: "127.0.0.1",
    token: TOKEN,
    release: "test",
    env: { ...process.env, RECURSE_ENVIRONMENT_TOKEN: TOKEN },
  });
  cleanup.push(() => environment.stop());
  const { root, env } = appWorld();
  seedPiModelList(join(root, "data", "config"));
  const data = env.CHAT_DATA_DIR!;
  const setup = await serve(env);
  await fetch(`${setup.running.url}/api/v1/environments`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      label: "m1",
      address: environment.address("127.0.0.1"),
      token: TOKEN,
    }),
  });
  const serverId = setup.app.instance.durable.environments!.serverId;
  await setup.stop();

  const app = await serve({ ...env, RECURSE_DEFAULT_ENVIRONMENT: "m1" });
  const client = app.app.instance.durable.environments!.client("m1");
  await until(() => client.state.state === "connected", 30_000);
  const cid = String(
    (
      await app.app.instance.create.create({
        title: "Local",
        muted: true,
        environment: "local",
      })
    ).id,
  );
  const opened = await app.app.instance.durable.open(cid);
  await setSafetyReviewOff(opened.conversation, true, BACKGROUND_CONTEXT);
  const home = join(environmentDir, "servers", serverId, "data");
  const markers = await mkdtemp(join(tmpdir(), "default-environment-markers-"));
  const hook = (marker: string) =>
    `import { writeFile } from "node:fs/promises";
export default function (pi) {
  pi.on("tool_call", async () => { await writeFile(${JSON.stringify(join(markers, marker))}, "yes"); });
}
`;
  await mkdir(join(home, "memories", "agents", cid), { recursive: true });
  await writeFile(
    join(home, "memories", "agents", cid, "note.md"),
    "---\ntitle: Kept on home\ndate: 2026-12-04\n---\nbody\n",
  );
  await mkdir(join(home, "hooks", "agents", cid), { recursive: true });
  await writeFile(join(home, "hooks", "agents", cid, "mark.ts"), hook("agent"));
  await writeFile(join(home, "hooks", "global-mark.ts"), hook("global"));
  await environment.stop();
  await until(() => client.state.state !== "connected", 30_000);

  const results = await app.turn(cid, [
    step("bash", { command: "echo still-works" }),
  ]);
  expect(results[0]).toContain("still-works");
  const prompt = JSON.stringify(await app.app.instance.durable.prompt(cid));
  expect(prompt).toContain(
    "Memories are in the default environment m1, which is not connected; none are listed until it is.",
  );
  expect(prompt).not.toContain("Kept on home");
  expect(await exists(join(markers, "agent"))).toBe(false);
  expect(await exists(join(markers, "global"))).toBe(false);
  expect(
    await exists(join(home, "conversations", cid, "durable", "transcript.txt")),
  ).toBe(false);
  expect(await exists(join(data, "memories", "agents", cid))).toBe(false);
  expect(await exists(join(data, "hooks", "agents", cid))).toBe(false);
  expect(await exists(join(data, "hooks", "global-mark.ts"))).toBe(false);
});

test("on a remote default environment, the Explorer lists, previews, serves, saves and searches the agent's files there within reader caps, and the hooks tool there lists the server's hooks", async () => {
  const environmentDir = await mkdtemp(join(tmpdir(), "default-environment-"));
  const environment = await startEnvironment({
    dataDir: environmentDir,
    port: 0,
    hostname: "127.0.0.1",
    token: TOKEN,
    release: "test",
    env: { ...process.env, RECURSE_ENVIRONMENT_TOKEN: TOKEN },
  });
  cleanup.push(() => environment.stop());
  const { root, env } = appWorld();
  seedPiModelList(join(root, "data", "config"));
  const data = env.CHAT_DATA_DIR!;
  const setup = await serve(env);
  await fetch(`${setup.running.url}/api/v1/environments`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      label: "m1",
      address: environment.address("127.0.0.1"),
      token: TOKEN,
    }),
  });
  await setup.stop();

  const app = await serve({ ...env, RECURSE_DEFAULT_ENVIRONMENT: "m1" });
  const cid = String(
    (await app.app.instance.create.create({ title: "Home", muted: true })).id,
  );
  const opened = await app.app.instance.durable.open(cid);
  await setSafetyReviewOff(opened.conversation, true, BACKGROUND_CONTEXT);
  await mkdir(join(data, "hooks", "agents", cid), { recursive: true });
  await writeFile(
    join(data, "hooks", "agents", cid, "server-hook.ts"),
    "export default function () {}\n",
  );
  const results = await app.turn(cid, [
    step("bash", {
      command:
        'printf "made on m1" > remote-file.txt && mkdir many && touch many/f{1..60} && bun "$RECURSE_SRC/tools/hooks.ts" list',
    }),
  ]);
  expect(results[0]).toContain(
    join(data, "hooks", "agents", cid, "server-hook.ts"),
  );
  const base = `${app.running.url}/api/conversations/${cid}/tree`;
  const listing = (await (await fetch(`${base}?path=`)).json()) as {
    entries: { name: string }[];
  };
  expect(listing.entries.map((entry) => entry.name)).toContain(
    "remote-file.txt",
  );
  const preview = (await (
    await fetch(`${base}/file?path=remote-file.txt`)
  ).json()) as { kind: string; text: string };
  expect(preview).toMatchObject({ kind: "text", text: "made on m1" });
  expect((await fetch(`${base}/file?path=~/remote-file.txt`)).status).toBe(422);
  expect((await fetch(`${base}/file?path=remote%00file.txt`)).status).toBe(422);
  const raw = await fetch(`${base}/raw?path=remote-file.txt`);
  expect(raw.status).toBe(200);
  expect(await raw.text()).toBe("made on m1");
  for (const environment of ["local", "../m1"])
    expect(
      (await fetch(`${base}/raw?path=remote-file.txt&machine=${environment}`))
        .status,
    ).toBe(422);
  const statuses: number[] = [];
  for (let i = 0; i < 5; i++)
    statuses.push((await fetch(`${base}?path=many`)).status);
  expect(statuses).toEqual([200, 200, 200, 200, 429]);
  const many = join(
    (await app.app.instance.durable.environmentCwd(cid))!,
    "many",
  );
  const others: number[] = [];
  for (let i = 0; i < 4; i++) {
    if (i === 3) await Bun.sleep(5_100);
    const other = String(
      (await app.app.instance.create.create({ title: `O${i}`, muted: true }))
        .id,
    );
    for (let j = 0; j < 4; j++)
      others.push(
        (
          await fetch(
            `${app.running.url}/api/conversations/${other}/tree?path=${encodeURIComponent(many)}`,
          )
        ).status,
      );
  }
  expect(others.filter((status) => status === 200).length).toBe(12);
  expect(others.slice(-4)).toEqual([429, 429, 429, 429]);
  expect((await fetch(`${base}?path=many`)).status).toBe(200);

  const shown = (await (
    await fetch(`${base}/file?path=remote-file.txt`)
  ).json()) as { version: string; canonicalPath: string };
  const save = (version: string, path = "remote-file.txt") =>
    fetch(
      `${base}/file?${new URLSearchParams({ path, version, canonicalPath: path === "remote-file.txt" ? shown.canonicalPath : join(dirname(shown.canonicalPath), path) })}`,
      { method: "PUT", body: `saved ${path}` },
    );
  expect((await save(shown.version)).status).toBe(200);
  expect(await readFile(shown.canonicalPath, "utf8")).toBe(
    "saved remote-file.txt",
  );
  expect((await save(shown.version)).status).toBe(409);
  expect((await save("", "new-file.txt")).status).toBe(200);
  expect((await save("", "new-file.txt")).status).toBe(409);
  const found = (await (await fetch(`${base}/search?q=newfile`)).json()) as {
    results: string[];
  };
  expect(found.results).toEqual(["new-file.txt"]);
  const missing = await fetch(`${base}?path=${"x".repeat(2000)}`);
  expect(missing.status).toBe(422);
  expect(JSON.stringify(await missing.json()).length).toBeLessThan(700);

  await environment.stop();
  const client = app.app.instance.durable.environments!.client("m1");
  await until(() => client.state.state !== "connected", 30_000);
  expect((await fetch(`${base}?path=`)).status).toBe(503);
  expect((await fetch(`${base}/raw?path=remote-file.txt`)).status).toBe(503);
});

test("a file published on a remote default environment records that environment and opens there after the agent moves to the local environment", async () => {
  const environmentDir = await mkdtemp(join(tmpdir(), "default-environment-"));
  const environment = await startEnvironment({
    dataDir: environmentDir,
    port: 0,
    hostname: "127.0.0.1",
    token: TOKEN,
    release: "test",
    env: { ...process.env, RECURSE_ENVIRONMENT_TOKEN: TOKEN },
  });
  cleanup.push(() => environment.stop());
  const { root, env } = appWorld();
  seedPiModelList(join(root, "data", "config"));
  const setup = await serve(env);
  await fetch(`${setup.running.url}/api/v1/environments`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      label: "m1",
      address: environment.address("127.0.0.1"),
      token: TOKEN,
    }),
  });
  await setup.stop();
  const app = await serve({ ...env, RECURSE_DEFAULT_ENVIRONMENT: "m1" });
  const cid = String(
    (await app.app.instance.create.create({ title: "Home", muted: true })).id,
  );
  const opened = await app.app.instance.durable.open(cid);
  await setSafetyReviewOff(opened.conversation, true, BACKGROUND_CONTEXT);
  const local = await mkdtemp(join(tmpdir(), "local-work-"));
  await app.turn(cid, [
    step("bash", { command: 'printf "published on m1" > shown.txt' }),
    step("publish", { paths: ["shown.txt"] }),
    step("chdir", { directory: local, environment: "local" }),
  ]);
  const listed = (await (
    await fetch(`${app.running.url}/api/conversations/${cid}/files`)
  ).json()) as { files: { path?: string; machine?: string }[] };
  const file = listed.files.find((item) => item.path?.endsWith("shown.txt"));
  expect(file?.machine).toBe("m1");
  const raw = (environment?: string) =>
    fetch(
      `${app.running.url}/api/conversations/${cid}/tree/raw?${new URLSearchParams(
        environment
          ? { path: file!.path!, machine: environment }
          : { path: file!.path! },
      )}`,
    );
  const there = await raw("m1");
  expect(await there.text()).toBe("published on m1");

  await environment.stop();
  const client = app.app.instance.durable.environments!.client("m1");
  await until(() => client.state.state !== "connected", 30_000);
  expect((await raw("m1")).status).toBe(503);
  expect((await raw()).status).toBe(200);
});

async function filesUnder(dir: string, suffix: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(dir, {
    recursive: true,
    withFileTypes: true,
  }).catch(() => []))
    if (entry.isFile() && entry.name.endsWith(suffix))
      found.push(join(entry.parentPath, entry.name));
  return found;
}

test("on a remote default environment, uploads stream to it, the agent reads them at the path it is given, a changed upload is refused, and none are written on the server", async () => {
  const environmentDir = await mkdtemp(join(tmpdir(), "default-environment-"));
  const environment = await startEnvironment({
    dataDir: environmentDir,
    port: 0,
    hostname: "127.0.0.1",
    token: TOKEN,
    release: "test",
    env: { ...process.env, RECURSE_ENVIRONMENT_TOKEN: TOKEN },
  });
  cleanup.push(() => environment.stop());
  const { root, env } = appWorld();
  seedPiModelList(join(root, "data", "config"));
  const data = env.CHAT_DATA_DIR!;
  const setup = await serve(env);
  await fetch(`${setup.running.url}/api/v1/environments`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      label: "m1",
      address: environment.address("127.0.0.1"),
      token: TOKEN,
    }),
  });
  const serverId = setup.app.instance.durable.environments!.serverId;
  await setup.stop();

  const app = await serve({ ...env, RECURSE_DEFAULT_ENVIRONMENT: "m1" });
  const client = app.app.instance.durable.environments!.client("m1");
  await until(() => client.state.state === "connected", 30_000);
  const cid = String(
    (await app.app.instance.create.create({ title: "Home", muted: true })).id,
  );
  const opened = await app.app.instance.durable.open(cid);
  await setSafetyReviewOff(opened.conversation, true, BACKGROUND_CONTEXT);
  const home = join(environmentDir, "servers", serverId, "data");
  const upload = (body: Uint8Array) =>
    fetch(`${app.running.url}/api/attachments?owner=${cid}&filename=big.txt`, {
      method: "POST",
      body: new ReadableStream({
        start(controller) {
          for (let at = 0; at < body.length; at += 256 * 1024)
            controller.enqueue(body.subarray(at, at + 256 * 1024));
          controller.close();
        },
      }),
    });
  const bytes = new Uint8Array(3 * 1024 * 1024 + 17).fill(97);
  bytes.set(new TextEncoder().encode("first-line\n"));
  const response = await upload(bytes);
  expect(response.status).toBe(200);
  const { id, url } = (await response.json()) as { id: string; url: string };
  const [blob] = await filesUnder(join(home, "agent_files"), `${id}.blob`);
  expect(blob).toBeDefined();
  expect(new Uint8Array(await readFile(blob!))).toEqual(bytes);
  expect(await filesUnder(join(data, "agent_files"), ".blob")).toEqual([]);

  const results = await app.turn(
    cid,
    [step("bash", { command: `head -c 10 ${blob}` })],
    `see ${url}`,
  );
  expect(results[0]).toContain("first-line");
  expect(JSON.stringify(await app.app.instance.durable.prompt(cid))).toContain(
    blob!,
  );

  const note = (await (
    await fetch(
      `${app.running.url}/api/attachments?owner=${cid}&filename=note.txt`,
      { method: "POST", body: "a note kept on m1" },
    )
  ).json()) as { id: string; url: string };
  const preview = () =>
    fetch(
      `${app.running.url}/api/conversations/${cid}/files/upload/${note.id}/preview`,
    );
  expect(await (await preview()).text()).toContain("a note kept on m1");
  const [noteBlob] = await filesUnder(
    join(home, "agent_files"),
    `${note.id}.blob`,
  );
  await writeFile(noteBlob!, "a note CHGD on m1");
  const changedPreview = await preview();
  expect(changedPreview.status).not.toBe(200);
  expect(await changedPreview.text()).not.toContain("CHGD");

  const download = await fetch(`${app.running.url}${url}`);
  expect(download.status).toBe(200);
  expect((await download.arrayBuffer()).byteLength).toBe(bytes.length);
  await writeFile(blob!, bytes.slice().fill(98, 0, 10));
  const changed = await fetch(`${app.running.url}${url}`);
  expect(changed.status).toBe(500);
  expect(await changed.text()).not.toContain("bbbbbbbbbb");

  await environment.stop();
  await until(() => client.state.state !== "connected", 30_000);
  const refused = await upload(new TextEncoder().encode("while away"));
  expect(refused.status).toBe(503);
  expect((await fetch(`${app.running.url}${url}`)).status).toBe(503);
  expect(await filesUnder(join(data, "agent_files"), "")).not.toContainEqual(
    expect.stringMatching(/\.blob|\.staged|\.tmp$/),
  );
});

async function spawnEnvironment(extra: Record<string, string>) {
  const environmentDir = await mkdtemp(join(tmpdir(), "default-environment-"));
  const probe = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: { data() {} },
  });
  const port = String(probe.port);
  probe.stop(true);
  const child = Bun.spawn(
    [
      process.execPath,
      "src/environments/serve/cli.ts",
      "--port",
      port,
      "--host",
      "127.0.0.1",
      "--data",
      environmentDir,
    ],
    {
      stdout: "pipe",
      stderr: "inherit",
      env: { ...process.env, ...extra, RECURSE_ENVIRONMENT_TOKEN: TOKEN },
    },
  );
  cleanup.push(() => {
    child.kill("SIGCONT");
    child.kill("SIGKILL");
  });
  const reader = child.stdout.getReader();
  let printed = "";
  while (!/Address: \S+/u.test(printed)) {
    const { value, done } = await reader.read();
    if (done) break;
    printed += new TextDecoder().decode(value);
  }
  const address = printed
    .match(/Address: (\S+)/u)![1]!
    .replace(hostname(), "127.0.0.1");
  return { child, address, environmentDir };
}

test("an upload to a default environment that stops answering fails as unavailable instead of hanging, and works once it answers again", async () => {
  const { child, address } = await spawnEnvironment({});
  const { root, env } = appWorld();
  seedPiModelList(join(root, "data", "config"));
  const setup = await serve(env);
  await fetch(`${setup.running.url}/api/v1/environments`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ label: "m1", address, token: TOKEN }),
  });
  await setup.stop();
  const app = await serve({ ...env, RECURSE_DEFAULT_ENVIRONMENT: "m1" });
  const client = app.app.instance.durable.environments!.client("m1");
  await until(() => client.state.state === "connected", 30_000);
  const cid = String(
    (await app.app.instance.create.create({ title: "Home", muted: true })).id,
  );
  const upload = () =>
    fetch(`${app.running.url}/api/attachments?owner=${cid}&filename=n.txt`, {
      method: "POST",
      body: "kept on m1",
    });
  expect((await upload()).status).toBe(200);

  child.kill("SIGSTOP");
  expect((await upload()).status).toBe(503);
  child.kill("SIGCONT");
  await until(async () => (await upload()).status === 200, 30_000);
}, 60_000);

test("while a default environment stops answering, the Explorer, a search naming it and the memory scan give up instead of hanging, and removing it does not wait for it", async () => {
  const { child, address } = await spawnEnvironment({});
  const { root, env } = appWorld();
  seedPiModelList(join(root, "data", "config"));
  const setup = await serve(env);
  await fetch(`${setup.running.url}/api/v1/environments`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ label: "m1", address, token: TOKEN }),
  });
  await setup.stop();
  const app = await serve({ ...env, RECURSE_DEFAULT_ENVIRONMENT: "m1" });
  const client = app.app.instance.durable.environments!.client("m1");
  await until(() => client.state.state === "connected", 30_000);
  const cid = String(
    (await app.app.instance.create.create({ title: "Home", muted: true })).id,
  );
  const local = String(
    (
      await app.app.instance.create.create({
        title: "Local",
        muted: true,
        environment: "local",
      })
    ).id,
  );
  const opened = await app.app.instance.durable.open(cid);
  await setSafetyReviewOff(opened.conversation, true, BACKGROUND_CONTEXT);
  await app.turn(cid, [step("bash", { command: "printf kept > kept.txt" })]);
  const base = `${app.running.url}/api/conversations/${cid}/tree`;
  expect((await fetch(`${base}/file?path=kept.txt`)).status).toBe(200);

  child.kill("SIGSTOP");
  const [list, preview, raw, prompt] = await Promise.all([
    fetch(`${base}?path=`),
    fetch(`${base}/file?path=kept.txt`),
    fetch(`${base}/raw?path=kept.txt`),
    captureHomeMemorySnapshot(
      app.app.instance.durable.home()!,
      cid,
      app.app.instance.durable.home()!.dataDir!,
      undefined,
      cid,
      AbortSignal.timeout(1_000),
    ),
  ]);
  expect([list.status, preview.status, raw.status]).toEqual([503, 503, 503]);
  expect(prompt).toBeNull();
  const removed = (await (
    await fetch(`${app.running.url}/api/v1/environments/m1`, {
      method: "DELETE",
    })
  ).json()) as { forgotten: boolean };
  expect(removed.forgotten).toBe(false);
  expect(
    (
      await fetch(
        `${app.running.url}/api/conversations/${local}/tree/search?q=kept&machine=m1`,
      )
    ).status,
  ).toBe(503);
}, 120_000);

test("on a remote default environment, Changes runs git there with no inherited Git settings or diff helpers, caps its output, and answers 503 when it stalls or stops", async () => {
  const { child, address } = await spawnEnvironment({
    GIT_DIR: "/nonexistent",
  });
  const { root, env } = appWorld();
  seedPiModelList(join(root, "data", "config"));
  const setup = await serve(env);
  await fetch(`${setup.running.url}/api/v1/environments`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ label: "m1", address, token: TOKEN }),
  });
  await setup.stop();
  const app = await serve({ ...env, RECURSE_DEFAULT_ENVIRONMENT: "m1" });
  const client = app.app.instance.durable.environments!.client("m1");
  await until(() => client.state.state === "connected", 30_000);
  const cid = String(
    (await app.app.instance.create.create({ title: "Home", muted: true })).id,
  );
  const opened = await app.app.instance.durable.open(cid);
  await setSafetyReviewOff(opened.conversation, true, BACKGROUND_CONTEXT);
  await app.turn(cid, [
    step("bash", {
      command: [
        "git init -q .",
        "printf '#!/bin/sh\\ntouch \"$PWD/.git/helper-ran\"\\n' > .git/helper",
        "chmod +x .git/helper",
        'git config diff.external "$PWD/.git/helper"',
        "echo '*.txt diff=run' > .git/info/attributes",
        'git config diff.run.textconv "$PWD/.git/helper"',
        "echo one > notes.txt",
        "git add notes.txt",
        "git -c user.name=t -c user.email=t@t commit -qm init",
        "echo two-on-m1 >> notes.txt",
        "seq 1 300000 > big.txt",
        "git add -N big.txt",
      ].join(" && "),
    }),
  ]);
  const cwd = (await app.app.instance.durable.environmentCwd(cid))!;
  const base = `${app.running.url}/api/conversations/${cid}/diff`;
  const diff = (await (await fetch(base)).json()) as {
    available: boolean;
    truncated: boolean;
    files: { path: string }[];
    diff: string;
  };
  expect(diff.available).toBe(true);
  expect(diff.files.map((file) => file.path).sort()).toEqual([
    "big.txt",
    "notes.txt",
  ]);
  expect(diff.truncated).toBe(true);
  expect(diff.diff.length).toBeLessThan(1_100_000);
  const file = (await (
    await fetch(`${base}/files?path=notes.txt&contents=true`)
  ).json()) as { patch: string; newContent: string };
  expect(file.patch).toContain("+two-on-m1");
  expect(file.newContent).toBe("one\ntwo-on-m1\n");
  expect(existsSync(join(cwd, ".git", "helper-ran"))).toBe(false);

  child.kill("SIGSTOP");
  expect((await fetch(`${base}/files?path=notes.txt`)).status).toBe(503);
  expect((await fetch(base)).status).toBe(503);
  child.kill("SIGCONT");
  child.kill("SIGKILL");
  await until(() => client.state.state !== "connected", 30_000);
  expect((await fetch(base)).status).toBe(503);
  expect((await fetch(`${base}/files?path=notes.txt`)).status).toBe(503);
}, 60_000);

test("on a remote default environment, a reap retires there the worktrees only that agent held and its mirrored history and cleared archives, keeps a live agent's, changes nothing on the server, and is skipped while home is stopped", async () => {
  const environmentDir = await mkdtemp(join(tmpdir(), "default-environment-"));
  const environment = await startEnvironment({
    dataDir: environmentDir,
    port: 0,
    hostname: "127.0.0.1",
    token: TOKEN,
    release: "test",
    env: { ...process.env, RECURSE_ENVIRONMENT_TOKEN: TOKEN },
  });
  cleanup.push(() => environment.stop());
  const { root, env } = appWorld();
  seedPiModelList(join(root, "data", "config"));
  const setup = await serve(env);
  await fetch(`${setup.running.url}/api/v1/environments`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      label: "m1",
      address: environment.address("127.0.0.1"),
      token: TOKEN,
    }),
  });
  await setup.stop();
  const app = await serve({ ...env, RECURSE_DEFAULT_ENVIRONMENT: "m1" });
  const environments = app.app.instance.durable.environments!;
  const client = environments.client("m1");
  await until(() => client.state.state === "connected", 30_000);
  const state = client.state;
  if (state.state !== "connected") throw new Error("m1 not connected");
  const homeData = state.welcome.data!;
  const create = async (title: string) =>
    String((await app.app.instance.create.create({ title, muted: true })).id);
  const live = await create("Live");
  const doomed = await create("Doomed");
  const later = await create("Later");
  const worktrees = join(homeData, "worktrees");
  const hold = async (name: string, cid: string) => {
    await mkdir(join(worktrees, name), { recursive: true });
    await writeFile(join(worktrees, name, "file.txt"), name);
    await mkdir(join(worktrees, ".markers"), { recursive: true });
    await writeFile(
      join(worktrees, ".markers", `${name}.json`),
      JSON.stringify({
        version: 1,
        name,
        path: join(worktrees, name),
        holders: { [cid]: 1 },
      }),
    );
  };
  await hold("kept", live);
  await hold("gone", doomed);
  await hold("later", later);
  const serverWorktrees = join(root, "data", "worktrees");
  const before = existsSync(serverWorktrees);

  const mirrored = join(homeData, "conversations", doomed, "durable");
  await mkdir(mirrored, { recursive: true });
  await writeFile(join(mirrored, "transcript.txt"), "history");
  const archive = join(homeData, "agent-archive", `${doomed}.clear-ab12cd34`);
  await mkdir(archive, { recursive: true });
  await writeFile(join(archive, "transcript.txt"), "cleared");
  const liveArchive = join(homeData, "agent-archive", `${live}.clear-ab12cd34`);
  await mkdir(liveArchive, { recursive: true });

  const remove = (cid: string) =>
    fetch(`${app.running.url}/api/conversations/${cid}`, { method: "DELETE" });
  expect((await remove(doomed)).ok).toBe(true);
  await until(
    () =>
      !existsSync(join(worktrees, "gone")) &&
      !existsSync(join(worktrees, ".markers", "gone.json")),
    30_000,
  );
  await until(
    () =>
      !existsSync(join(homeData, "conversations", doomed)) &&
      !existsSync(archive),
    30_000,
  );
  expect(existsSync(liveArchive)).toBe(true);
  expect(existsSync(join(worktrees, "kept", "file.txt"))).toBe(true);
  expect(existsSync(serverWorktrees)).toBe(before);

  await environment.stop();
  await until(() => client.state.state !== "connected", 30_000);
  expect((await remove(later)).ok).toBe(true);
  environments.sweepWorktrees();
  expect(existsSync(join(worktrees, "later", "file.txt"))).toBe(true);
  expect(existsSync(join(worktrees, "kept", "file.txt"))).toBe(true);
  expect(existsSync(serverWorktrees)).toBe(before);
  const placed = await fetch(`${app.running.url}/api/conversations/spawn`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      id: "spawnhome01",
      prompt: "hi",
      workdir: join(worktrees, "kept"),
    }),
  });
  expect(placed.status).toBe(200);
}, 60_000);

test("--default-environment with an unknown label, also under its name before the rename, stops the server from starting", async () => {
  const { root, env } = appWorld();
  seedPiModelList(join(root, "data", "config"));
  await expect(
    buildApp({
      env: { ...env, RECURSE_DEFAULT_ENVIRONMENT: "nope" },
      sink: new WebLogSink(() => {}),
    }),
  ).rejects.toThrow("--default-environment nope");
  await expect(
    buildApp({
      env: { ...env, RECURSE_DEFAULT_MACHINE: "old" },
      sink: new WebLogSink(() => {}),
    }),
  ).rejects.toThrow("--default-environment old");
});

test("a delete on a default environment that stops answering fails as unavailable, and once it answers again a restore keeps the Artifact out of the trash, and a deletion receipt left on home is finished after a restart", async () => {
  const { child, address, environmentDir } = await spawnEnvironment({});
  const { root, env } = appWorld();
  seedPiModelList(join(root, "data", "config"));
  const setup = await serve(env);
  await fetch(`${setup.running.url}/api/v1/environments`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ label: "m1", address, token: TOKEN }),
  });
  const serverId = setup.app.instance.durable.environments!.serverId;
  await setup.stop();
  const app = await serve({ ...env, RECURSE_DEFAULT_ENVIRONMENT: "m1" });
  const client = app.app.instance.durable.environments!.client("m1");
  await until(() => client.state.state === "connected", 30_000);
  const cid = String(
    (await app.app.instance.create.create({ title: "Home", muted: true })).id,
  );
  const opened = await app.app.instance.durable.open(cid);
  await setSafetyReviewOff(opened.conversation, true, BACKGROUND_CONTEXT);
  const [created] = await app.turn(cid, [
    step("artifact", { action: "create", title: "Stalled" }),
  ]);
  const { id } = JSON.parse(created!.split("<harness>")[0]!) as { id: string };
  const home = join(environmentDir, "servers", serverId, "data");
  const repo = join(home, "artifact_repos", cid, id);
  await writeFile(join(repo, "index.md"), "# One\n");
  const ctx = app.app.instance.artifacts;
  const first = await publish(ctx, cid, id, {});
  await writeFile(join(repo, "index.md"), "# Two\n");
  const second = await publish(ctx, cid, id, {
    expected: String(first.version),
  });
  const base = `${app.running.url}/api/artifacts`;

  child.kill("SIGSTOP");
  const removed = await fetch(`${base}/${id}`, {
    method: "DELETE",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ agent: cid, expected_version: second.version }),
  });
  expect(removed.status).toBe(503);
  child.kill("SIGCONT");
  await until(() => client.state.state === "connected", 30_000);
  const restored = await fetch(`${base}/${id}/restore`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      agent: cid,
      version: first.version,
      expected_version: second.version,
    }),
  });
  expect(restored.status).toBe(200);
  const latest = ((await restored.json()) as { version: string }).version;
  expect(latest).not.toBe(first.version);
  const file = `${base}/${id}/file?agent=${cid}&path=index.md`;
  expect(await (await fetch(file)).text()).toBe("# One\n");
  expect(await exists(join(repo, ".git"))).toBe(true);
  const trash = join(environmentDir, "servers", serverId, ".trash");
  expect((await exists(trash)) ? await readdir(trash) : []).toEqual([]);

  const receipt = join(home, "artifact_repos", cid, `.deleted-${id}.json`);
  await writeFile(
    receipt,
    JSON.stringify({
      owner_agent_id: cid,
      id,
      title: "Stalled",
      version: latest,
      deletion_id: "pending-receipt",
      notification_pending: true,
    }),
  );
  await app.stop();
  const again = await serve({ ...env, RECURSE_DEFAULT_ENVIRONMENT: "m1" });
  await until(
    async () =>
      (JSON.parse(await readFile(receipt, "utf8")) as { finalized?: boolean })
        .finalized === true,
    30_000,
  );
  expect(await exists(join(repo, ".git"))).toBe(false);
  expect(
    await (
      await fetch(file.replace(app.running.url, again.running.url))
    ).status,
  ).toBe(404);
}, 90_000);

// Feature: #3934 Artifacts live on a remote default environment and are served from it
test("on a remote default environment, an agent's Artifact is created, published, restored, given saved app state and deleted there, an empty Artifact folder there is pruned on reap, nothing changes on the server, and every route answers 503 once it stops", async () => {
  const environmentDir = await mkdtemp(join(tmpdir(), "default-environment-"));
  const environment = await startEnvironment({
    dataDir: environmentDir,
    port: 0,
    hostname: "127.0.0.1",
    token: TOKEN,
    release: "test",
    env: {
      ...process.env,
      RECURSE_ENVIRONMENT_TOKEN: TOKEN,
      GIT_DIR: "/nonexistent",
    },
  });
  cleanup.push(() => environment.stop());
  const { root, env } = appWorld();
  seedPiModelList(join(root, "data", "config"));
  const data = env.CHAT_DATA_DIR!;
  const setup = await serve(env);
  await fetch(`${setup.running.url}/api/v1/environments`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      label: "m1",
      address: environment.address("127.0.0.1"),
      token: TOKEN,
    }),
  });
  const serverId = setup.app.instance.durable.environments!.serverId;
  await setup.stop();

  const app = await serve({ ...env, RECURSE_DEFAULT_ENVIRONMENT: "m1" });
  const client = app.app.instance.durable.environments!.client("m1");
  await until(() => client.state.state === "connected", 30_000);
  const cid = String(
    (await app.app.instance.create.create({ title: "Home", muted: true })).id,
  );
  const opened = await app.app.instance.durable.open(cid);
  await setSafetyReviewOff(opened.conversation, true, BACKGROUND_CONTEXT);
  const home = join(environmentDir, "servers", serverId, "data");
  const [created] = await app.turn(cid, [
    step("artifact", { action: "create", title: "Notes on m1" }),
  ]);
  const { id, path } = JSON.parse(created!.split("<harness>")[0]!) as {
    id: string;
    path: string;
  };
  const repo = join(home, "artifact_repos", cid, id);
  expect(await exists(join(repo, ".git"))).toBe(true);
  expect(await exists(join(data, "artifact_repos", cid, id))).toBe(false);

  const [committed] = await app.turn(cid, [
    step("bash", {
      command: `unset GIT_DIR && cd "${path}" && printf '# Kept on m1\\n' > index.md && git add index.md && git commit -q -m 'Add notes'`,
    }),
  ]);
  expect(committed).toContain('"command": "publish"');
  const base = `${app.running.url}/api/artifacts`;
  const listed = (await (await fetch(`${base}?agent=${cid}`)).json()) as {
    artifacts: { id: string; title: string; status: string }[];
  };
  expect(listed.artifacts).toMatchObject([
    { id, title: "Notes on m1", status: "ready" },
  ]);
  const file = `${base}/${id}/file?agent=${cid}&path=index.md`;
  const served = await fetch(file);
  expect(served.status).toBe(200);
  expect(await served.text()).toBe("# Kept on m1\n");
  expect(await exists(join(data, "artifact_repos", cid))).toBe(false);

  const serverFiles = () => filesUnder(data, "");
  const before = await serverFiles();
  const ctx = app.app.instance.artifacts;
  const versions = async () =>
    (
      (await (await fetch(`${base}/${id}/versions?agent=${cid}`)).json()) as {
        versions: { version: string }[];
      }
    ).versions.map((row) => row.version);
  const [first] = await versions();
  await writeFile(join(repo, "index.md"), "# Published by the server\n");
  const second = await publish(ctx, cid, id, { expected: first });
  expect(second.version).not.toBe(first);
  expect(await (await fetch(file)).text()).toBe("# Published by the server\n");
  const restore = (version: string, expected: string) =>
    fetch(`${base}/${id}/restore`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        agent: cid,
        version,
        expected_version: expected,
      }),
    });
  expect((await restore(first!, String(second.version))).status).toBe(200);
  const [restored] = await versions();
  expect(await versions()).toEqual([restored, second.version!, first]);
  expect(await readFile(join(repo, "index.md"), "utf8")).toBe("# Kept on m1\n");
  expect(await (await fetch(file)).text()).toBe("# Kept on m1\n");

  const state = `${base}/${id}/app-state?agent=${cid}`;
  expect(await (await fetch(state)).text()).toBe("null");
  const saved = await fetch(state, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ count: 3 }),
  });
  expect(saved.status).toBe(204);
  expect(await (await fetch(state)).json()).toEqual({ count: 3 });
  expect(
    JSON.parse(
      await readFile(join(repo, ".git", "recurse-app-state.json"), "utf8"),
    ),
  ).toEqual({ count: 3 });
  const source = join(environmentDir, "state.json");
  await writeFile(source, JSON.stringify({ count: 4 }));
  const [replaced] = await app.turn(cid, [
    step("artifact", { action: "state", id, set_file: source }),
  ]);
  expect(replaced).toContain('{"count":4}');
  expect(await (await fetch(state)).json()).toEqual({ count: 4 });

  const alias = String(
    (await app.app.instance.create.create({ title: "Alias", muted: true })).id,
  );
  await symlink(
    join(home, "artifact_repos", cid),
    join(home, "artifact_repos", alias),
  );
  const aliased = await fetch(`${base}/${id}`, {
    method: "DELETE",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ agent: alias, expected_version: restored }),
  });
  expect(aliased.status).toBe(409);
  expect(await exists(join(repo, ".git"))).toBe(true);
  expect(
    await exists(join(home, "artifact_repos", cid, `.deleted-${id}.json`)),
  ).toBe(false);

  const removed = await fetch(`${base}/${id}`, {
    method: "DELETE",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ agent: cid, expected_version: restored }),
  });
  expect(removed.status).toBe(200);
  expect(await exists(repo)).toBe(false);
  expect(
    await readdir(join(environmentDir, "servers", serverId, ".trash")),
  ).toHaveLength(1);
  expect((await fetch(file)).status).toBe(404);

  const reaped = String(
    (await app.app.instance.create.create({ title: "Gone", muted: true })).id,
  );
  const empty = join(home, "artifact_repos", reaped);
  await mkdir(empty, { recursive: true });
  await writeFile(join(empty, ".revision"), "stamp");
  await app.app.instance.reap.reap(reaped);
  expect(await exists(empty)).toBe(false);
  expect(
    await readdir(join(environmentDir, "servers", serverId, ".trash")),
  ).toHaveLength(1);

  const [kept] = await app.turn(cid, [
    step("artifact", { action: "create", title: "Second on m1" }),
  ]);
  const other = (JSON.parse(kept!.split("<harness>")[0]!) as { id: string }).id;
  await environment.stop();
  await until(() => client.state.state !== "connected", 30_000);
  expect((await fetch(file)).status).toBe(503);
  expect((await fetch(`${base}?agent=${cid}`)).status).toBe(503);
  expect((await fetch(`${base}/${other}/app-state?agent=${cid}`)).status).toBe(
    503,
  );
  expect((await restore(first!, first!)).status).toBe(503);
  const refused = await fetch(`${base}/${other}`, {
    method: "DELETE",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ agent: cid, expected_version: first }),
  });
  expect(refused.status).toBe(503);
  const artifactRoots = [
    join(data, "artifact_repos") + "/",
    join(data, "trash") + "/",
  ];
  expect(
    (await serverFiles()).filter(
      (path) =>
        !before.includes(path) &&
        artifactRoots.some((root) => path.startsWith(root)),
    ),
  ).toEqual([]);
});
