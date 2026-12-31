import { expect, test } from "bun:test";
import { ensureAgentToken } from "../../src/auth/agent_token";
import { chmod, stat } from "node:fs/promises";
import { retireTemp } from "./fixtures/retire_temp";
import { join } from "node:path";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { TSchema } from "typebox";
import { Value } from "typebox/value";
import { setSafetyReviewOff } from "../../src/safety/durable";
import { buildApp, WebLogSink } from "../../src/web/app";
import { apiRequest } from "../../src/shared/api";
import { pluginApi } from "../../src/shared/plugin_api";
import { apiSchema, type AgentStatus } from "../../src/shared/api_v1_schema";
import { held, until as waitFor } from "./fixtures/durable_host/host";
import { seedPiModelList } from "./pi_model_list_fixture";
import { appWorld, PASSWORD } from "./web_app_support";
import snapshot from "./fixtures/api_v1/revisions/20.json";

// Feature: #4493 Validate combined changes before updating an agent and restore it through v1.
test("v1 agent changes validate the whole request and preserve a restored agent", async () => {
  const { root, env } = appWorld();
  const app = await buildApp({ env, sink: new WebLogSink(() => {}) });
  const changed: string[] = [];
  const unsubscribe = app.instance.events.subscribe((event) =>
    changed.push(event.type),
  );
  seedPiModelList(join(root, "data", "config"));
  const running = await app.serve({ port: 0 });
  try {
    const { instance } = app;
    await waitFor(
      () =>
        instance.lifecycle.readinessSnapshot().ready &&
        instance.treeView.ready(),
    );
    const parent = String(
      (await instance.create.create({ title: "Parent" })).id,
    );
    const api = pluginApi("sample", (path, init) =>
      fetch(running.url + path, init),
    );
    for (const path of ["..", "sub/%2E.", "a\\.\\b", "%2e%2fchild"]) {
      const params = { id: parent, path };
      expect(() =>
        apiRequest("DELETE /api/v1/agents/{id}/files/{path:path}", { params }),
      ).toThrow("Invalid path");
      await expect(
        api("DELETE /agents/{id}/files/{path}", params),
      ).rejects.toThrow("Invalid path");
    }
    const normalized = await fetch(
      `${running.url}/api/v1/agents/${parent}/files/..`,
      { method: "DELETE" },
    );
    expect(normalized.status).toBe(404);
    const post = await fetch(
      `${running.url}/api/v1/agents/${parent}/messages/`,
      { method: "POST", redirect: "manual" },
    );
    expect(post.status).toBe(307);
    expect(await normalized.json()).toMatchObject({ code: "not_found" });
    expect(await api("GET /agents/{id}", { id: parent })).toMatchObject({
      id: parent,
    });
    const events = `${running.url}/api/v1/events`;
    changed.length = 0;
    const branding = await fetch(`${running.url}/api/settings/branding`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "New name" }),
    });
    expect(branding.ok).toBe(true);
    await waitFor(() => changed.includes("setting.changed"));
    changed.length = 0;
    const patched = await fetch(`${running.url}/api/v1/settings/branding`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ values: { name: "Patched name" } }),
    });
    expect(patched.ok).toBe(true);
    await waitFor(() => changed.includes("setting.changed"));
    expect(changed.filter((type) => type === "setting.changed")).toHaveLength(
      1,
    );
    unsubscribe();
    const stream = await fetch(`${events}?agent=${parent}`);
    expect(stream.status).toBe(200);
    const id = String((await instance.create.create({ title: "Original" })).id);
    const request = (path: string, method = "POST", body?: unknown) =>
      fetch(`${running.url}/api/v1/agents/${path}`, {
        method,
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    for (const invalid of [
      { parent: id },
      { model: "not-a-real-model" },
      { permissions: "not-a-set" },
      { taken_over: true },
    ]) {
      const response = await request(id, "PATCH", {
        title: "Wrong",
        safety_review: false,
        ...invalid,
      });
      expect(response.status).toBe(422);
      expect(instance.conversations.load(id)?.title).toBe("Original");
      expect(instance.conversations.load(id)?.safety_off).not.toBe(true);
    }
    const patch = await request(id, "PATCH", {
      title: "Updated",
      parent,
      effort: 2,
      permissions: "read-only",
      taken_over: true,
      safety_review: true,
    });
    expect(patch.status).toBe(200);
    expect(instance.conversations.load(id)).toMatchObject({
      title: "Updated",
      parent,
      taken_over: true,
      permissions: { name: "read-only" },
      pending_model: { level: 2 },
    });
    expect(
      (
        await request(id, "PATCH", {
          permissions: { remove: { field: "tools", entry: "grep" } },
        })
      ).status,
    ).toBe(200);
    expect((await request(`${id}/stop`)).status).toBe(200);
    const limited = String(
      (
        await instance.create.create({
          parent,
          permissions: { name: "custom", set: { messages: "tree" } },
        })
      ).id,
    );
    const headers = {
      "x-loopback-token": await ensureAgentToken(env.CHAT_DATA_DIR!, limited),
      "x-recurse-agent": limited,
    };
    const outside = await instance.create.create({ title: "Outside" });
    expect(
      (await fetch(`${events}?agent=${outside.id}`, { headers })).status,
    ).toBe(404);
    expect((await request(id, "PATCH", { parent: outside.id })).status).toBe(
      200,
    );
    expect((await request(id, "PATCH", { parent })).status).toBe(200);
    for (const agent of [limited, parent]) {
      const denied = await fetch(
        `${running.url}/api/v1/agents/${parent}/side-conversations`,
        {
          method: "POST",
          headers: {
            "x-loopback-token": await ensureAgentToken(
              env.CHAT_DATA_DIR!,
              agent,
            ),
          },
        },
      );
      expect(denied.status).toBe(403);
      expect(await denied.json()).toMatchObject({
        detail: "Agents cannot start side conversations.",
      });
    }
    const side = await request(`${parent}/side-conversations`, "POST", {});
    expect(side.status).toBe(201);
    const { id: fork } = (await side.json()) as { id: string };
    const refused = await request(`${fork}/clear`);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({
      detail: "a side conversation cannot be cleared",
    });
    expect((await request(`${fork}/promote`)).status).toBe(202);
    await waitFor(async () => {
      const row = await request(fork, "GET");
      return row.ok && !((await row.json()) as AgentStatus).side_of;
    });
    expect((await request(`${fork}/clear`)).status).toBe(200);
    await instance.durable.open(id);
    expect((await request(id, "DELETE")).status).toBe(202);
    await waitFor(async () => (await request(id, "GET")).status === 404);
    await waitFor(async () => {
      const restored = await request(`${id}/restore`, "POST", { parent });
      if (restored.status === 404) return false;
      expect(restored.status).toBe(200);
      expect(await restored.json()).toMatchObject({
        agent: { id, parent, title: "Updated" },
      });
      return true;
    });
    const reader = stream.body!.getReader();
    const decoder = new TextDecoder();
    let data = "";
    while (!data.includes('"agent.restored"') || !data.endsWith("\n\n")) {
      const chunk = await reader.read();
      if (chunk.done) throw new Error("event stream ended early");
      data += decoder.decode(chunk.value, { stream: true });
    }
    await reader.cancel();
    const frames = Array.from(data.matchAll(/^data: (.*)$/gm), ([, line]) =>
      JSON.parse(line!),
    );
    for (const frame of frames)
      expect(
        Value.Check(apiSchema.routes["GET /api/v1/events"].response, frame),
      ).toBe(true);
    expect(frames[0]).toEqual({ type: "refresh" });
    expect(
      frames.filter((frame) => frame.agent === id).map((frame) => frame.type),
    ).toEqual([
      "agent.moved",
      "agent.renamed",
      "agent.moved",
      "agent.moved",
      "agent.deleted",
      "agent.restored",
    ]);
    expect(frames).toContainEqual({ type: "agent.created", agent: limited });
    expect(data).not.toContain(String(outside.id));
    expect(data).not.toContain("setting.changed");
    expect(changed).not.toContain("agent.created");
  } finally {
    await running.close();
    await app.instance.shutdown();
    await retireTemp(root);
  }
});

