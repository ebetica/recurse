import { expect, test } from "bun:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  fauxAssistantMessage,
  fauxText,
  fauxToolCall,
  type FauxResponseFactory,
} from "@earendil-works/pi-ai";
import type { DurableHostDeps } from "../../src/agents/durable/host";
import { ensureAgentToken } from "../../src/auth/agent_token";
import { sources } from "../../src/extensions/plugins";
import { pluginApi } from "../../src/shared/plugin_api";
import { sandboxOn } from "../../src/permissions";
import { buildApp, WebLogSink } from "../../src/web/app";
import { fauxHost, until } from "./fixtures/durable_host/host";
import { retireTemp } from "./fixtures/retire_temp";
import { startOAuthMcpServer } from "./fixtures/mcp_oauth_server";
import { appWorld } from "./web_app_support";

// Feature: #4576 An included name stays reserved even when an installed plugin already has it.
test("a conflicting folder stays removable and never replaces the included plugin", async () => {
  const { root, env } = appWorld();
  const data = env.CHAT_DATA_DIR!;
  const folder = join(data, "plugins/memory");
  await Bun.write(
    join(data, "config/prompt-cache-warming.json"),
    '{"enabled":false}',
  );
  const source = join(root, "source");
  const manifest = JSON.stringify({ name: "memory", title: "My memory" });
  await Bun.write(join(source, "plugin.json"), manifest);
  await Bun.write(join(source, "server.ts"), "export default () => {}");
  await Bun.$`git init -q ${source}`;
  await Bun.$`git -C ${source} add .`;
  await Bun.$`git -C ${source} -c user.name=t -c user.email=t@t commit -qm plugin`;
  const builds = join(data, "plugin_builds");
  await Bun.write(
    join(data, "config/plugins.json"),
    '{"memory":false,"sandbox":true}',
  );
  await Bun.write(
    join(builds, "state.json"),
    JSON.stringify({
      memory: { build: "old", from: source },
      sandbox: { build: "old" },
      "cache-warming": { build: "old" },
    }),
  );
  mkdirSync(join(data, "plugins"), { recursive: true });
  symlinkSync(source, folder, "dir");
  await Bun.write(join(builds, "memory/old/plugin.json"), manifest);
  await Bun.write(
    join(builds, "memory/old/server.js"),
    "export default () => {}",
  );
  const app = await buildApp({ env, sink: new WebLogSink(() => {}) });
  const running = await app.serve({ port: 0 });
  const request = (
    path: string,
    body?: object,
    method = body ? "POST" : "GET",
  ) =>
    fetch(running.url + path, {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  try {
    await until(() => app.instance.lifecycle.readinessSnapshot().ready);
    const settings = "/api/settings/plugins";
    const error =
      "Recurse already uses “memory”; choose another name for your plugin.";
    expect(await (await request(settings)).json()).toMatchObject({
      plugins: expect.arrayContaining([
        expect.objectContaining({ name: "memory", on: true, from: null }),
        expect.objectContaining({ name: "sandbox", on: false }),
        expect.objectContaining({ name: "cache-warming", on: false }),
      ]),
      own: [
        {
          name: "memory",
          title: "My memory",
          from: source,
          on: false,
          nameTaken: true,
          error,
        },
      ],
    });
    const { id } = (await (await request("/api/conversations", {})).json()) as {
      id: string;
    };
    const read = () => request("/api/v1/plugins/memory/read", { agent: id });
    expect((await read()).status).toBe(200);
    cpSync(source, join(data, "plugins/other"), { recursive: true });
    for (const result of [
      await request(settings, { name: "other", action: "on" }),
      await request(settings + "/install", { from: source }),
      await request("/api/v1/plugins", { from: "file://" + source }),
      await request("/api/plugins-tool/memory/apply?on", {}),
      await request("/api/v1/plugins/memory", { update: true }, "PATCH"),
    ]) {
      expect(result.ok).toBe(false);
      expect(await result.json()).toMatchObject({ detail: error });
    }
    expect(readFileSync(join(folder, "plugin.json"), "utf8")).toBe(manifest);
    expect(
      (await request(settings, { name: "memory", action: "remove" })).ok,
    ).toBe(true);
    expect(existsSync(folder)).toBe(false);
    expect(existsSync(source)).toBe(true);
    expect(await (await request(settings)).json()).toMatchObject({
      own: [expect.objectContaining({ name: "other" })],
    });
    expect(
      await Bun.file(join(builds, "state.json")).json(),
    ).not.toHaveProperty("memory.from");
    expect((await read()).status).toBe(200);
  } finally {
    await running.close();
    await app.instance.shutdown();
    await Promise.all(app.detached);
    await retireTemp(root);
  }
});

// Feature: #4387 a plugin's switch removes its tools and prompt text from running and side conversations
test("switching plugins off reaches a running conversation's next request and its side conversations, and on brings them back", async () => {
  const { root, env } = appWorld();
  const { faux, host: fake, work } = fauxHost(join(root, "faux"));
  const target = env.CHAT_REPO_URL!;
  await Bun.$`git init -q ${target}`;
  await Bun.$`git -C ${target} -c user.name=t -c user.email=t@t commit -q --allow-empty -m start`;
  const repo = join(env.CHAT_DATA_DIR!, "repo");
  await Bun.$`git clone -q ${target} ${repo}`;
  writeFileSync(join(repo, "lookup.txt"), "plain");
  writeFileSync(join(repo, ".gitignore"), "lookup-local.log\n");
  writeFileSync(join(repo, "lookup-local.log"), "ignored");
  const note = join(work, "note");
  writeFileSync(note, "call note(now)");
  mkdirSync(join(work, "plans"));
  writeFileSync(join(work, "plans", "plan.md"), "plan");
  const configDir = join(env.CHAT_DATA_DIR!, "config");
  mkdirSync(configDir, { recursive: true });
  const legacy = join(configDir, "run-hooks.json");
  writeFileSync(legacy, '{"enabled":false}');
  const saved = join(configDir, "plugins.json");
  writeFileSync(saved, '{"memory": false');
  const broken = await buildApp({ env, sink: new WebLogSink(() => {}) });
  const first = await broken.serve({ port: 0 });
  try {
    await until(() => broken.instance.lifecycle.readinessSnapshot().ready);
    const hooks = await fetch(`${first.url}/api/settings/hooks`);
    expect(hooks.status).toBe(503);
    expect(await hooks.json()).toMatchObject({
      detail: "Hooks is off. Turn it on first.",
    });
    const list = await fetch(`${first.url}/api/v1/plugins/hooks/list`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(list.status).toBe(409);
    expect(readFileSync(saved, "utf8")).toBe('{"memory": false');
    expect(readFileSync(legacy, "utf8")).toBe('{"enabled":false}');
    const created = await fetch(`${first.url}/api/conversations`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(created.status).toBe(200);
    expect(broken.instance.durable.reviewDisabled).toBe(false);
    writeFileSync(saved, "{}");
    await broken.instance.config.refreshSettings();
    expect(() => sandboxOn(broken.instance.config)).toThrow(
      "The command didn't run",
    );
    expect((await fetch(`${first.url}/api/settings/plugins`)).status).toBe(200);
    expect(sandboxOn(broken.instance.config)).toBe(false);
    const disabled = await fetch(first.url + "/api/settings/plugins", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "safety-review", on: false }),
    });
    expect(disabled.status).toBe(200);
  } finally {
    await first.close();
    await broken.instance.shutdown();
  }
  const memories = join(env.CHAT_DATA_DIR!, "memories", "global");
  mkdirSync(memories, { recursive: true, mode: 0o700 });
  const memory = join(memories, "kept.md");
  writeFileSync(memory, "---\ntitle: Saved note\ndate: 2026-12-23\n---\n");
  const app = await buildApp({ env, sink: new WebLogSink(() => {}) });
  Object.assign(
    (app.instance.durable as unknown as { deps: DurableHostDeps }).deps,
    {
      models: fake.deps.models,
      settings: fake.deps.settings,
      titleSettings: () => ["faux/faux-1", "off"],
    },
  );
  const running = await app.serve({ port: 0 });
  const api = (path: string, body?: object, headers = {}) =>
    fetch(`${running.url}${path}`, {
      method: body ? "POST" : "GET",
      headers: { "content-type": "application/json", ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
  expect(app.instance.durable.reviewDisabled).toBe(true);
  const switchAll = async (on: boolean) => {
    for (const name of sources.keys())
      if (name !== "sandbox")
        expect((await api("/api/settings/plugins", { name, on })).status).toBe(
          200,
        );
  };
  const seen: Record<string, unknown>[] = [];
  let results: string[] = [];
  const texts: string[] = [];
  let listed: string | null | undefined;
  const reply: FauxResponseFactory = async (request) => {
    faux.appendResponses([reply]);
    const last = request.messages.findLast(
      (message) => message.role === "user" || message.role === "toolResult",
    )!;
    const text = JSON.stringify(last.content);
    if (text.includes("<message>")) return fauxAssistantMessage("Title");
    const tools = new Map<string, string>();
    const sections: Record<string, string | null> = {};
    for (const message of request.messages)
      if (message.role === "system") {
        for (const tool of message.toolsRemoved ?? []) tools.delete(tool.name);
        for (const tool of message.toolsAdded ?? [])
          tools.set(tool.name, tool.description);
        Object.assign(sections, message.sections);
      }
    listed = sections.recurse_memory;
    texts.push(text);
    seen.push({
      publish: tools.has("publish"),
      publishLine:
        sections.recurse_publish?.includes("`publish` tool") ?? false,
      memory: sections.recurse_memory?.includes("Saved note") ?? false,
      memoryNamed:
        sections.recurse_memory?.includes("worktree or memory") ?? false,
      worktrees:
        sections.recurse_worktrees?.includes("tools/worktree.ts") ?? false,
      artifacts: sections.tools_on_demand?.includes("- artifact:") ?? false,
      settings:
        sections.tools_on_demand?.includes("- recurse_settings:") ?? false,
      ranked: tools.get("grep")?.includes("ranked"),
      searchLine:
        sections.recurse_search?.includes("built-in `grep`/`find` tools") ??
        false,
      search: tools.has("grep") && tools.has("find"),
      bash: tools.has("bash"),
      recurseTools: sections.recurse_tools?.includes("tools/subagent.ts"),
    });
    if (last.role === "user" && text.includes("make a Doc"))
      return fauxAssistantMessage(
        [fauxToolCall("tool_search", { query: "artifact" })],
        { stopReason: "toolUse" },
      );
    if (last.role === "toolResult" && last.toolName === "tool_search")
      return fauxAssistantMessage(
        [
          fauxToolCall("artifact", {
            action: "create",
            title: "Copied report",
            from_file: join(work, "plans", "plan.md"),
          }),
        ],
        { stopReason: "toolUse" },
      );
    if (last.role === "user" && text.includes("save a goal"))
      return fauxAssistantMessage(
        [fauxToolCall("set_goal", { goal: "Finish the report" })],
        { stopReason: "toolUse" },
      );
    if (last.role === "user" && text.includes("publish the note"))
      return fauxAssistantMessage(
        [fauxToolCall("publish", { paths: [note] })],
        { stopReason: "toolUse" },
      );
    if (text.includes("side"))
      return fauxAssistantMessage(
        [
          fauxToolCall("grep", { pattern: "note\\(", path: work }),
          fauxToolCall("find", { pattern: "*.md", path: work }),
        ],
        { stopReason: "toolUse" },
      );
    if (last.role === "toolResult")
      results = request.messages
        .filter((message) => message.role === "toolResult")
        .slice(-2)
        .map((message) => JSON.stringify(message.content));
    if (!text.includes("switch while running"))
      return fauxAssistantMessage(fauxText("answered"));
    await switchAll(false);
    return fauxAssistantMessage([fauxToolCall("read", { path: note })], {
      stopReason: "toolUse",
    });
  };
  faux.setResponses([reply]);
  const always = { search: true, bash: true, recurseTools: true };
  const all = (on: boolean) => ({
    publish: on,
    publishLine: on,
    memory: on,
    memoryNamed: on,
    worktrees: on,
    artifacts: on,
    settings: on,
    ranked: on,
    searchLine: on,
    ...always,
  });
  try {
    await until(
      async () =>
        ((await (await api("/api/status")).json()) as { ready: boolean }).ready,
    );
    const { id } = (await (await api("/api/conversations", {})).json()) as {
      id: string;
    };
    const token = await ensureAgentToken(env.CHAT_DATA_DIR!, id);
    const refused = await api(
      "/api/settings/plugins",
      { name: "publish", on: false },
      { "x-loopback-token": token },
    );
    expect(refused.status).toBe(403);
    expect(JSON.parse(readFileSync(saved, "utf8")).hooks).toBe(false);
    expect(readFileSync(legacy, "utf8")).toBe('{"enabled":false}');
    const plugins = "/api/settings/plugins";
    const hooks = "/api/v1/plugins/hooks/list";
    expect((await api(hooks, {})).status).toBe(409);
    const saveHook = await api("/api/settings/hooks/file", {
      name: "keep.ts",
      source: "export default () => {}",
    });
    expect(saveHook.status).toBe(503);
    expect(await saveHook.json()).toMatchObject({
      detail: "Hooks is off. Turn it on first.",
    });
    expect((await api(plugins, { name: "hooks", on: true })).status).toBe(200);
    expect((await api(hooks, {})).status).toBe(200);
    await app.instance.config.migrateHooksSwitch();
    expect(app.instance.config.runHooks()).toBe(true);
    writeFileSync(saved, '{"memory": false');
    const unreadable = await api("/api/settings/plugins", {
      name: "publish",
      on: false,
    });
    expect(unreadable.status).toBe(400);
    expect(readFileSync(saved, "utf8")).toBe('{"memory": false');
    rmSync(saved);
    const comment = 'Comments on artifact "Plan"';
    const skills = async () => {
      const menu = await api(`/api/conversations/${id}/skills`);
      const text = await menu.text();
      return ["recurse-settings", "slides"].map((name) =>
        text.includes(`"${name}"`),
      );
    };
    const settled = (count: number) =>
      until(
        () =>
          seen.length === count && app.instance.durable.runningCount() === 0,
      );
    const ask = "/api/v1/plugins/questions/ask";
    const question = { agent: id, question: "Continue?", answers: ["Yes"] };
    expect((await api(ask, question)).status).toBe(200);
    await until(() => app.instance.durable.questions(id).length === 1);
    const pending = app.instance.durable.questions(id);
    await api(`/api/conversations/${id}/deliver`, {
      content: "switch while running",
    });
    await settled(2);
    expect(seen).toEqual([all(true), all(false)]);
    expect(texts[0]).toMatch(/\[\d{4}-\d\d-\d\d \d\d:\d\d UTC\]/);
    expect(app.instance.durable.questions(id)).toEqual([]);
    expect((await api(ask, question)).status).toBe(409);
    expect((await api("/api/v1/plugins/mcp/list", {})).status).toBe(409);
    const saveMcp = await fetch(`${running.url}/api/settings/mcp-servers`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "{}" }),
    });
    expect(saveMcp.status).toBe(503);
    expect(await saveMcp.json()).toMatchObject({
      detail: "MCP servers is off. Turn it on first.",
    });
    const plain = await api(`/api/conversations/${id}/tree/search?q=lookup`);
    const matches = { results: ["lookup.txt", "lookup-local.log"] };
    expect(await plain.json()).toEqual(matches);
    expect(existsSync(memory)).toBe(true);
    expect(await skills()).toEqual([false, false]);
    for (const path of [
      `/api/conversations/${id}/side`,
      `/api/v1/agents/${id}/side-conversations`,
    ]) {
      const denied = await api(path, {}, { "x-loopback-token": token });
      expect(denied.status).toBe(403);
    }
    expect(
      (
        await api(`/api/conversations/${id}/side`, {
          question: `${comment} side`,
        })
      ).status,
    ).toBe(201);
    await settled(4);
    expect(seen.slice(2)).toEqual([all(false), all(false)]);
    expect(results[0]).toContain("note:1:call note(now)");
    expect(results[1]).toContain("plan.md");
    await switchAll(true);
    expect(app.instance.durable.questions(id)).toEqual(pending);
    expect((await api("/api/v1/plugins/mcp/list", {})).status).toBe(200);
    await app.instance.durable.cancelQuestions(id);
    await api(`/api/conversations/${id}/deliver`, { content: comment });
    await settled(5);
    expect(seen[4]).toEqual(all(true));
    expect(texts[2]).toContain("Plan");
    expect(texts[2]).not.toContain("[recurse-comments");
    expect(texts[2]).not.toContain(" UTC]");
    expect(texts[4]).toContain(" UTC]");
    expect(texts[4]).toContain(
      "[recurse-comments: reply in each thread with the artifact tool]\\nComments on artifact",
    );
    expect(await skills()).toEqual([true, true]);
    const plugin = pluginApi("notes", (path, init) =>
      fetch(running.url + path, init),
    );
    const { id: side } = await plugin("POST /agents/{id}/side-conversations", {
      id,
      question: "which notes",
    });
    await settled(7);
    expect(texts[5]).toContain(
      "[recurse-origin: plugin]\\n[recurse-from: plugin.notes]",
    );
    expect(listed).toContain(`memories/agents/${side};`);
    let contract = "/api/v1/plugins/memory/read";
    const read = async () => {
      const result = await api(contract, { agent: id });
      expect(result.status).toBe(200);
      expect(await result.text()).toContain("Saved note");
    };
    await read();
    expect((await api(contract, {})).status).toBe(422);
    expect(
      (await api(contract, { agent: id }, { "x-loopback-token": token }))
        .status,
    ).toBe(200);
    expect((await api(contract, { agent: "missing" })).status).toBe(404);
    const ownFolder = join(env.CHAT_DATA_DIR!, "plugins");
    const copyPlugin = async (name: string, file: string) => {
      const copy = "my-" + name;
      const dir = join(ownFolder, copy);
      cpSync(join("src/extensions/plugins", name), dir, { recursive: true });
      for (const path of [join(dir, "plugin.json"), join(dir, file)])
        writeFileSync(
          path,
          readFileSync(path, "utf8").replace(`"${name}"`, `"${copy}"`),
        );
      expect((await api(plugins, { name, on: false })).ok).toBe(true);
      expect(
        (await app.instance.durable.ownPlugins!.apply(copy, "on")).running,
      ).toBe(true);
    };
    await copyPlugin("memory", "contract.ts");
    await copyPlugin("mcp", "methods.ts");
    contract = "/api/v1/plugins/my-memory/read";
    await read();
    const settings = "/api/v1/plugins/my-mcp/";
    const server = {
      mcpServers: {
        probe: {
          command: process.execPath,
          args: [join(import.meta.dir, "fixtures/mcp_probe_server.mjs")],
          env: { VALUE: "keep secret" },
        },
      },
    };
    const change = { text: JSON.stringify(server) };
    expect(
      (await api(settings + "change", change, { "x-loopback-token": token }))
        .status,
    ).toBe(403);
    const invalid = await api(settings + "change", { text: "{" });
    expect(invalid.status).toBe(422);
    expect(await invalid.text()).toContain("not valid JSON");
    expect((await api(settings + "check", { name: "missing" })).status).toBe(
      404,
    );
    const mcpSaved = await api(settings + "change", change);
    expect(mcpSaved.status).toBe(200);
    expect(await mcpSaved.text()).not.toContain("keep secret");
    expect((await api(settings + "check", { name: "probe" })).status).toBe(200);
    await until(async () =>
      (await (await api(settings + "list", {})).text()).includes('"connected"'),
    );
    const found = await api(`/api/conversations/${id}/tree/search?q=lookup`);
    expect(await found.json()).toMatchObject({ results: ["lookup.txt"] });
    const consumer = join(ownFolder, "reader");
    mkdirSync(consumer);
    writeFileSync(
      join(consumer, "plugin.json"),
      JSON.stringify({ name: "reader", needs: ["my-memory", "publish"] }),
    );
    writeFileSync(
      join(consumer, "server.ts"),
      `
      import {memory} from "../my-memory/contract";
      export default ({api,route,use,wrap,on})=>{
        const events=[];
        on("agent.started",event=>events.push(event.type));
        on("agent.finished",event=>events.push(event.type));
        on("agent.finished",event=>events.push(event.agent));
        route("GET","/events",()=>Response.json(events));
        wrap("tool.call",next=>async(call,agent)=>call.result&&call.name==="publish"?
          {result:{...call.result,output:[...call.result.output,{type:"text",text:"reader result"}]}}:next(call,agent));
        route("GET","/list",async()=>{
        const args={id:"missing"};
        const missing=api("GET /agents/{id}",args).catch(error=>error.status);
        args.id="${id}";
        const agent=await api("GET /agents/{id}",args);
        if(await missing!==404)throw new Error("The first call used the second agent");
        const notes=await use(memory).read({agent:agent.id});
        return Response.json(notes.global.entries);
        });
      }`,
    );
    expect(
      (await api("/api/settings/plugins/own", { name: "reader", action: "on" }))
        .status,
    ).toBe(200);
    const manage = (name: string, action: string) =>
      api("/api/settings/plugins/own", { name, action });
    const memoryContract = join(ownFolder, "my-memory", "contract.ts");
    const original = readFileSync(memoryContract, "utf8");
    const manifest = join(ownFolder, "my-memory", "plugin.json");
    const before = readFileSync(manifest, "utf8");
    writeFileSync(
      manifest,
      JSON.stringify({ name: "my-memory", needs: ["reader"] }),
    );
    expect(await (await manage("my-memory", "update")).text()).toContain(
      "my-memory → reader → my-memory",
    );
    writeFileSync(manifest, before);
    const serverFile = join(ownFolder, "my-memory", "server.ts");
    const serverCode = readFileSync(serverFile, "utf8");
    writeFileSync(serverFile, "export default ()=>{}");
    expect(await (await manage("my-memory", "update")).text()).toContain(
      "function my-memory.read",
    );
    await read();
    writeFileSync(serverFile, serverCode);
    writeFileSync(
      memoryContract,
      original.replace("Type.Null()", "Type.Boolean()"),
    );
    for (const active of [true, false]) {
      if (!active) {
        await manage("publish", "off");
        expect((await api("/plugins/reader/list")).status).toBe(404);
      }
      const incompatible = await manage("my-memory", "update");
      expect(incompatible.status).toBe(400);
      expect(await incompatible.text()).toContain("reader");
    }
    await manage("publish", "on");
    writeFileSync(memoryContract, original);
    expect(await (await api("/plugins/reader/list")).text()).toContain(
      "Saved note",
    );
    const hook = "/api/v1/plugins/hooks/";
    const name = "result.ts";
    const source = `export default pi=>pi.on("tool_result",event=>({content:[...event.content,{type:"text",text:"hook from copy"}]}))`;
    expect(
      (
        await api(
          hook + "write",
          { name, source },
          { "x-loopback-token": token },
        )
      ).status,
    ).toBe(403);
    expect((await api(hook + "write", { name, source })).status).toBe(200);
    expect(await (await api(hook + "read", { name })).json()).toMatchObject({
      name,
      source,
    });
    const disable = { enabled: false };
    for (const response of [
      await api("/api/settings/hooks/enabled", disable),
      await fetch(`${running.url}/api/v1/settings/hooks`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ values: disable }),
      }),
    ]) {
      expect(response.status).toBe(200);
    }
    await manage("hooks", "on");
    expect(await (await api("/api/settings/hooks")).json()).toMatchObject({
      enabled: true,
      files: [{ name, source }],
    });
    await api(`/api/conversations/${id}/deliver`, {
      content: "publish the note",
    });
    await settled(9);
    expect(texts[8]).toMatch(/reader result.*hook from copy/s);
    await until(async () => {
      const events = (await (
        await api("/plugins/reader/events")
      ).json()) as string[];
      return ["agent.started", "agent.finished", id].every((s) =>
        events.includes(s),
      );
    });
    expect((await api(hook + "delete", { name })).status).toBe(200);
    expect(await (await api(hook + "list", {})).json()).toEqual({ files: [] });
    expect(seen[7]).toEqual(all(true));
    expect(texts[8]).toContain("Published note from");
    const install = async (name: string, files: Record<string, string>) => {
      const dir = join(ownFolder, name);
      mkdirSync(dir, { recursive: true });
      for (const [file, source] of Object.entries({
        "plugin.json": JSON.stringify({ name }),
        ...files,
      }))
        writeFileSync(join(dir, file), source);
      return manage(name, "on");
    };
    const phase = join(root, "phase");
    await install("resumable", {
      "server.ts": `export default ({task,tasks,route})=>{
        const file=${JSON.stringify(phase)};
        const make=()=>({definition:{name:"test.resume",version:1,initial:()=>({phase:"work"}),abort:async()=>{},
          phases:{work:async (_,r,ctx)=>{
            if(await Bun.file(file).exists()){
              const value=await r.memo("late",ctx);
              await r.commit(()=>({status:"terminal",outcome:{status:"completed",result:null}}),ctx);
              await Bun.write(file+"-done",value??"clean");
              return;
            }
            r.signal.addEventListener("abort",async()=>{
              await r.memo("late","stale",{...ctx,abortSignal:undefined}).catch(()=>{});
              await Bun.write(file+"-stopped","yes");
            });
            await Bun.write(file,"started");
            await new Promise(()=>{});
          }}
        }});
        task(make);
        route("GET","/start",async()=>{await tasks("${id}").start(make(),{});return new Response()});
      }`,
    });
    expect((await api("/plugins/resumable/start")).status).toBe(200);
    await until(() => existsSync(phase));
    await manage("resumable", "off");
    await until(() => existsSync(phase + "-stopped"));
    await manage("resumable", "on");
    await until(() => existsSync(phase + "-done"));
    expect(readFileSync(phase + "-done", "utf8")).toBe("clean");
    const delayed = await install("delayed", {
      "server.ts": `export default async ({api})=>await api("GET /agents")`,
    });
    expect(delayed.status).toBe(400);
    expect(await delayed.text()).toContain(
      "don't await api in the default function",
    );
    expect(
      (
        await install("bad-schema", {
          "server.ts": `import {method} from "recurse/plugin";import {Type} from "typebox";export default ()=>method(Type.String(),Type.String());`,
        })
      ).status,
    ).toBe(400);
    const provide = (type: string) =>
      install("counter", {
        "contract.ts": `import {part} from "recurse/plugin";export const count=part<()=>${type}>("counter.count");`,
        "server.ts": `import {count} from "./contract"; export default ({provide})=>provide(count,()=>1);`,
      });
    expect((await provide("number")).status).toBe(200);
    expect(
      (
        await install("view", {
          "web.ts": `import {count} from "../counter/contract";export default ({wrap})=>wrap(count,next=>()=>next()+1);`,
        })
      ).status,
    ).toBe(200);
    writeFileSync(
      join(ownFolder, "counter", "contract.ts"),
      'import {part} from "recurse/plugin";export const count=part<()=>string>("counter.count");',
    );
    expect((await manage("counter", "update")).status).toBe(200);
    writeFileSync(
      join(ownFolder, "counter", "contract.ts"),
      'import {part} from "recurse/plugin";export const count=part<()=>string>("counter.total");',
    );
    const changed = await manage("counter", "update");
    expect(changed.status).toBe(400);
    expect(await changed.text()).toContain("view");
    const state = (await (await api("/api/settings/plugins")).json()) as {
      own: { name: string; stops: string[] }[];
    };
    expect(state.own.find((row) => row.name === "my-memory")?.stops).toEqual([
      "reader",
    ]);
    expect(await (await manage("my-memory", "off")).text()).toContain(
      "Needs my-memory, which is off.",
    );
    expect((await api(contract, { agent: id })).status).toBe(404);
    expect((await api("/plugins/reader/list")).status).toBe(404);
    await manage("my-memory", "on");
    expect((await api("/plugins/reader/list")).status).toBe(200);
    await manage("publish", "off");
    for (const name of ["publish", "goal"]) {
      const code = readFileSync(
        join(import.meta.dir, "fixtures", name + "_example.ts"),
        "utf8",
      )
        .replace(/^import type.*\n/, "")
        .replace("void ((", "export default (")
        .replace("}: PluginServer", "}")
        .replace(/\}\);\s*$/, "};\n")
        .replace("600_000", "500");
      expect(
        (await install(name + "-example", { "server.ts": code })).status,
      ).toBe(200);
    }
    await api(`/api/conversations/${id}/deliver`, {
      content: "publish the note",
    });
    await settled(11);
    expect(texts[10]).toContain(note);
    await api(`/api/conversations/${id}/deliver`, { content: "save a goal" });
    await until(() =>
      texts.some((text) =>
        text.includes("your goal isn't met: Finish the report"),
      ),
    );
    await manage("goal-example", "off");
    expect(texts[12]).toContain("Saved.");
    expect((await skills())[0]).toBe(true);
    faux.setResponses([
      fauxAssistantMessage(
        fauxToolCall("codemode", {
          code: 'text(await tools.recurse_settings({action:"levels"}));',
        }),
        { stopReason: "toolUse" },
      ),
      reply,
    ]);
    await api(`/api/conversations/${id}/deliver`, {
      content: "Show the effort levels",
    });
    await until(
      () =>
        texts.some((text) => text.includes("default_level")) &&
        app.instance.durable.runningCount() === 0,
    );
    await api(`/api/conversations/${id}/deliver`, { content: "make a Doc" });
    await until(() =>
      texts.some((text) => text.includes("[Copied report](#artifact=")),
    );
    const artifact = async (method: string, values: object = {}) => {
      const response = await api(`/api/v1/plugins/artifacts/${method}`, {
        agent: id,
        ...values,
      });
      expect(response.status).toBe(200);
      return response.json();
    };
    const listedByPlugin = (await artifact("list")) as {
      artifacts: { id: string; version: string }[];
    };
    const doc = listedByPlugin.artifacts[0]!;
    expect(
      await artifact("read", { id: doc.id, version: doc.version }),
    ).toMatchObject({ title: "Copied report" });
    expect(
      await artifact("file", { id: doc.id, path: "index.md" }),
    ).toMatchObject({ base64: btoa("plan") });
    expect(await artifact("versions", { id: doc.id })).toMatchObject({
      versions: [{ version: doc.version }],
    });
    expect(await artifact("comments", { id: doc.id })).toEqual({
      comments: [],
    });
    const json = '{"selection":3}';
    expect(await artifact("saveState", { id: doc.id, json })).toEqual({ json });
    expect(await artifact("state", { id: doc.id })).toEqual({ json });
    for (const method of ["state", "saveState"])
      expect(
        (
          await api(
            `/api/v1/plugins/artifacts/${method}`,
            { agent: id, id: doc.id, json },
            { "x-loopback-token": token },
          )
        ).status,
      ).toBe(403);
    for (const [method, fields, status] of [
      ["create", { agent: "absent", title: "Missing agent" }, 404],
      ["file", { agent: id, id: doc.id, path: "missing.md" }, 404],
      ["delete", { agent: id, id: "missing", expected_version: "" }, 404],
      ["delete", { agent: id, id: doc.id, expected_version: "" }, 409],
    ] as const) {
      const failure = await api(`/api/v1/plugins/artifacts/${method}`, fields);
      expect(failure.status).toBe(status);
      if (method === "create")
        expect(await failure.text()).toContain("agent not found");
    }
    const former = String(
      (await app.instance.create.create({ title: "Former" })).id,
    );
    const kept = (await artifact("create", {
      agent: former,
      title: "Kept",
    })) as { id: string };
    expect(await app.instance.reap.reap(former)).toContain(former);
    expect(
      await artifact("delete", {
        agent: former,
        id: kept.id,
        expected_version: "",
      }),
    ).toEqual({ complete: true });
    const draft = (await artifact("create", { title: "New draft" })) as {
      id: string;
      version: string | null;
    };
    const draftFile = await api(
      `/api/artifacts/${draft.id}/file?agent=${id}&path=index.md`,
    );
    expect(draftFile.status).toBe(409);
    expect(
      (
        await api("/api/v1/plugins/artifacts/file", {
          agent: id,
          id: draft.id,
          path: "index.md",
        })
      ).status,
    ).toBe(draftFile.status);
    expect(
      await artifact("change", { id: draft.id, title: "Revised draft" }),
    ).toMatchObject({ title: "Revised draft" });
    expect(
      await artifact("delete", {
        id: draft.id,
        expected_version: draft.version ?? "",
      }),
    ).toEqual({ complete: true });
    await until(() => app.instance.durable.runningCount() === 0);
    const listedDocs = (await (
      await api(`/api/artifacts?agent=${id}`)
    ).json()) as { artifacts: { id: string; version: string }[] };
    const copied = listedDocs.artifacts[0]!;
    const comments = `/api/artifacts/${copied.id}/comments?agent=${id}`;
    const post = (text: string) =>
      api(comments, { version: copied.version, quote: "", text });
    const thread = (await (await post("Please reply")).json()) as {
      id: string;
    };
    await copyPlugin("artifacts", "methods.ts");
    expect(
      app.instance.durable.ownPlugins!.forPages().map((p) => p.name),
    ).toContain("my-artifacts");
    const notes = Array.from({ length: 24 }, (_, i) => `Page ${i}`);
    const replies = notes.map((_, i) => `Copy reply ${i}`);
    await install("comment-race", {
      "server.ts": `export default ({route,wrap})=>{
        const started = Promise.withResolvers();
        wrap("tool.call",next=>(call,agent)=>{
          if(call.name==="artifact" && call.arguments.reply) started.resolve();
          return next(call,agent);
        });
        route("GET","/reply",async()=>{await started.promise;return new Response()});
      }`,
    });
    const commentsToSend = replies.map((reply) => ({
      action: "comments",
      id: copied.id,
      comment: thread.id,
      reply,
    }));
    faux.setResponses([
      fauxAssistantMessage(
        fauxToolCall("codemode", {
          code: `await Promise.all(${JSON.stringify(commentsToSend)}.map(args => tools.artifact(args)))`,
        }),
        { stopReason: "toolUse" },
      ),
      reply,
    ]);
    await api(`/api/conversations/${id}/deliver`, {
      content: "Answer on the Doc",
    });
    expect((await api("/plugins/comment-race/reply")).status).toBe(200);
    for (const note of notes) expect((await post(note)).status).toBe(200);
    const { conversation } = await app.instance.durable.open(id);
    await conversation.waitForIdle(BACKGROUND_CONTEXT);
    const answers = (await (await api(comments)).json()) as {
      comments: { text: string }[];
    };
    expect(answers.comments.map((c) => c.text).sort()).toEqual(
      ["Please reply", ...replies, ...notes].sort(),
    );
    await manage("my-artifacts", "off");
    await manage("artifacts", "on");
    for (const tool of ["artifact", "plugin:artifacts"]) {
      const count = seen.length;
      const agent = await app.instance.create.create({
        title: tool,
        permissions: { name: "custom", set: { tools: [tool, "tool_search"] } },
      });
      await api(`/api/conversations/${agent.id}/deliver`, { content: comment });
      await settled(count + 1);
      expect(seen[count]?.artifacts).toBe(tool === "artifact");
      expect(texts[count]?.includes("[recurse-comments")).toBe(
        tool === "artifact",
      );
    }
    const listDocs = `/api/artifacts?agent=${id}`;
    const revision = `/api/artifacts/revision?agent=${id}`;
    expect(await (await api(listDocs)).text()).toContain("Copied report");
    const paths = `({route})=>{
      route("GET /api/artifacts",async ex=>Response.json({copy:true,headers:[...ex.request.headers.keys()]}));
      route("GET /api/settings/plugins",async ()=>new Response("not Settings"));
    }`;
    expect(
      (
        await install("other-addresses", {
          "server.ts": "export default " + paths,
          "addresses.ts": `export const addresses = {"GET /api/artifacts": {}};`,
        })
      ).status,
    ).toBe(200);
    expect(await (await api(listDocs)).text()).toContain("Copied report");
    expect((await api(revision)).status).toBe(200);
    expect((await manage("artifacts", "off")).status).toBe(200);
    expect(
      await (
        await api(`/api/artifacts/${doc.id}/file?agent=${id}&path=index.md`)
      ).text(),
    ).toBe("plan");
    expect((await manage("artifacts", "on")).status).toBe(200);
    expect(await (await api(listDocs)).text()).toContain("Copied report");
    expect((await manage("search", "off")).status).toBe(200);
    const fallback = await api(`/api/conversations/${id}/tree/search?q=lookup`);
    expect(await fallback.json()).toEqual(matches);
    renameSync(target, join(root, "previous-project"));
    await Bun.$`git init -q --bare ${target}`;
    const limited = await app.instance.create.create({
      title: "MCP permissions",
      permissions: {
        name: "probe",
        set: { tools: ["codemode", "plugin:my-mcp"] },
      },
    });
    faux.setResponses([
      fauxAssistantMessage(
        fauxToolCall("codemode", {
          code: 'text(await tools.mcp__probe__echo({text:"copy"}));',
        }),
        { stopReason: "toolUse" },
      ),
      reply,
    ]);
    const beforeProbe = seen.length;
    await api(`/api/conversations/${limited.id}/deliver`, {
      content: "Ask the probe",
    });
    await settled(beforeProbe + 1);
    expect(texts.at(-1)).toContain("echo:copy");
    expect(seen.at(-1)?.worktrees).toBe(false);
    const tracker = startOAuthMcpServer();
    try {
      const text = JSON.stringify({
        mcpServers: { tracker: { url: tracker.url } },
      });
      expect((await api(settings + "change", { text })).ok).toBe(true);
      const start = await api(settings + "signIn", { name: "tracker" });
      expect(start.ok).toBe(true);
      const { url } = (await start.json()) as { url: string };
      const consent = await fetch(url, { redirect: "manual" });
      const finish = await api(settings + "finishSignIn", {
        url: consent.headers.get("location"),
      });
      expect(await finish.json()).toEqual({ signedIn: true });
    } finally {
      await tracker.stop();
    }
    await install("before", {
      "server.ts":
        'export default ({wrap})=>wrap("model.request",()=>()=>{throw Error("before send")})',
    });
    await install("after", {
      "plugin.json": JSON.stringify({ name: "after", order: 119 }),
      "server.ts": `export default ({wrap})=>wrap("model.request",next=>request=>{
        const {agent,purpose,context}=request;
        const last={role:"user",content:agent+":"+purpose,timestamp:0};
        next({...request,context:{...context,messages:[...context.messages,last]}});
        throw Error("after send");
      })`,
    });
    await install("no-iterator", {
      "server.ts": `export default ({wrap})=>wrap("model.request",next=>request=>{
      const sent=next(request);
      return {result:()=>sent.result()};
    })`,
    });
    const stalled = join(root, "notes-stalled");
    const acknowledged = join(root, "notes-accepted");
    for (const name of ["first-note", "second-note"]) {
      const on = await install(name, {
        "server.ts": `export default ({name,wrap})=>wrap("agent.notes",next=>async input=>{
        await next(input);
        if(await input.send(name,"same-id"))input.accepted(()=>{
          if(name==="first-note")throw Error("cannot acknowledge");
          return Bun.write(${JSON.stringify(acknowledged)},name);
        });
        if(name==="first-note")input.accepted(async()=>{await Bun.write(${JSON.stringify(stalled)},"waiting");await new Promise(()=>{})});
      });`,
      });
      expect(on.status).toBe(200);
    }
    let input = "";
    faux.setResponses([
      (request) => {
        input = JSON.stringify(request.messages);
        return fauxAssistantMessage("Noted");
      },
    ]);
    const calls = faux.state.callCount;
    const delivery = api(`/api/conversations/${limited.id}/deliver`, {
      content: "Read the notes",
    });
    await until(() => existsSync(stalled));
    expect((await manage("first-note", "off")).status).toBe(200);
    expect((await delivery).status).toBe(200);
    await until(
      async () =>
        existsSync(acknowledged) &&
        (
          await app.instance.durable.view(String(limited.id), { limit: 10 })
        ).blocks.some(
          (block) => block.role === "assistant" && block.text === "Noted",
        ),
    );
    expect(faux.state.callCount).toBe(calls + 1);
    const captured = await app.instance.durable.prompt(String(limited.id));
    const { context } = captured.request as {
      context: { messages: unknown[] };
    };
    expect(JSON.stringify(context.messages)).toBe(input);
    expect(context.messages.at(-1)).toMatchObject({
      content: limited.id + ":turn",
    });
    expect(await (await api(plugins)).json()).toMatchObject({
      own: expect.arrayContaining([
        expect.objectContaining({
          name: "before",
          error: "model.request: before send",
        }),
        expect.objectContaining({
          name: "after",
          error: "model.request: after send",
        }),
        expect.objectContaining({
          name: "no-iterator",
          error: "model.request: Return the model stream synchronously.",
        }),
      ]),
    });
    expect(input).toContain("first-note");
    expect(input).toContain("second-note");
    expect(readFileSync(acknowledged, "utf8")).toBe("second-note");
    const checking = join(root, "checking");
    const enabling = install("checking", {
      "server.ts": `export default ({beforeEnable,waitUntil,signal:stop}) => beforeEnable(async signal => {
        waitUntil(new Promise(resolve=>stop.addEventListener("abort",resolve)));
        signal.addEventListener("abort", () => Bun.write(${JSON.stringify(checking)}, "cancelled"));
        await Bun.write(${JSON.stringify(checking)}, "waiting");
        await new Promise(() => {});
      });`,
    });
    await until(() => existsSync(checking));
    expect((await manage("search", "off")).status).toBe(200);
    expect((await manage("checking", "remove")).status).toBe(200);
    await enabling;
    await until(() => readFileSync(checking, "utf8") === "cancelled");
    await install("archive", {
      "plugin.json": JSON.stringify({
        name: "archive",
        switch: "agent",
        needs: ["hooks"],
      }),
      "server.ts": `export default ({beforeEnable,route})=>{
        route("GET","/read",()=>new Response("saved"));
        let first=true;
        beforeEnable(async signal=>{
          if(first) {first=false;return;}
          await Bun.write(${JSON.stringify(checking)},"again");
          await new Promise(resolve=>signal.addEventListener("abort",resolve));
        });
      };`,
    });
    await manage("archive", "off");
    const again = manage("archive", "on");
    await until(() => readFileSync(checking, "utf8") === "again");
    await manage("archive", "off");
    expect((await again).ok).toBe(false);
    expect(await (await api("/plugins/archive/read")).text()).toBe("saved");
    await manage("hooks", "off");
    await manage("archive", "off");
    await manage("hooks", "on");
    expect(await (await api("/plugins/archive/read")).text()).toBe("saved");
    const waiting = join(root, "opening");
    const release = join(root, "release");
    const turning = install("opening", {
      "server.ts": `export default ({wrap,route}) => {
        route("GET", "/running", () => new Response("running"));
        wrap("agent.open", next=>async agent=>{
          await Bun.write(${JSON.stringify(waiting)}, agent.id);
          while (!await Bun.file(${JSON.stringify(release)}).exists()) await Bun.sleep(10);
          return next(agent);
        });
      };`,
    });
    try {
      await until(() => existsSync(waiting));
      expect((await api("/plugins/off", {})).status).toBe(200);
    } finally {
      writeFileSync(release, "");
    }
    await turning;
    expect((await api("/plugins/opening/running")).status).toBe(404);
  } finally {
    await running.close();
    await app.instance.shutdown();
    await Promise.all(app.detached);
    await fake.close();
    await retireTemp(root);
  }
}, 60_000);
