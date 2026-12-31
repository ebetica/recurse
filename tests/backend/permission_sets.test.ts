import { expect, test } from "bun:test";
import { rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type FauxResponseFactory,
  type ToolCall,
} from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { setSafetyReviewOff } from "../../src/safety/durable";
import { buildApp, WebLogSink } from "../../src/web/app";
import { BackendKeys } from "../../src/auth/backend_keys";
import { ensureAgentToken } from "../../src/auth/agent_token";
import { captureFixture } from "./fixture_subprocess";
import { until } from "./fixtures/durable_host/host";
import { seedPiModelList } from "./pi_model_list_fixture";
import { appWorld, PASSWORD } from "./web_app_support";

const tool = resolve(import.meta.dir, "../../tools/subagent.ts");
const READER = ["read", "grep", "find", "wait", "bash"];

// Feature: #3899 permission sets narrow over generations, filter tools, guard routes and conform to the Permissions model.
test("permission sets narrow, filter tools and guard routes through the fake provider", async () => {
  const { root, env } = appWorld({ password: true });
  const probe = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response(),
  });
  const port = probe.port!;
  await probe.stop(true);
  if (!port || port === 8000)
    throw new Error("An explicit free test port is required");
  env.PORT = String(port);
  const config = join(root, "data", "config");
  seedPiModelList(config);
  const app = await buildApp({ env, sink: new WebLogSink(() => {}) });
  const faux = fauxProvider();
  const requests = new Map<
    string,
    { tools: string[]; system: string; messages: string }[]
  >();
  const scripts = new Map<string, ToolCall[]>();
  const respond: FauxResponseFactory = (context) => {
    const head = context.messages.filter(
      (message) => message.role === "system",
    );
    const system = head
      .flatMap((message) => Object.values(message.sections ?? {}))
      .join("\n");
    const cid =
      /\(\$RECURSE_AGENT_ID\): ([A-Za-z0-9_-]+)/.exec(system)?.[1] ?? "?";
    const seen = requests.get(cid) ?? [];
    seen.push({
      tools: [
        ...head.reduce((names, message) => {
          for (const tool of message.toolsAdded ?? []) names.add(tool.name);
          for (const tool of message.toolsRemoved ?? [])
            names.delete(tool.name);
          return names;
        }, new Set<string>()),
      ],
      system,
      messages: JSON.stringify(
        context.messages.filter((message) => message.role !== "system"),
      ),
    });
    requests.set(cid, seen);
    const next = scripts.get(cid)?.shift();
    return next
      ? fauxAssistantMessage([next], { stopReason: "toolUse" })
      : fauxAssistantMessage("done");
  };
  faux.setResponses(Array.from({ length: 400 }, () => respond));
  const models = createModels();
  models.setProvider(faux.provider);
  const deps = (
    app.instance.durable as unknown as {
      deps: { models: typeof models; settings: () => string[] };
    }
  ).deps;
  deps.models = models;
  deps.settings = () => ["faux/faux-1", "off"];
  const running = await app.serve({ port });
  try {
    await until(() => app.instance.lifecycle.readinessSnapshot().ready, 30_000);
    const token = (
      await Bun.file(join(env.CHAT_DATA_DIR!, "server.json")).json()
    ).token as string;
    const call = async (
      method: string,
      path: string,
      body?: unknown,
      agent?: string,
      forged?: string,
    ) =>
      fetch(`${running.url}${path}`, {
        method,
        headers: {
          "x-loopback-token": agent
            ? await ensureAgentToken(env.CHAT_DATA_DIR!, agent)
            : token,
          "x-recurse-bundled-tool": "subagent",
          "content-type": "application/json",
          ...(agent ? { "x-recurse-agent": forged ?? agent } : {}),
          ...(forged && !agent ? { "x-recurse-agent": forged } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    const record = (cid: string) => app.instance.conversations.load(cid)!;
    const idle = (cid: string) =>
      until(
        () =>
          (requests.get(cid)?.length ?? 0) > 0 &&
          app.instance.durable.metadata(cid).status === "idle",
        30_000,
      );
    let next = 0;
    const spawn = async (body: Record<string, unknown>, agent?: string) => {
      const id = `perm${String(next++).padStart(4, "0")}`;
      const response = await call(
        "POST",
        "/api/conversations/spawn",
        { id, title: id, prompt: "work", ...body },
        agent,
      );
      return { id, response };
    };
    const userSpawn = async (body: Record<string, unknown>) => {
      const { id, response } = await spawn(body);
      expect(response.status).toBe(200);
      await idle(id);
      return id;
    };
    const cli = async (agent: string, ...args: string[]) => {
      await ensureAgentToken(env.CHAT_DATA_DIR!, agent);
      return captureFixture(
        ["bun", tool, "create", "--title", "kid", ...args],
        {
          env: {
            ...env,
            RECURSE_AGENT_ID: agent,
            RECURSE_SPAWN_WAIT_SECONDS: "15",
          },
        },
      );
    };
    const section = (cid: string) => {
      const system = requests.get(cid)![0]!.system;
      return system.slice(
        system.indexOf("Run Recurse tools"),
        system.indexOf("Name agents in short"),
      );
    };

    const before = await userSpawn({});
    await writeFile(
      join(config, "permissions.json"),
      JSON.stringify({
        sets: {
          "gpu-worker": { messages: "tree", subagents: { maxEffort: 3 } },
          "reader-bash": { tools: READER, messages: "family" },
          scripter: { tools: ["codemode", "read"] },
        },
      }),
    );
    const parent = await userSpawn({ permissions: "reader-bash" });
    expect(record(parent).permissions).toEqual({
      name: "reader-bash",
      set: { tools: READER, messages: "family" },
    });
    expect(section(parent)).toBe(
      section(before).replace(
        "\n  send <id|id@label>",
        "\n      --permissions <name>: pick a permission set (permissive, read-only, gpu-worker, reader-bash, scripter); prefer these to writing your own with --permissions-json.\n  send <id|id@label>",
      ),
    );
    expect(requests.get(parent)![0]!.tools.sort()).toEqual([...READER].sort());

    const made = await cli(parent, "--permissions", "permissive", "task");
    expect(made.exitCode, made.stderr.toString()).toBe(0);
    const childOut = made.stdout.toString();
    expect(childOut).toContain(
      [
        "Permissions: permissive, narrowed.",
        'Warning: "permissive" asks for more than your permissions (reader-bash) allow; those parts were not applied:',
        "  tools: all (yours: read, grep, find, wait, bash)",
        "  messages: all (yours: family)",
        "",
      ].join("\n"),
    );
    const child = /subagent ([a-f0-9]{12})/.exec(childOut)![1]!;
    await idle(child);
    expect(record(child).permissions).toMatchObject({
      name: "permissive",
      set: { tools: READER, messages: "family" },
    });
    expect(requests.get(child)![0]!.tools.sort()).toEqual([...READER].sort());

    const grand = await cli(child, "--permissions", "gpu-worker", "task");
    expect(grand.exitCode, grand.stderr.toString()).toBe(0);
    expect(grand.stdout.toString()).toContain(
      [
        'Warning: "gpu-worker" asks for more than your permissions (permissive) allow; those parts were not applied:',
        "  tools: all (yours: read, grep, find, wait, bash)",
        "  messages: tree (yours: family)",
        "",
      ].join("\n"),
    );
    const grandchild = /subagent ([a-f0-9]{12})/.exec(
      grand.stdout.toString(),
    )![1]!;
    await idle(grandchild);
    expect(record(grandchild).permissions).toMatchObject({
      name: "gpu-worker",
      set: { tools: READER, messages: "family", subagents: { maxEffort: 3 } },
    });
    expect(requests.get(grandchild)![0]!.tools.sort()).toEqual(
      [...READER].sort(),
    );

    const effort = await spawn({ effort: 6 }, grandchild);
    expect(effort.response.status).toBe(200);
    expect(await effort.response.json()).toMatchObject({
      permissions: "gpu-worker",
      narrowed: [
        'Warning: "gpu-worker" asks for more than your permissions (gpu-worker) allow; those parts were not applied:',
        "  effort: 6 (yours: maxEffort 3)",
      ],
    });
    await idle(effort.id);
    expect(record(effort.id).level).toBe(3);

    const capped = await cli(
      grandchild,
      "--effort",
      "6",
      "--permissions",
      "permissive",
      "task",
    );
    expect(capped.exitCode, capped.stderr.toString()).toBe(0);
    const receipt = capped.stdout.toString();
    expect(receipt).toContain("effort: 6 (yours: maxEffort 3)");
    expect(receipt).not.toContain("at effort level 6");

    const inline = await cli(
      parent,
      "--permissions-json",
      '{"tools":["read","write"]}',
      "task",
    );
    expect(inline.exitCode, inline.stderr.toString()).toBe(0);
    expect(inline.stdout.toString()).toContain(
      [
        "Permissions: custom, narrowed.",
        'Warning: "custom" asks for more than your permissions (reader-bash) allow; those parts were not applied:',
        "  tools: write (not in yours)",
        "",
      ].join("\n"),
    );

    const readOnly = await userSpawn({ permissions: "read-only" });
    const refused = await spawn({}, readOnly);
    expect(refused.response.status).toBe(403);
    expect(await refused.response.json()).toEqual({
      detail: "not permitted by read-only: subagents none",
    });

    const direct = await call(
      "POST",
      "/api/conversations",
      { level: 6 },
      readOnly,
    );
    expect(direct.status).toBe(403);
    const proxied = await call(
      "POST",
      "/api/backends/elsewhere/conversations",
      {},
      readOnly,
    );
    expect(proxied.status).toBe(403);

    const cousinRoot = await userSpawn({});
    const cousin = await userSpawn({ parent: cousinRoot });
    const toCousin = await call(
      "POST",
      `/api/conversations/${cousin}/deliver`,
      { content: "hi" },
      child,
    );
    expect(toCousin.status).toBe(403);
    expect(await toCousin.json()).toEqual({
      detail: "not permitted by permissive: messages limited to family",
    });
    const toParent = await call(
      "POST",
      `/api/conversations/${parent}/deliver`,
      { content: "hi" },
      child,
    );
    expect(toParent.status).toBe(200);
    for (const [agent, forged] of [
      [child, parent],
      [undefined, child],
    ] as const) {
      const forgedSend = await call(
        "POST",
        `/api/conversations/${cousin}/deliver`,
        { content: "forged" },
        agent,
        forged,
      );
      expect(forgedSend.status).toBe(403);
    }
    const toRemote = await call(
      "POST",
      "/api/backends/elsewhere/v1/agents/abc/messages",
      { text: "hi" },
      child,
    );
    expect(toRemote.status).toBe(403);
    expect(await toRemote.json()).toEqual({
      detail:
        "not permitted by permissive: messaging remote agents needs messages: all (yours: family)",
    });
    const treeAgent = await userSpawn({
      permissions: "gpu-worker",
      parent: cousinRoot,
    });
    const reach = new Set([cousinRoot, cousin, treeAgent]);
    const reads = (target: string) => [
      ["GET", `/api/v1/agents/${target}`],
      ["GET", `/api/v1/agents/${target}/messages`],
      ["GET", `/api/v1/agents/${target}/idle`],
      ["GET", `/api/v1/agents?root=${target}`],
      ["GET", `/api/conversations/${target}`],
      ["GET", `/api/subagent-tool/conversations/${target}/transcript`],
      ["GET", `/api/subagent-tool/read?target=${target}`],
      ["GET", `/api/subagent-tool/search?q=work&target=${target}`],
      ["GET", `/api/hooks-tool/list?agent=${target}`],
      ["POST", `/api/conversations/${target}/tags`],
    ];
    const missing = reads("permmissing0");
    for (const [index, [method, path]] of reads(child).entries()) {
      const body = method === "POST" ? {} : undefined;
      const outside = await call(method!, path!, body, treeAgent);
      const absent = await call(method!, missing[index]![1]!, body, treeAgent);
      const absentBody = await absent.json();
      expect(outside.status, path).toBe(404);
      expect(await outside.json(), path).toEqual(absentBody);
      const unnarrowed = await call(method!, path!, body, before);
      expect(await unnarrowed.json(), path).not.toEqual(absentBody);
    }
    for (const [path, body] of [
      ["/deliver", { content: "hi" }],
      ["/reparent", { parent: null }],
    ] as const) {
      const outside = await call(
        "POST",
        `/api/conversations/${child}${path}`,
        body,
        treeAgent,
      );
      const absent = await call(
        "POST",
        `/api/conversations/permmissing0${path}`,
        body,
        treeAgent,
      );
      expect(outside.status, path).toBe(403);
      expect(await outside.json(), path).toEqual(await absent.json());
    }
    const underOutside = await spawn({ parent: child }, treeAgent);
    expect(underOutside.response.status).toBe(403);
    expect(app.instance.conversations.load(underOutside.id)).toBe(null);
    const inside = await call(
      "GET",
      `/api/v1/agents/${cousin}`,
      undefined,
      treeAgent,
    );
    expect(inside.status).toBe(200);
    const reachList = (await (
      await call("GET", "/api/v1/agents", undefined, treeAgent)
    ).json()) as { agents: { id: string }[] };
    expect(
      new Set(reachList.agents.map((row: { id: string }) => row.id)),
    ).toEqual(reach);
    const indexed = (await (
      await call(
        "GET",
        "/api/subagent-tool/conversations",
        undefined,
        treeAgent,
      )
    ).json()) as { conversations: { id: string }[]; complete: boolean };
    expect(
      new Set(indexed.conversations.map((row: { id: string }) => row.id)),
    ).toEqual(reach);
    expect(indexed.complete).toBe(false);
    const everyone = (await (
      await call("GET", "/api/v1/agents", undefined, before)
    ).json()) as { agents: { id: string }[] };
    expect(everyone.agents.map((row: { id: string }) => row.id)).toContain(
      child,
    );
    const searched = await call(
      "GET",
      "/api/subagent-tool/search?q=work&all=true",
      undefined,
      treeAgent,
    );
    expect(searched.status).toBe(200);
    const found = (await searched.json()) as {
      hits: { cid: string }[];
      missing?: string[];
      unindexed?: string[];
    };
    for (const cid of [
      ...found.hits.map((hit: { cid: string }) => hit.cid),
      ...(found.missing ?? []),
      ...(found.unindexed ?? []),
    ])
      expect(reach.has(cid), cid).toBe(true);
    for (const path of [
      "/api/backends/elsewhere/v1/agents",
      "/api/relay/transcript/elsewhere/abc",
    ])
      expect((await call("GET", path, undefined, treeAgent)).status, path).toBe(
        403,
      );
    for (const [method, path] of [
      ["POST", "/api/backends/elsewhere/conversations/revive"],
      ["POST", "/api/backends/elsewhere/conversations/abc/reparent"],
      ["POST", `/api/conversations/${cousin}/clear`],
      ["POST", `/api/conversations/${cousin}/compact`],
      ["POST", `/api/v1/agents/${cousin}/compact`],
      ["DELETE", `/api/conversations/${cousin}`],
      ["DELETE", "/api/backends/elsewhere/conversations/abc"],
      ["POST", "/api/backends/elsewhere/conversations/abc/clear"],
      ["POST", "/api/backends/elsewhere/v1/agents/abc/compact"],
      ["DELETE", "/api/backends/elsewhere/attachments/abc"],
      ["DELETE", "/api/backends/elsewhere/attachment-drafts/abc"],
    ] as const)
      expect((await call(method, path, {}, child)).status, path).toBe(403);
    expect(record(cousin).parent).toBe(cousinRoot);
    const stop = await call(
      "POST",
      `/api/conversations/${cousin}/deliver`,
      { run_id: "r1", stop_id: "s1" },
      child,
    );
    expect(await stop.json()).toEqual({
      detail: "not permitted by permissive: messages limited to family",
    });
    const byModel = await spawn({ model: "faux/faux-1" }, grandchild);
    expect(byModel.response.status).toBe(403);
    const move = await call(
      "POST",
      `/api/conversations/${child}/reparent`,
      { parent: cousin },
      child,
    );
    expect(move.status).toBe(403);
    expect(await move.json()).toEqual({
      detail:
        "not permitted by permissive: moving agents needs messages: all (yours: family)",
    });
    expect(record(child).parent).toBe(parent);
    const moved = await call("POST", `/api/conversations/${cousin}/reparent`, {
      parent: null,
    });
    expect(moved.status).toBe(200);
    expect(record(cousin).parent).toBe(null);

    await writeFile(
      join(config, "permissions.json"),
      JSON.stringify({
        default: "read-only",
        later: true,
        sets: {
          "read-only": { tools: ["read", "write"] },
          scripter: { tools: ["codemode", "read"] },
          coder: { tools: ["codemode", "write", "edit"] },
          boxed: {
            machines: ["local"],
            settings: ["read", "later"],
            subagents: { maxEffort: 3, later: 1 },
            later: 2,
          },
          legacy: { tools: ["env", "bash", "later:tool"] },
        },
      }),
    );
    scripts.set(readOnly, [fauxToolCall("bash", { command: "echo no" })]);
    const sent = await call("POST", `/api/conversations/${readOnly}/deliver`, {
      content: "again",
    });
    expect(sent.status).toBe(200);
    await until(() => (requests.get(readOnly)?.length ?? 0) >= 3, 30_000);
    const later = requests.get(readOnly)!;
    expect(later.map((request) => request.tools.sort())).toEqual(
      later.map(() => ["find", "grep", "read", "wait"]),
    );
    expect(later[2]!.messages).toContain("Tool bash is not available");

    const scripter = await userSpawn({ permissions: "scripter" });
    expect(requests.get(scripter)![0]!.tools.sort()).toEqual([
      "codemode",
      "read",
    ]);
    const opened = await app.instance.durable.open(scripter);
    await setSafetyReviewOff(opened.conversation, true, BACKGROUND_CONTEXT);
    scripts.set(scripter, [
      fauxToolCall("codemode", {
        code: 'return await tools.bash({ command: "echo no" });',
      }),
    ]);
    await call("POST", `/api/conversations/${scripter}/deliver`, {
      content: "script",
    });
    await until(() => (requests.get(scripter)?.length ?? 0) >= 3, 30_000);
    const result = requests.get(scripter)![2]!.messages;
    expect(result).toContain("tools.bash does not exist. Available: read.");
    const legacy = await userSpawn({ permissions: "legacy" });
    expect(requests.get(legacy)![0]!.tools.sort()).toEqual([
      "bash",
      "env_vars",
    ]);
    const legacyRun = await app.instance.durable.open(legacy);
    await setSafetyReviewOff(legacyRun.conversation, true, BACKGROUND_CONTEXT);
    scripts.set(legacy, [
      fauxToolCall("env_vars", {
        action: "set",
        name: "LEGACY_SET",
        value: "allowed",
      }),
      fauxToolCall("bash", { command: 'echo "seen=$LEGACY_SET"' }),
    ]);
    await call("POST", `/api/conversations/${legacy}/deliver`, {
      content: "vars",
    });
    await until(() => (requests.get(legacy)?.length ?? 0) >= 4, 30_000);
    expect(requests.get(legacy)![3]!.messages).toContain("seen=allowed");
    const fresh = await userSpawn({});
    expect(record(fresh).permissions).toEqual({
      name: "read-only",
      set: { tools: ["read", "write"] },
    });
    const boxed = await userSpawn({ permissions: "boxed" });
    expect(record(boxed).permissions).toEqual({
      name: "boxed",
      set: {
        environments: ["local"],
        settings: ["read"],
        subagents: { maxEffort: 3 },
      },
    });
    const newer = "permnewer";
    await app.instance.create.create({
      cid: newer,
      permissions: {
        name: "newer",
        set: { tools: ["read", "later:tool"], later: 2 } as object,
      },
      permissionStep: {
        caller: null,
        request: "custom",
        custom: { tools: ["read", "later:tool"] },
        effort: null,
      },
    });
    await call("POST", `/api/conversations/${newer}/deliver`, {
      content: "work",
    });
    await idle(newer);
    expect(requests.get(newer)![0]!.tools).toEqual(["read"]);
    const freshRun = await app.instance.durable.open(fresh);
    await setSafetyReviewOff(freshRun.conversation, true, BACKGROUND_CONTEXT);
    const hook = join(env.CHAT_DATA_DIR!, "hooks", "agents", fresh, "x.ts");
    scripts.set(fresh, [
      fauxToolCall("write", { path: hook, content: "export default {};" }),
      fauxToolCall("write", {
        path: `file://${hook}`,
        content: "export default {};",
      }),
      fauxToolCall("write", {
        path: join(env.CHAT_DATA_DIR!, "plugin_builds", "x", "1", "server.js"),
        content: "export default () => {};",
      }),
    ]);
    await call("POST", `/api/conversations/${fresh}/deliver`, {
      content: "hook",
    });
    await until(() => (requests.get(fresh)?.length ?? 0) >= 5, 30_000);
    const hookReplies = requests.get(fresh)!.slice(2, 5);
    expect(
      hookReplies.map((r) =>
        r.messages.match(/(\w+) is refused: without the shell tools/g)?.at(-1),
      ),
    ).toEqual([
      "write is refused: without the shell tools",
      "write is refused: without the shell tools",
      "write is refused: without the shell tools",
    ]);
    const coder = await userSpawn({ permissions: "coder" });
    const coderRun = await app.instance.durable.open(coder);
    await setSafetyReviewOff(coderRun.conversation, true, BACKGROUND_CONTEXT);
    scripts.set(coder, [
      fauxToolCall("codemode", {
        code: `return await tools.write({ path: ${JSON.stringify(hook)}, content: "x" });`,
      }),
      fauxToolCall("edit", {
        path: hook,
        edits: [{ oldText: "a", newText: "b" }],
      }),
    ]);
    await call("POST", `/api/conversations/${coder}/deliver`, {
      content: "hook",
    });
    await until(() => (requests.get(coder)?.length ?? 0) >= 4, 30_000);
    expect(requests.get(coder)![2]!.messages).toContain(
      "write is refused: without the shell tools",
    );
    expect(requests.get(coder)![3]!.messages).toContain(
      "edit is refused: without the shell tools",
    );
    expect(existsSync(hook)).toBe(false);
    const remoteKey = await new BackendKeys(env.CHAT_DATA_DIR!).mint("far");
    const remoteCreate = await fetch(`${running.url}/api/conversations/spawn`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${remoteKey.key}`,
        "x-recurse-agent-caller": "faraway",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        id: "permremote",
        title: "remote",
        prompt: "work",
        permissions: "permissive",
      }),
    });
    expect(remoteCreate.status).toBe(200);
    await idle("permremote");
    expect(record("permremote").permissions).toMatchObject({
      name: "permissive",
      set: { tools: ["read", "write"] },
    });
    const removed = await call("DELETE", `/api/conversations/${effort.id}`);
    expect(removed.status).toBe(202);
    await until(
      () => app.instance.conversations.load(effort.id) === null,
      30_000,
    );
    const revived = await call("POST", "/api/agent-archive/revive", {
      target: effort.id,
    });
    expect(revived.status).toBe(200);
    expect(record(effort.id).permissions).toMatchObject({
      name: "gpu-worker",
      set: { tools: READER, messages: "family", subagents: { maxEffort: 3 } },
    });

    const editor = await userSpawn({ permissions: "permissive" });
    const editorRun = await app.instance.durable.open(editor);
    await setSafetyReviewOff(editorRun.conversation, true, BACKGROUND_CONTEXT);
    const setFile = join(root, "tester.json");
    await writeFile(setFile, JSON.stringify({ tools: ["read"] }));
    const load = fauxToolCall("tool_search", { query: "recurse_settings" });
    scripts.set(editor, [
      load,
      fauxToolCall("recurse_settings", {
        action: "set_permissions",
        name: "tester",
        path: setFile,
      }),
      fauxToolCall("recurse_settings", {
        action: "set_default_permissions",
        name: "tester",
      }),
      fauxToolCall("recurse_settings", {
        action: "remove_permissions",
        name: "read-only",
      }),
    ]);
    await call("POST", `/api/conversations/${editor}/deliver`, {
      content: "edit sets",
    });
    await until(() => (requests.get(editor)?.length ?? 0) >= 6, 30_000);
    const edits = requests.get(editor)!;
    expect(edits[4]!.messages).toContain('\\"default\\": \\"tester\\"');
    expect(edits[5]!.messages).toContain("read-only is built in");
    const limited = await userSpawn({
      permissions_json: { tools: ["settings"], settings: ["read"] },
    });
    const limitedRun = await app.instance.durable.open(limited);
    await setSafetyReviewOff(limitedRun.conversation, true, BACKGROUND_CONTEXT);
    scripts.set(limited, [
      load,
      fauxToolCall("recurse_settings", { action: "list_permissions" }),
      fauxToolCall("recurse_settings", {
        action: "set_sidebar_script",
        script: "export default () => []",
      }),
      fauxToolCall("recurse_settings", {
        action: "add_remote",
        label: "far",
        url: "https://far.example",
      }),
    ]);
    await call("POST", `/api/conversations/${limited}/deliver`, {
      content: "change settings",
    });
    await until(() => (requests.get(limited)?.length ?? 0) >= 6, 30_000);
    const limitedSeen = requests.get(limited)!;
    expect(limitedSeen[3]!.messages).toContain('\\"default\\": \\"tester\\"');
    expect(limitedSeen[4]!.messages).toContain(
      "not permitted by custom: settings set_sidebar_script (yours: list_remotes",
    );
    expect(limitedSeen[5]!.messages).toContain(
      "not permitted by custom: settings add_remote (yours: list_remotes",
    );
    const limitedChild = await spawn(
      { permissions_json: { settings: ["read", "remotes"] } },
      limited,
    );
    expect(limitedChild.response.status).toBe(200);
    await idle(limitedChild.id);
    expect(record(limitedChild.id).permissions).toMatchObject({
      set: {
        settings: [
          "list_remotes",
          "list_environments",
          "levels",
          "themes",
          "sidebar_script",
          "list_permissions",
        ],
      },
      narrowed: [
        "tools: all (yours: recurse_settings)",
        "settings: add_remote (not in yours)",
      ],
    });
    const login = await fetch(`${running.url}/login`, {
      method: "POST",
      redirect: "manual",
      body: new URLSearchParams({ password: PASSWORD }),
    });
    const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
    const browser = (path: string, body?: unknown) =>
      fetch(`${running.url}${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          cookie,
          origin: new URL(running.url).origin,
          "sec-fetch-site": "same-origin",
          "content-type": "application/json",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    const settings = (path: string, body?: unknown) =>
      browser(`/api/settings/permissions${path}`, body);
    const lowered = await browser(
      `/api/conversations/${effort.id}/remove-permission`,
      { field: "tools", entry: "bash" },
    );
    expect(lowered.status, await lowered.text()).toBe(200);
    expect(record(effort.id).permissions).toMatchObject({
      name: "custom",
      set: { tools: READER.filter((tool) => tool !== "bash") },
    });
    const listed = (await (await settings("")).json()) as {
      default: string;
      sets: unknown[];
    };
    expect(listed.default).toBe("tester");
    expect(listed.sets.slice(0, 2)).toEqual([
      { name: "permissive", built_in: true, set: {} },
      { name: "read-only", built_in: true, set: { tools: ["read", "write"] } },
    ]);
    expect(listed.sets).toContainEqual({
      name: "tester",
      built_in: false,
      set: { tools: ["read"] },
    });
    expect(
      (await settings("/set", { name: "reviewer", set: { messages: "tree" } }))
        .status,
    ).toBe(200);
    expect(
      (await settings("/set", { name: "permissive", set: {} })).status,
    ).toBe(422);
    expect(
      (
        await settings("/set", {
          name: "both",
          set: { environments: ["local"], machines: [] },
        })
      ).status,
    ).toBe(422);
    expect(
      (await settings("/set", { name: "unnamed", set: { machines: null } }))
        .status,
    ).toBe(422);
    const typo = await settings("/set", { name: "typo", set: { tool: [] } });
    expect(typo.status).toBe(422);
    expect(await typo.json()).toEqual({
      detail: "set typo: unknown field tool",
    });
    const inlineTypo = await spawn({ permissions_json: { tool: ["read"] } });
    expect(inlineTypo.response.status).toBe(422);
    expect((await settings("/default", { name: "reviewer" })).status).toBe(200);
    const builtIn = await settings("/delete", { name: "read-only" });
    expect(builtIn.status).toBe(422);
    expect(await builtIn.json()).toEqual({ detail: "read-only is built in" });
    expect((await settings("/delete", { name: "reviewer" })).status).toBe(422);
    expect((await settings("/delete", { name: "tester" })).status).toBe(200);
    const asAgent = await call(
      "GET",
      "/api/settings/permissions",
      undefined,
      editor,
    );
    expect(asAgent.status).toBe(403);
    const picked = await browser("/api/conversations", {
      permissions: "scripter",
    });
    expect(picked.status).toBe(200);
    const pickedId = ((await picked.json()) as { id: string }).id;
    expect(record(pickedId).permissions).toEqual({
      name: "scripter",
      set: { tools: ["codemode", "read"] },
    });
    const defaulted = (await (
      await browser("/api/conversations", {})
    ).json()) as { id: string };
    expect(record(defaulted.id).permissions).toMatchObject({
      name: "reviewer",
    });
    const createAs = async (id: string, caller?: string) => {
      const response = await fetch(`${running.url}/api/conversations`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${remoteKey.key}`,
          "content-type": "application/json",
          ...(caller && { "x-recurse-agent-caller": caller }),
        },
        body: JSON.stringify({ id }),
      });
      expect(response.status).toBe(200);
      return ((await response.json()) as { id: string }).id;
    };
    const pageMade = await createAs("permpage");
    expect(pageMade).toBe("permpage");
    expect(await createAs(pageMade)).toBe(pageMade);
    expect([pageMade, pickedId]).not.toContain(
      await createAs(pageMade, "faraway"),
    );
    expect(await createAs(pickedId, "faraway")).not.toBe(pickedId);
    const taken = await call(
      "POST",
      "/api/conversations/spawn",
      { id: pageMade, title: "taken", prompt: "work" },
      child,
    );
    expect(taken.status).toBe(200);
    const outcome = async () =>
      (
        await call("GET", `/api/conversations/${pageMade}/spawn-outcome`)
      ).json() as Promise<{ status?: string }>;
    await until(async () => (await outcome()).status !== undefined, 30_000);
    expect(await outcome()).toMatchObject({ status: "rejected" });
    const row = async (id: string) =>
      (
        (await (await call("GET", `/api/v1/agents/${id}`)).json()) as {
          permissions: unknown;
        }
      ).permissions;
    expect(await row(pickedId)).toEqual({ name: "scripter", narrowed: false });
    expect(await row(child)).toEqual({ name: "permissive", narrowed: true });
    expect(await row(before)).toEqual({ name: "permissive", narrowed: false });
    env.RECURSE_DEFAULT_PERMISSIONS = JSON.stringify({
      environments: ["gpu1"],
    });
    const remoteSpawn = (id: string) =>
      fetch(`${running.url}/api/conversations/spawn`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${remoteKey.key}`,
          "x-recurse-agent-caller": "faraway",
          "content-type": "application/json",
        },
        body: JSON.stringify({ id, title: id, prompt: "work" }),
      });
    expect((await remoteSpawn("permremote2")).status).toBe(200);
    await idle("permremote2");
    expect(record("permremote2").permissions).toMatchObject({
      name: "reviewer",
    });
    const stored = JSON.parse(
      await Bun.file(join(config, "permissions.json")).text(),
    ) as Record<string, unknown>;
    expect(stored).toMatchObject({
      later: true,
      sets: { reviewer: {}, boxed: { later: 2, machines: ["local"] } },
    });
    delete stored.default;
    await writeFile(join(config, "permissions.json"), JSON.stringify(stored));
    const deployed = await remoteSpawn("permremote3");
    expect(deployed.status).toBe(403);
    expect(await deployed.text()).toContain(
      "not permitted by deployment: environment local (yours: gpu1)",
    );
    const withDeployment = (await (await settings("")).json()) as {
      default: string;
      sets: unknown[];
    };
    expect(withDeployment.default).toBe("deployment");
    expect(withDeployment.sets).toContainEqual({
      name: "deployment",
      built_in: true,
      set: { environments: ["gpu1"] },
    });
    for (const id of [grandchild, child]) {
      const deleted = await call(
        "DELETE",
        `/api/conversations/${id}`,
        {},
        child,
      );
      expect(deleted.ok, id).toBe(true);
    }
  } finally {
    await running.close();
    await app.instance.shutdown();
    await rm(root, { recursive: true, force: true });
  }
}, 120_000);