async function checkAccount(
  url: string,
  token: string,
  agent: string,
  limitedToken: string,
  ladderFile: string,
  dataDir: string,
) {
  const login = await fetch(`${url}/login`, {
    method: "POST",
    redirect: "manual",
    body: new URLSearchParams({ password: PASSWORD }),
  });
  const owner = { cookie: login.headers.get("set-cookie")!.split(";")[0]! };
  const loopback = { "x-loopback-token": token };
  const request = async (
    path: string,
    method = "GET",
    body?: unknown,
    headers: Record<string, string> = owner,
    expected = 200,
  ) => {
    const response = await fetch(`${url}/api/v1${path}`, {
      method,
      headers: { ...headers, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    expect(response.status, `${method} ${path}`).toBe(expected);
    const reply = await response.json();
    if (response.ok) {
      const key = `${method} /api/v1${path
        .replace(/\/settings\/[^/]+$/, "/settings/{name}")
        .replace(/\/plugins\/[^/]+\/[^/]+$/, "/plugins/{name}/{function}")
        .replace(/\/plugins\/[^/]+/, "/plugins/{name}")
        .replace(/\/providers\/[^/]+\//, "/providers/{name}/")
        .replace(/\/(share-links|api-keys)\/[^/]+$/, "/$1/{id}")
        .replace(
          /\/remotes\/[^/]+/,
          "/remotes/{label}",
        )}` as keyof typeof apiSchema.routes;
      expect(Value.Check(apiSchema.routes[key].response, reply), key).toBe(
        true,
      );
    }
    return reply as Record<string, unknown>;
  };
  expect(await request("/access")).toEqual({
    proxy_login: null,
    two_factor: false,
  });
  await request(
    "/access/password",
    "PUT",
    { current: "wrong", new: "long-new-password" },
    owner,
    422,
  );
  await request(
    "/access/two-factor",
    "PUT",
    { action: "setup", password: "wrong" },
    owner,
    422,
  );
  const minted = await request("/access/api-keys", "POST", {
    name: "test",
    agent,
  });
  expect(JSON.stringify(await request("/access/api-keys"))).not.toContain(
    minted.key as string,
  );
  const apiKey = { authorization: `Bearer ${minted.key}` };
  for (const path of [
    "/access",
    "/providers",
    "/models",
    "/settings",
    "/plugins",
    "/update",
    "/remotes",
    "/events",
  ])
    await request(path, "GET", undefined, apiKey, 403);
  for (const headers of [apiKey, loopback])
    await request("/remotes/remote/sign-in", "POST", { url }, headers, 403);
  await request(`/access/api-keys/${minted.id}`, "DELETE");
  await request(
    `/access/api-keys/${minted.id}`,
    "DELETE",
    undefined,
    owner,
    404,
  );
  const link = await request("/access/share-links", "POST", {
    label: "read",
    agent,
  });
  const links = await request("/access/share-links");
  expect(JSON.stringify(links)).not.toContain(link.path as string);
  await request(`/access/share-links/${link.id}`, "DELETE");
  await request("/access/connections");
  await request("/access/connections/missing", "DELETE", undefined, owner, 404);
  for (const path of [
    "/access",
    "/access/api-keys",
    "/access/share-links",
    "/access/connections",
  ])
    await request(path, "GET", undefined, loopback, 403);
  const review = "/plugins/safety-review";
  const limited = { "x-loopback-token": limitedToken };
  await request(review, "PATCH", { on: false }, limited, 403);
  await request(review, "PATCH", { on: false }, loopback);
  for (const field of ["safety_review", "permissions", "taken_over"])
    await request(
      `/agents/${agent}`,
      "PATCH",
      { [field]: false },
      loopback,
      403,
    );
  await request(review, "PATCH", { on: true }, loopback);
  await request("/access/password", "PUT", {}, loopback, 403);
  await request("/access/two-factor", "PUT", {}, loopback, 403);
  for (const method of ["POST", "DELETE"])
    await request("/providers/openai/sign-in", method, {}, loopback, 403);
  await request("/providers/unknown/sign-in", "POST", {}, owner, 404);
  await request(
    "/providers/chatgpt/sign-in",
    "POST",
    { key: "test" },
    owner,
    422,
  );
  const loginLink = await request("/providers/claude/sign-in", "POST", {});
  expect(loginLink.redirect_url).toBeString();
  expect(loginLink).not.toHaveProperty("redirectUrl");
  await request("/providers/openai/sign-in", "POST", {
    key: "test-platform-key",
  });
  const { providers } = await request("/providers", "GET", undefined, loopback);
  expect(providers).toContainEqual(
    expect.objectContaining({ name: "openai", signed_in: true }),
  );
  expect(providers).toContainEqual(
    expect.objectContaining({ name: "chatgpt", signed_in: false }),
  );
  expect(JSON.stringify(providers)).not.toContain("test-platform-key");
  await request("/models", "GET", undefined, loopback);
  await request("/providers/openai/sign-in", "DELETE");
  await request("/update", "GET", undefined, loopback);
  await request("/update", "POST", undefined, owner, 409);
  await request(
    "/remotes",
    "POST",
    { label: "remote", url: "https://example.test", password: "test" },
    loopback,
    403,
  );
  await request(
    "/remotes",
    "POST",
    { label: "remote", url: "https://example.test" },
    loopback,
  );
  expect((await request("/remotes")).remotes).toContainEqual(
    expect.objectContaining({ label: "remote", state: "pending" }),
  );
  const settings = await request("/settings");
  expect(settings.settings).toContainEqual(
    expect.objectContaining({
      name: "idle-compaction",
      schema: expect.objectContaining({ title: "Compact idle conversations" }),
      values: { enabled: false, minimum_tokens: 120000 },
    }),
  );
  const patch = (
    name: string,
    values: unknown,
    headers: Record<string, string> = owner,
    status = 200,
  ) => request(`/settings/${name}`, "PATCH", { values }, headers, status);
  await request("/settings/missing", "GET", undefined, owner, 404);
  const source = join(ladderFile, "..", "..", "samples", "notes");
  await Bun.write(
    join(source, "plugin.json"),
    JSON.stringify({ name: "theme" }),
  );
  await Bun.write(join(source, "server.ts"), "export default ()=>{}");
  await request("/plugins", "POST", { from: source }, limited, 403);
  await request("/plugins/sandbox", "PATCH", { on: false }, limited, 403);
  await request("/plugins/sandbox", "PATCH", { on: false }, loopback, 403);
  await request("/plugins/sandbox", "DELETE", {}, loopback, 403);
  const apply = await fetch(`${url}/api/plugins-tool/sandbox/apply?on`, {
    method: "POST",
    headers: { ...loopback, "x-recurse-bundled-tool": "plugins" },
  });
  expect(await apply.json()).toMatchObject({
    detail:
      "Recurse already uses “sandbox”; choose another name for your plugin.",
  });
  await Bun.write(
    join(source, "plugin.json"),
    JSON.stringify({ name: "sandbox" }),
  );
  await request("/plugins", "POST", { from: source }, loopback, 422);
  await Bun.write(
    join(source, "plugin.json"),
    JSON.stringify({ name: "theme" }),
  );
  await request("/plugins", "POST", { from: source }, loopback);
  await Bun.write(
    join(source, "contract.ts"),
    "import {Type} from 'typebox'; export const settings=Type.Object({})",
  );
  expect(
    (await request("/plugins/theme", "PATCH", { update: true }, owner, 422))
      .detail,
  ).toContain("settings group called theme");
  await request("/plugins/theme", "DELETE", {}, loopback);
  await Bun.write(
    join(source, "plugin.json"),
    JSON.stringify({ name: "notes", title: "Notes" }),
  );
  const contract = join(source, "contract.ts");
  const declare = (fields: string) =>
    Bun.write(
      contract,
      `import {Type} from 'typebox'; import {contract,method} from "recurse/plugin"; export const settings=Type.Object({${fields}}); export const notes=contract("notes",{update:method(Type.Object({}),Type.Object({called:Type.Boolean()})),reply:method(Type.Object({}),Type.Any())})`,
    );
  await declare(
    `days: Type.Integer({default:7,title:'Days'}), key: Type.String({secret:true})`,
  );
  const provideNotes =
    'provide(notes,{update:()=>({called:true}),reply:()=>new Response("created",{status:201})});';
  await Bun.write(
    join(source, "server.ts"),
    `import {notes} from "./contract"; export default ({provide,route,settings})=>{${provideNotes}route('GET','/status',()=>Response.json([settings.days,settings.key==='private-value']))}`,
  );
  await Bun.write(
    join(source, "web.ts"),
    `export default ({settings})=>{document.title=String(settings.days)}`,
  );
  const installed = await request("/plugins", "POST", { from: source });
  expect(JSON.stringify(installed)).not.toContain(source);
  expect(await request("/plugins/notes/update", "POST", {})).toEqual({
    called: true,
  });
  expect(await request("/plugins/notes/reply", "POST", {})).toEqual({});
  await request("/plugins/notes", "PATCH", { on: false }, limited, 403);
  await request("/plugins/notes", "PATCH", { update: true }, limited, 403);
  await request("/plugins/notes", "DELETE", {}, limited, 403);
  expect(
    (
      await fetch(`${url}/api/plugins-tool/notes/apply`, {
        method: "POST",
        headers: { ...limited, "x-recurse-bundled-tool": "plugins" },
      })
    ).status,
  ).toBe(403);
  const update = (status = 200) =>
    request("/plugins/notes", "PATCH", { update: true }, loopback, status);
  expect(
    (await request("/plugins", "GET", undefined, limited)).plugins,
  ).toContainEqual(expect.objectContaining({ name: "notes", on: true }));
  const status = async () =>
    (await fetch(`${url}/plugins/notes/status`, { headers: owner })).json();
  expect(await status()).toEqual([7, false]);
  await patch("notes", { days: 8, key: 12 }, owner, 422);
  expect(await status()).toEqual([7, false]);
  expect(
    (await patch("notes", { days: 9, key: "private-value" })).values,
  ).toEqual({ days: 9, key: true });
  expect(await status()).toEqual([9, true]);
  expect(JSON.stringify(await request("/settings/notes"))).not.toContain(
    "private-value",
  );
  await request("/plugins/notes", "PATCH", { on: false });
  await request("/settings/notes", "GET", undefined, owner, 404);
  await request("/plugins/notes", "PATCH", { on: true });
  expect(await status()).toEqual([9, true]);
  await declare(`account: Type.Object({password: Type.String({secret:true})})`);
  expect((await update(422)).detail).toContain("account.password");
  expect(await status()).toEqual([9, true]);
  const stored = Bun.file(
    join(dataDir, "plugin_data", "notes", "settings.json"),
  );
  const original = await stored.text();
  expect(await stored.json()).toEqual({ days: 9 });
  const secretFile = join(dataDir, "plugin_data", "notes", "secrets.json");
  expect((await stat(secretFile)).mode & 0o777).toBe(0o600);
  await declare(`days: Type.Integer({default:"wrong"})`);
  expect((await update(422)).detail).toContain(
    "Invalid default for setting days",
  );
  await declare(
    `days: Type.String({default:'weekly'}),key: Type.String({secret:true})`,
  );
  await update();
  expect(await status()).toEqual(["weekly", true]);
  expect((await request("/settings/notes")).info).toMatchObject({
    note: expect.stringContaining("days"),
  });
  await patch("notes", { key: "private-value" });
  expect(await stored.text()).toBe(original);
  expect((await patch("notes", { days: "daily" })).info).toBeUndefined();
  expect(await status()).toEqual(["daily", true]);
  await Bun.write(stored, "{");
  await update();
  expect(await status()).toEqual(["weekly", true]);
  expect((await request("/settings/notes")).info).toMatchObject({
    note: expect.stringContaining("settings.json"),
  });
  expect(await stored.text()).toBe("{");
  await patch("notes", { days: "daily" });
  expect(await stored.json()).toEqual({ days: "daily" });
  await declare("other:Type.Boolean()");
  await update();
  expect((await patch("notes", { other: true })).values).toEqual({
    other: true,
  });
  await declare("days:Type.String(), key:Type.String({secret:true})");
  await update();
  expect(await status()).toEqual(["daily", true]);
  await declare("days:Type.String(), key:Type.String({default:'public'})");
  await update();
  expect((await request("/settings/notes")).values).toEqual({
    days: "daily",
    key: "public",
  });
  expect(await status()).toEqual(["daily", false]);
  await patch("notes", { days: "monthly" });
  await declare("days:Type.String(), key:Type.String({secret:true})");
  await update();
  expect(await status()).toEqual(["monthly", true]);
  const marker = join(dataDir, "plugin_data", "notes", "started");
  await Bun.write(
    join(source, "server.ts"),
    `import {notes} from "./contract";export default async ({provide,settings,route,dataDir})=>{
    ${provideNotes}
    await Bun.write(dataDir+"/started","1");
    while(!await Bun.file(dataDir+"/resume").exists()) await Bun.sleep(10);
    route("GET","/status",()=>Response.json(settings.days));
  }`,
  );
  const updating = update();
  await waitFor(() => Bun.file(marker).exists());
  await patch("notes", { days: "yearly" });
  await Bun.write(join(dataDir, "plugin_data", "notes", "resume"), "1");
  await updating;
  expect(await status()).toBe("yearly");
  await request("/plugins/notes", "DELETE");
  await request("/plugins/notes", "PATCH", { on: true }, owner, 404);
  await patch("idle-compaction", { enabled: true });
  expect(
    await patch("idle-compaction", { minimum_tokens: 45000 }),
  ).toMatchObject({ values: { enabled: true, minimum_tokens: 45000 } });
  expect(
    await patch(
      "idle-compaction",
      { enabled: false, minimum_tokens: 0 },
      owner,
      422,
    ),
  ).toMatchObject({ detail: expect.stringContaining("minimum_tokens") });
  expect(await request("/settings/idle-compaction")).toMatchObject({
    values: { enabled: true, minimum_tokens: 45000 },
  });
  await patch("idle-compaction", { enabled: false, minimum_tokens: 120000 });
  await patch("theme", { appearance: "wrong" }, owner, 422);
  await patch("theme", { unknown: true }, owner, 422);
  const custom = [
    {
      name: "Custom",
      background: "#101010",
      foreground: "#ffffff",
      palette: Array(16).fill("#999999"),
      css: "body { color: red; }",
    },
  ];
  await patch("theme", { custom }, limited);
  const page = await fetch(`${url}/api/settings/theme`, { headers: owner });
  expect(await page.json()).toMatchObject({ custom });
  await patch("theme", { custom: [] }, limited);
  const icon = btoa("<svg></svg>");
  expect(
    await patch("branding", { name: "Settings", icon }, limited),
  ).toMatchObject({ values: { name: "Settings", icon } });
  await request("/settings/branding", "GET", undefined, limited, 403);
  const renamed = await patch("branding", { name: "Renamed" }, limited);
  expect(renamed.values).toEqual({ name: "Renamed" });
  expect(renamed).not.toHaveProperty("info");
  expect((await request("/settings/branding")).values).toEqual({
    name: "Renamed",
    icon,
  });
  await patch("branding", { icon: null, name: null });
  const endpoint = "https://example.test/secret-endpoint";
  const subscription = {
    endpoint,
    keys: {
      auth: Buffer.alloc(16).toString("base64url"),
      p256dh: Buffer.alloc(65).toString("base64url"),
    },
  };
  expect((await patch("notifications", { subscription })).values).toEqual({
    subscription: true,
  });
  expect(JSON.stringify(await request("/settings"))).not.toContain(endpoint);
  expect(
    (await patch("notifications", { subscription: { endpoint, remove: true } }))
      .values,
  ).toEqual({});
  await patch("safety-review-model", { model: null }, loopback, 403);
  await patch("effort-levels", { default_level: 2 }, loopback, 403);
  const savedLevels = async () => (await Bun.file(ladderFile).json()).levels;
  await patch("effort-levels", { default_level: 2 });
  expect(await savedLevels()).toEqual({});
  const chosen = { model: "anthropic/claude-opus-5-5", reasoning: "high" };
  await patch("effort-levels", { levels: { 2: chosen } }, loopback);
  await patch("effort-levels", { levels: {} });
  expect(await savedLevels()).toEqual({ 2: chosen });
  const pageLevels = `${url}/api/settings/effort-levels`;
  const ladder = (await (
    await fetch(pageLevels, { headers: owner })
  ).json()) as { levels: Record<string, unknown> };
  delete ladder.levels["6"];
  const saved = await fetch(pageLevels, {
    method: "POST",
    headers: { ...owner, "content-type": "application/json" },
    body: JSON.stringify({
      default_level: 3,
      levels: { ...ladder.levels, 4: chosen },
    }),
  });
  expect(saved.status).toBe(200);
  expect(await savedLevels()).toEqual({ ...ladder.levels, 4: chosen });
  expect(await savedLevels()).not.toHaveProperty("6");
  await patch(
    "effort-levels",
    { levels: { 2: { model: "nonexistent", reasoning: "high" } } },
    loopback,
    422,
  );
  await patch("sidebar", { script: "not valid JavaScript!" }, limited, 403);
  await patch("sidebar", { script: "not valid JavaScript!" }, owner, 422);
  await patch("permissions", { default: "read-only" }, limited, 403);
  await patch("permissions", { default: "constructor" }, owner, 422);
  await patch(
    "permissions",
    { sets: { sample: { messages: "tree" } }, default: "missing" },
    owner,
    422,
  );
  expect((await request("/settings/permissions")).values).not.toHaveProperty(
    "sets.sample",
  );
  await patch(
    "permissions",
    { sets: { sample: { messages: "tree" } }, default: "sample" },
    loopback,
  );
  await patch("permissions", { sets: { sample: null }, default: "permissive" });
  await request("/update", "POST", undefined, limited, 403);
  await request("/remotes/remote/sync", "POST", {}, limited, 403);
  await request("/remotes/remote", "DELETE", undefined, limited, 403);
  await request("/remotes/remote/sync", "POST", {}, owner, 404);
  const notices = await fetch(`${url}/api/v1/events`, { headers: owner });
  expect(
    (await fetch(`${url}/logout`, { method: "POST", headers: owner })).status,
  ).toBe(200);
  expect(await notices.text()).toContain('"refresh"');
  await request("/remotes/remote", "DELETE", undefined, loopback);
  await request("/access/two-factor", "PUT", {
    action: "setup",
    password: PASSWORD,
  });
  await request("/access/password", "PUT", {
    current: PASSWORD,
    new: "new-boundary-test-password",
  });
}

async function readWorld() {
  const { root, env, app, running, active, faux } = await apiWorld();
  const deadline = Date.now() + 30_000;
  const until = async (condition: () => boolean | Promise<boolean>) => {
    while (!(await condition())) {
      if (Date.now() > deadline) throw new Error("condition timed out");
      await Bun.sleep(20);
    }
  };
  const close = async () => {
    active.release();
    await running.close();
    await app.instance.shutdown();
    await retireTemp(root);
  };
  try {
    await until(
      () =>
        app.instance.lifecycle.readinessSnapshot().ready &&
        app.instance.treeView.ready(),
    );
    const parent = String(
      (await app.instance.create.create({ title: "Parent" })).id,
    );
    const child = String(
      (
        await app.instance.create.create({
          title: "Child",
          parent,
          muted: true,
        })
      ).id,
    );
    const token = (
      await Bun.file(join(env.CHAT_DATA_DIR!, "server.json")).json()
    ).token as string;
    await Bun.write(
      join(env.CHAT_DATA_DIR!, "server.json"),
      JSON.stringify({ port: Number(new URL(running.url).port), token }),
    );
    const get = (path: string) =>
      fetch(`${running.url}${path}`, {
        headers: { "x-loopback-token": token },
      });
    const check = async (path: string, schema: TSchema) => {
      const response = await get(path);
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      const body = await response.json();
      expect(Value.Check(schema, body)).toBe(true);
      return body;
    };
    const idle = () =>
      check(
        `/api/v1/agents/${parent}/idle`,
        apiSchema.routes["GET /api/v1/agents/{id}/idle"].response,
      );
    const agentToken = await ensureAgentToken(env.CHAT_DATA_DIR!, parent);
    let clock: string | undefined;
    const cli = (...args: string[]) =>
      Bun.spawn({
        cmd: [
          process.execPath,
          ...(clock ? ["--preload", clock] : []),
          join(import.meta.dir, "../../tools/subagent.ts"),
          ...args,
        ],
        env: {
          ...process.env,
          CHAT_DATA_DIR: env.CHAT_DATA_DIR,
          RECURSE_AGENT_ID: parent,
        },
        stdout: "pipe",
        stderr: "pipe",
      });
    const result = async (proc: ReturnType<typeof cli>) => ({
      stdout: await new Response(proc.stdout).text(),
      stderr: await new Response(proc.stderr).text(),
      code: await proc.exited,
    });
    const busyChild = async () => {
      await app.instance.delivery.deliver(
        child,
        `work ${"word ".repeat(20_000)}`,
        { origin: "operator" },
      );
      await active.started;
      expect(await idle()).toEqual({
        idle: false,
        busy: [{ id: child, reason: "running" }],
      });
      await app.instance.delivery.deliver(
        child,
        `queued ${"word ".repeat(20_000)}`,
        {
          origin: "agent",
          sender: parent,
        },
      );
      await until(
        () => app.instance.durable.metadata(child).pending.length > 0,
      );
      expect(await idle()).toEqual({
        idle: false,
        busy: [
          { id: child, reason: "running" },
          { id: child, reason: "queued" },
        ],
      });
      const busyCli = await result(cli("idle"));
      expect(busyCli.code).toBe(1);
      expect(busyCli.stdout).toBe(`${child} running\n${child} queued\n`);
      return busyCli;
    };
    return {
      root,
      env,
      app,
      running,
      active,
      faux,
      until,
      parent,
      child,
      token,
      get,
      check,
      idle,
      cli,
      result,
      busyChild,
      agentToken,
      preload(path: string) {
        clock = path;
      },
      [Symbol.asyncDispose]: close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

test("v1 discovery and agent reads agree with CLI status and report unavailable trees", async () => {
  await using world = await readWorld();
  const { app, parent, child, check, get, idle, cli, result, until } = world;
  const schema = await check(
    "/api/v1/schema",
    apiSchema.routes["GET /api/v1/schema"].response,
  );
  expect(schema).toEqual(snapshot);
  await check(
    "/api/v1/version",
    apiSchema.routes["GET /api/v1/version"].response,
  );
  await app.instance.create.create({ title: "Outside the subtree" });
  const list = (await check(
    `/api/v1/agents?root=${parent}`,
    apiSchema.routes["GET /api/v1/agents"].response,
  )) as { agents: { id: string }[] };
  expect(new Set(list.agents.map((a) => a.id))).toEqual(
    new Set([parent, child]),
  );
  const cold = (await check(
    `/api/v1/agents/${child}`,
    apiSchema.routes["GET /api/v1/agents/{id}"].response,
  )) as AgentStatus;
  expect(cold.context).toBeNull();
  expect(app.instance.durable.hasSession(child)).toBe(false);
  expect(await idle()).toEqual({ idle: true, busy: [] });
  const subtree = await result(cli("status", parent, "--subtree", "--json"));
  expect(subtree.code).toBe(0);
  expect(JSON.parse(subtree.stdout)).toEqual(
    await (await get(`/api/v1/agents?root=${parent}`)).json(),
  );
  const single = await result(cli("status", child, "--json"));
  expect(JSON.parse(single.stdout)).toEqual(
    await (await get(`/api/v1/agents/${child}`)).json(),
  );
  expect((await result(cli("status"))).stdout).toContain(`${parent} idle`);
  const all = await result(cli("status", "--json"));
  expect(JSON.parse(all.stdout)).toEqual(
    await (await get("/api/v1/agents")).json(),
  );
  const multiple = await result(cli("status", parent, child, "--json"));
  expect(
    multiple.stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line).id),
  ).toEqual([parent, child]);
  expect((await result(cli("status", "--subtree"))).code).toBe(2);
  expect((await result(cli("status", `${parent}@remote`))).code).not.toBe(0);
  expect((await result(cli("idle"))).code).toBe(0);
  expect((await result(cli("idle", "--wait", "0"))).code).toBe(2);
  expect((await result(cli("compact"))).code).toBe(2);
  expect((await result(cli("compact", child, parent))).code).toBe(2);
  const missingCompact = await result(cli("compact", "missing"));
  expect(missingCompact.code).not.toBe(0);
  expect(missingCompact.stderr).toContain("conversation not found");
  const missingCli = await result(cli("idle", "missing"));
  expect(missingCli.code).not.toBe(0);
  expect(missingCli.stderr).toContain("agent not found");
  app.instance.treeView.invalidate();
  const unavailable = await get(`/api/v1/agents/${parent}/idle`);
  const unavailableCli = await result(cli("idle"));
  expect(unavailableCli.code).not.toBe(0);
  expect(unavailableCli.stderr).toContain("tree is not ready");
  expect(unavailable.status).toBe(503);
  expect(unavailable.headers.get("retry-after")).toBe("2");
  expect(await unavailable.json()).toEqual({
    detail: "tree is not ready",
    code: "not_ready",
  });
  await check(
    `/api/v1/agents/${child}`,
    apiSchema.routes["GET /api/v1/agents/{id}"].response,
  );
  await app.instance.conversations.refreshProjection();
  await until(() => app.instance.treeView.ready());
  const missing = await get("/api/v1/agents/missing");
  expect(missing.status).toBe(404);
  expect(await missing.json()).toEqual({
    detail: "agent not found",
    code: "not_found",
  });
});

test("v1 account settings and plugins respect agent permissions", async () => {
  await using world = await readWorld();
  const { app, env, running, agentToken } = world;
  const scoped = await app.instance.create.create({
    title: "Scoped",
    permissions: {
      name: "tree-only",
      set: { messages: "tree", subagents: "none", settings: ["appearance"] },
    },
  });
  await checkAccount(
    running.url,
    agentToken,
    String(scoped.id),
    await ensureAgentToken(env.CHAT_DATA_DIR!, String(scoped.id)),
    app.instance.config.paths.EFFORT_LEVELS_FILE,
    env.CHAT_DATA_DIR!,
  );
});

// Regression: #3024 idle polling waits through early timer wakeups.
test("idle polling respects the deadline and reports running and queued work", async () => {
  await using world = await readWorld();
  const { app, env, root, running, parent, token, cli, result } = world;
  const busyCli = await world.busyChild();
  const timed = await result(cli("idle", parent, "--wait", "1"));
  expect(timed.code).toBe(1);
  expect(timed.stdout).toBe(busyCli.stdout);
  const timingAgent = String(
    (await app.instance.create.create({ title: "Timing" })).id,
  );
  const calls: number[] = [];
  let delay = true;
  const proxy = Bun.serve({
    port: 0,
    async fetch(request) {
      calls.push(performance.now());
      const response = await fetch(
        new URL(request.url).pathname.replace(/^/, running.url),
        {
          headers: { "x-loopback-token": token },
        },
      );
      if (delay) await Bun.sleep(1500);
      return response;
    },
  });
  try {
    await Bun.write(
      join(env.CHAT_DATA_DIR!, "server.json"),
      JSON.stringify({ port: proxy.port, token }),
    );
    const delayed = await result(cli("idle", timingAgent, "--wait", "1"));
    expect(delayed.code).toBe(1);
    expect(delayed.stderr).toContain("Timed out");
    delay = false;
    calls.length = 0;
    const polled = await result(cli("idle", parent, "--wait", "6"));
    expect(polled.code).toBe(1);
    expect(polled.stdout).toBe(busyCli.stdout);
    expect(calls).toHaveLength(2);
    expect(calls[1]! - calls[0]!).toBeGreaterThanOrEqual(4900);
    const clock = join(root, "slow-clock.ts");
    await Bun.write(
      clock,
      `const now = performance.now.bind(performance);
const start = now();
performance.now = () => start + (now() - start) / 2;
`,
    );
    calls.length = 0;
    world.preload(clock);
    const earlyWake = await result(cli("idle", parent, "--wait", "1"));
    expect(calls).toHaveLength(1);
    expect(earlyWake.code).toBe(1);
    expect(earlyWake.stderr).toContain("Timed out");
    expect(earlyWake.stdout).toBe(busyCli.stdout);
  } finally {
    proxy.stop(true);
  }
});

test("v1 context follows completed work and idle and queued compactions", async () => {
  await using world = await readWorld();
  const { app, active, faux, child, cli, result, check, get, until } = world;
  await world.busyChild();
  const waiting = cli("idle", "--wait", "10");
  expect(
    await Promise.race([
      waiting.exited.then(() => "exited"),
      Bun.sleep(300).then(() => "waiting"),
    ]),
  ).toBe("waiting");
  active.release();
  expect((await result(waiting)).code).toBe(0);
  const usageStatus = (await check(
    `/api/v1/agents/${child}`,
    apiSchema.routes["GET /api/v1/agents/{id}"].response,
  )) as AgentStatus;
  expect(usageStatus.context).not.toBeNull();
  expect(usageStatus.context!.tokens).toBeGreaterThan(0);
  const ui = (await app.instance.reads.readContextUsage(child))!;
  const { session, ...occupancy } = usageStatus.context!;
  expect({ tokens: ui.used_tokens, window: ui.context_window }).toEqual(
    occupancy,
  );
  const contextView = await app.instance.reads.readViewWindow(child, {
    limit: 1,
  });
  expect(contextView.status).toBe("ready");
  expect(typeof session).toBe("string");
  expect(contextView.session).toBe(session!);
  expect(
    JSON.parse((await result(cli("status", child, "--json"))).stdout).context,
  ).toEqual(usageStatus.context);
  expect((await result(cli("status", child))).stdout).toContain(
    `context=${ui.used_tokens}/${ui.context_window ?? "unknown"}`,
  );
  expect(usageStatus.status).toBe("idle");
  const childConversation = (await app.instance.durable.open(child))
    .conversation;
  const compactions = async () =>
    (
      await childConversation.entries({}, 100, undefined, BACKGROUND_CONTEXT)
    ).items.filter((entry) => entry.kind === "pi.compaction");
  faux.setResponses([fauxAssistantMessage("Idle summary")]);
  const compacted = await result(cli("compact", child));
  expect(compacted.code).toBe(0);
  const compactResult = JSON.parse(compacted.stdout);
  expect(
    Value.Check(
      apiSchema.routes["POST /api/v1/agents/{id}/compact"].response,
      compactResult,
    ),
  ).toBe(true);
  expect(compactResult).toEqual({
    id: child,
    action: "compact",
    queued: false,
  });
  await until(async () => (await compactions()).length === 1);
  expect(
    JSON.parse((await result(cli("status", child, "--json"))).stdout).context,
  ).toBeNull();
  expect(
    JSON.stringify(await app.instance.durable.transcript(child, { limit: 50 })),
  ).toContain("work");
  const compactingTurn = held(fauxAssistantMessage("After compaction"));
  faux.setResponses([
    compactingTurn.step,
    fauxAssistantMessage("Running summary"),
  ]);
  await app.instance.delivery.deliver(
    child,
    `keep working ${"word ".repeat(20_000)}`,
    { origin: "operator" },
  );
  await compactingTurn.started;
  try {
    const queuedCompact = await result(cli("compact", child));
    expect(queuedCompact.code).toBe(0);
    expect(JSON.parse(queuedCompact.stdout)).toEqual({
      id: child,
      action: "compact",
      queued: true,
    });
    expect(
      JSON.parse((await result(cli("status", child, "--json"))).stdout).status,
    ).toBe("running");
  } finally {
    compactingTurn.release();
    await childConversation.waitForIdle(BACKGROUND_CONTEXT);
  }
  await until(async () => (await compactions()).length === 2);
  expect(
    JSON.parse((await result(cli("status", child, "--json"))).stdout).context,
  ).toBeNull();
  await app.instance.durable.owner(child).close();
  expect(
    ((await (await get(`/api/v1/agents/${child}`)).json()) as AgentStatus)
      .context,
  ).toBeNull();
  expect(app.instance.durable.hasSession(child)).toBe(false);
  expect(app.instance.durable.liveRows.has(child)).toBe(false);
});

test("v1 idle and status count background shells after a stale stop", async () => {
  await using world = await readWorld();
  const { app, running, faux, token, check, get, until } = world;
  const shellAgent = String(
    (await app.instance.create.create({ title: "Shell" })).id,
  );
  const opened = await app.instance.durable.open(shellAgent);
  await setSafetyReviewOff(opened.conversation, true, BACKGROUND_CONTEXT);
  faux.setResponses([
    fauxAssistantMessage(
      fauxToolCall("bash", { command: "sleep 60", background: true }),
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage("started"),
  ]);
  await app.instance.delivery.deliver(shellAgent, "start shell", {
    origin: "operator",
  });
  await until(
    () =>
      app.instance.durable.shells(shellAgent).items.length > 0 &&
      app.instance.durable.metadata(shellAgent).status === "idle",
  );
  expect(
    await check(
      `/api/v1/agents/${shellAgent}/idle`,
      apiSchema.routes["GET /api/v1/agents/{id}/idle"].response,
    ),
  ).toEqual({ idle: false, busy: [{ id: shellAgent, reason: "shell" }] });
  const stale = await fetch(`${running.url}/api/v1/agents/${shellAgent}/stop`, {
    method: "POST",
    headers: {
      "x-loopback-token": token,
      "content-type": "application/json",
    },
    body: JSON.stringify({ run_id: "finished" }),
  });
  expect(await stale.json()).toEqual({ id: shellAgent, stopped: false });
  expect(
    await (await get(`/api/v1/agents/${shellAgent}`)).json(),
  ).toMatchObject({ background_shells: 1 });
});

async function apiWorld() {
  const { root, env } = appWorld({ password: true });
  seedPiModelList(join(root, "data", "config"));
  const app = await buildApp({ env, sink: new WebLogSink(() => {}) });
  const reply = fauxAssistantMessage("done");
  const active = held(reply);
  const faux = fauxProvider();
  faux.setResponses([active.step, reply]);
  const models = createModels();
  models.setProvider(faux.provider);
  const deps = (
    app.instance.durable as unknown as {
      deps: { models: typeof models; settings: () => string[] };
    }
  ).deps;
  deps.models = models;
  deps.settings = () => ["faux/faux-1", "off"];
  const running = await app.serve({ port: 0 });

  return { root, env, app, running, active, faux };
}

test("v1 files and silent shells use the agent’s working folder", async () => {
  const { root, env, app, running, faux } = await apiWorld();
  app.instance.durable.deps.shellConfig = {
    maxLiveShells: 2,
    scheduleSeconds: [1],
  };
  try {
    while (
      !app.instance.lifecycle.readinessSnapshot().ready ||
      !app.instance.treeView.ready()
    )
      await Bun.sleep(20);
    const shellAgent = String(
      (
        await app.instance.create.create({
          title: "Commands",
          workdir: join(root, "target"),
        })
      ).id,
    );
    faux.setResponses([fauxAssistantMessage("ready")]);
    await app.instance.delivery.deliver(shellAgent, "start", {
      origin: "operator",
    });
    const opened = await app.instance.durable.open(shellAgent);
    await opened.conversation.waitForIdle(BACKGROUND_CONTEXT);
    const agentToken = await ensureAgentToken(env.CHAT_DATA_DIR!, shellAgent);
    const request = (path: string, method = "GET", body?: string) =>
      fetch(`${running.url}/api/v1/agents/${shellAgent}/${path}`, {
        method,
        body,
        headers: {
          "x-loopback-token": agentToken,
          "content-type": "application/json",
        },
      });
    const json = async (path: string, method = "GET", body?: string) => {
      const response = await request(path, method, body);
      const data = await response.json();
      expect(response.status, JSON.stringify(data)).toBe(200);
      return data;
    };
    expect((await request("files?in=other")).status).toBe(422);
    for (const invalid of [
      await request("files?limit=bad"),
      await request("bogus"),
      await request("shells", "POST", "{"),
    ]) {
      expect(Value.Check(apiSchema.error, await invalid.json())).toBe(true);
      expect(invalid.headers.get("cache-control")).toBe("no-store");
    }
    expect((await request("shells", "POST", "{}")).status).toBe(422);
    expect((await request("shells/missing")).status).toBe(404);
    const canonical = encodeURIComponent(join(root, "target", "report.txt"));
    expect(
      await json(
        `files/report.txt?canonical_path=${canonical}`,
        "PUT",
        "hello",
      ),
    ).toEqual({
      ok: true,
    });
    expect(await json("files")).toMatchObject({
      files: [{ path: "report.txt" }],
    });
    expect(await json("files?q=report")).toMatchObject({
      files: [{ path: "report.txt" }],
    });
    expect(await (await request("files/report.txt")).text()).toBe("hello");
    expect(
      await json(
        "files/show",
        "POST",
        JSON.stringify({ paths: ["report.txt", "absent.txt"] }),
      ),
    ).toEqual({
      files: [
        { path: join(root, "target", "report.txt"), name: "report.txt" },
        { path: "absent.txt", name: "absent.txt", error: expect.any(String) },
      ],
    });
    const shown = (await json("files?in=attachments&q=report")) as {
      files: { path: string }[];
    };
    expect(shown).toMatchObject({ files: [{ name: "report.txt" }] });
    expect(
      await (
        await request(`files/${shown.files[0]!.path}?in=attachments`)
      ).text(),
    ).toBe("hello");
    for (const path of [
      "link%2F..%2Freport.txt",
      "report.txt%2F",
      "folder%2F.%2Freport.txt",
    ]) {
      expect((await request("files/" + path, "DELETE")).status).toBe(422);
      expect((await request("files/" + path, "PUT", "x")).status).toBe(422);
    }
    expect(
      (await request("files/report.txt?overwrite=false", "PUT", "no")).status,
    ).toBe(409);
    const report = join(root, "target", "report.txt");
    await chmod(report, 0o750);
    const upload = crypto.randomUUID().replaceAll("-", "");
    const part = `files/upload.txt?in=attachments&upload=${upload}&size=6`;
    expect(await json(`${part}&offset=0`, "PUT", "abc")).toEqual({
      received: 3,
    });
    expect(await json(part, "PUT")).toEqual({ received: 3 });
    expect(await json(`${part}&offset=3`, "PUT", "def")).toMatchObject({
      id: upload,
    });
    const uploaded = `files/${upload}?in=attachments`;
    expect(await (await request(uploaded)).text()).toBe("abcdef");
    expect(await json(uploaded, "DELETE")).toEqual({ ok: true });
    expect((await request(uploaded)).status).toBe(404);
    const workPart = `files/report.txt?upload=${crypto.randomUUID().replaceAll("-", "")}&size=5`;
    expect(await json(`${workPart}&offset=0`, "PUT", "wo")).toEqual({
      received: 2,
    });
    expect(await json(workPart, "PUT")).toEqual({ received: 2 });
    expect(
      (
        await request(
          workPart.replace("report.txt", "other.txt") + "&offset=2",
          "PUT",
          "rld",
        )
      ).status,
    ).toBe(409);
    const finish = () => json(`${workPart}&offset=2`, "PUT", "rld");
    expect(await finish()).toEqual({ ok: true });
    expect(await finish()).toEqual({ ok: true });
    expect(await json(workPart, "PUT")).toEqual({ ok: true });
    expect(await Bun.file(report).text()).toBe("world");
    expect((await stat(report)).mode & 0o777).toBe(0o750);
    const create = "files/new.txt?overwrite=false";
    const writes = await Promise.all([
      request(create, "PUT", "first"),
      request(create, "PUT", "second"),
    ]);
    expect(writes.map((r) => r.status).sort()).toEqual([200, 409]);
    type Page = { files: { name: string }[]; cursor: string | null };
    const files = (await json("files?limit=1")) as Page;
    expect(files.files).toHaveLength(1);
    expect(files.cursor).toBeString();
    const rest = (await json(`files?limit=1&cursor=${files.cursor}`)) as Page;
    expect(rest.cursor).toBeNull();
    expect(
      [...files.files, ...rest.files].map((file) => file.name).sort(),
    ).toEqual(["new.txt", "report.txt"]);
    const conflict = `files/report.txt?upload=${crypto.randomUUID().replaceAll("-", "")}&size=4`;
    expect(
      await json(`${conflict}&offset=0&overwrite=false`, "PUT", "te"),
    ).toEqual({ received: 2 });
    expect((await request(`${conflict}&offset=2`, "PUT", "st")).status).toBe(
      409,
    );
    expect(await json(conflict, "PUT")).toEqual({ received: 4 });
    expect((await request(`${conflict}&offset=4`, "PUT")).status).toBe(409);
    expect(await Bun.file(report).text()).toBe("world");
    const before = await json("messages");
    expect(
      await json(
        "shells",
        "POST",
        JSON.stringify({ command: "seq 3 | head -n 1" }),
      ),
    ).toMatchObject({ output: "1\n", exit_code: 0 });
    const short = (await json(
      "shells",
      "POST",
      JSON.stringify({
        command: 'printf "%s:" "$RECURSE_AGENT_ID"; cat report.txt; exit 7',
      }),
    )) as { id: string };
    expect(short).toMatchObject({
      running: false,
      output: `${shellAgent}:world`,
      exit_code: 7,
    });
    expect(await json(`shells/${short.id}`)).toEqual(short);
    const long = (await json(
      "shells",
      "POST",
      JSON.stringify({
        command: "printf waiting; sleep 60 # token=placeholder",
      }),
    )) as { id: string };
    expect(long).toMatchObject({ running: true, output: "waiting" });
    expect(await json("messages")).toEqual(before);
    await setSafetyReviewOff(opened.conversation, true, BACKGROUND_CONTEXT);
    const own = fauxToolCall("publish", { paths: ["report.txt"] });
    faux.setResponses([
      fauxAssistantMessage(own, { stopReason: "toolUse" }),
      fauxAssistantMessage(
        fauxToolCall("bash", { command: "sleep 50", monitor: true }),
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
      fauxAssistantMessage("started"),
    ]);
    await app.instance.delivery.deliver(
      shellAgent,
      "start another shell and wait",
      { origin: "operator" },
    );
    await opened.conversation.waitForIdle(BACKGROUND_CONTEXT);
    const listed = (await json("shells")) as {
      shells: { id: string; command: string }[];
    };
    expect(listed.shells).toHaveLength(2);
    expect(
      listed.shells.find((shell) => shell.id === long.id)?.command,
    ).toContain("[redacted]");
    await Bun.write(
      join(root, "target", "in-reply.png"),
      new Uint8Array(
        Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
          "base64",
        ),
      ),
    );
    const show = () =>
      json(
        "files/show",
        "POST",
        JSON.stringify({ paths: ["in-reply.png"], call: own.id }),
      );
    const first = await show();
    expect(first).toMatchObject({ files: [{ inline: true }] });
    expect(await show()).toEqual(first);
    expect(await json("files?in=attachments&q=in-reply.png")).toMatchObject({
      files: [{ name: "in-reply.png" }],
    });
    const transcript = JSON.stringify(
      await app.instance.durable.transcript(shellAgent, { limit: 50 }),
    );
    const page = JSON.stringify(await app.instance.durable.view(shellAgent));
    expect(page.includes("in-reply.png")).toBe(true);
    expect(transcript).toContain("sleep 50");
    expect(transcript).not.toContain(long.id);
    expect(transcript).not.toContain("printf waiting");
    const messages = await json("messages");
    const full = await request(
      "shells",
      "POST",
      JSON.stringify({ command: "true" }),
    );
    expect(full.status).toBe(429);
    expect(await full.json()).toMatchObject({
      detail: expect.stringContaining("limit reached"),
    });
    expect(await json(`shells/${long.id}`, "DELETE")).toEqual({ ok: true });
    expect(await json(`shells/${long.id}`)).toMatchObject({ running: false });
    expect(await json("messages")).toEqual(messages);
    expect(await json("files/report.txt", "DELETE")).toEqual({ ok: true });
    expect((await request("files/report.txt")).status).toBe(404);
    expect(await json(`${conflict}&offset=4`, "PUT")).toEqual({ ok: true });
    expect(await Bun.file(report).text()).toBe("test");
  } finally {
    await running.close();
    await app.instance.shutdown();
    await retireTemp(root);
  }
});
