import { expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
} from "@earendil-works/pi-ai";
import { buildApp, WebLogSink } from "../../src/web/app";
import { API_REVISION } from "../../src/shared/api_v1_schema";
import { until } from "./fixtures/durable_host/host";
import { seedPiModelList } from "./pi_model_list_fixture";
import { appWorld, PASSWORD } from "./web_app_support";

// Feature: #4033 agent-tree API keys reach only their root's subtree as service input.
test("an API key reaches only its root's subtree until revoked", async () => {
  const { root, env } = appWorld({ password: true });
  seedPiModelList(join(root, "data", "config"));
  const app = await buildApp({ env, sink: new WebLogSink(() => {}) });
  const prompts: string[] = [];
  const faux = fauxProvider();
  faux.setResponses([
    async (request) => {
      prompts.push(JSON.stringify(request.messages));
      return fauxAssistantMessage("keyed reply");
    },
  ]);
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
  try {
    await until(() => app.instance.lifecycle.readinessSnapshot().ready);
    const login = await fetch(`${running.url}/login`, {
      method: "POST",
      redirect: "manual",
      body: new URLSearchParams({ password: PASSWORD }),
    });
    const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
    const operator = (path: string, method = "GET", body?: unknown) =>
      fetch(`${running.url}${path}`, {
        method,
        headers: { cookie, "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    const create = async (options: Record<string, unknown>) =>
      String((await app.instance.create.create(options)).id);
    const permissions = {
      name: "tree-only",
      set: { messages: "tree", subagents: "none" },
    };
    const r = await create({ title: "Root", permissions });
    const c = await create({ title: "Child", parent: r, permissions });
    const o = await create({ title: "Other", permissions });
    const oc = await create({ title: "Other child", parent: o, permissions });
    const open = await create({ title: "Permissive" });

    const refused = await operator("/api/settings/api-keys", "POST", {
      name: "wide",
      agent: open,
    });
    expect(refused.status).toBe(422);
    const minted = await operator("/api/settings/api-keys", "POST", {
      name: "router",
      agent: r,
    });
    expect(minted.status).toBe(200);
    const { id: keyId, key } = (await minted.json()) as {
      id: string;
      key: string;
    };
    expect(key).toMatch(/^recurse-api_[a-f0-9]{16}_[a-f0-9]{64}$/);
    const listed = await (await operator("/api/settings/api-keys")).json();
    expect(JSON.stringify(listed)).not.toContain(key.slice(-64));
    expect(listed).toMatchObject([
      {
        id: keyId,
        name: "router",
        agent: { id: r, exists: true },
        inert: null,
      },
    ]);

    const call = (
      path: string,
      method = "GET",
      body?: unknown,
      extra: Record<string, string> = {},
      bearer = key,
    ) =>
      fetch(`${running.url}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${bearer}`,
          "content-type": "application/json",
          ...extra,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });

    expect(await (await call("/api/v1/version")).json()).toMatchObject({
      revision: API_REVISION,
      scope: { root: r },
    });
    const agents = (await (await call("/api/v1/agents")).json()) as {
      agents: { id: string }[];
    };
    expect(agents.agents.map((a) => a.id).sort()).toEqual([r, c].sort());
    const missing = await call("/api/v1/agents?root=nosuchagent1");
    const outside = await call(`/api/v1/agents?root=${o}`);
    expect([outside.status, await outside.json()]).toEqual([
      missing.status,
      await missing.json(),
    ]);
    expect(missing.status).toBe(404);
    for (const id of [o, oc, "nosuchagent1"])
      for (const [method, suffix, body] of [
        ["GET", ""],
        ["GET", "/messages"],
        ["GET", "/idle"],
        ["POST", "/messages", { text: "escape" }],
        ["POST", "/compact"],
      ] as const) {
        const response = await call(
          `/api/v1/agents/${id}${suffix}`,
          method,
          body,
        );
        expect([
          id,
          method,
          suffix,
          response.status,
          await response.json(),
        ]).toEqual([
          id,
          method,
          suffix,
          404,
          { detail: "agent not found", code: "not_found" },
        ]);
      }
    const tagged = await call("/api/v1/agents/tags", "POST", {
      ids: [c, o],
      set: { blue: null },
      clear: [],
    });
    expect(await tagged.json()).toEqual({ missing: [o] });
    const tags = async (id: string) =>
      (
        (await (await operator(`/api/v1/agents/${id}`)).json()) as {
          tags?: Record<string, { by: string }>;
        }
      ).tags;
    expect((await tags(c))?.blue?.by).toBe("key.router");
    expect((await tags(o))?.blue).toBeUndefined();
    const pin = await call("/api/v1/agents/tags", "POST", {
      ids: [c],
      set: { pinned: null },
      clear: [],
    });
    expect(pin.status).toBe(422);

    for (const [path, method] of [
      ["/api/tree", "GET"],
      ["/api/settings/api-keys", "GET"],
      ["/api/v1/environments", "GET"],
      [`/api/conversations/${c}/safety`, "POST"],
    ] as const) {
      const response = await call(
        path,
        method,
        method === "POST" ? {} : undefined,
      );
      expect([path, response.status, await response.json()]).toEqual([
        path,
        403,
        { detail: "API key not allowed here", code: "forbidden" },
      ]);
    }
    for (const header of ["x-loopback-token", "x-recurse-agent"])
      expect(
        (await call("/api/v1/agents", "GET", undefined, { [header]: c }))
          .status,
      ).toBe(403);

    const sent = await call(`/api/v1/agents/${c}/messages`, "POST", {
      text: "hello from slack",
    });
    expect(sent.status).toBe(200);
    await until(() => prompts.length > 0);
    expect(prompts[0]).toContain(
      "[recurse-origin: service]\\n[recurse-from: key.router]\\nhello from slack",
    );
    await until(() => app.instance.durable.metadata(c).status === "idle");
    const off = await operator(`/api/conversations/${c}/safety`, "POST", {
      off: true,
    });
    expect(await off.json()).toMatchObject({ safety_off: true });
    const unsafe = await call(`/api/v1/agents/${c}/messages`, "POST", {
      text: "run unreviewed",
    });
    expect([unsafe.status, await unsafe.json()]).toEqual([
      403,
      { detail: "safety review is off for this agent", code: "forbidden" },
    ]);
    expect(faux.state.callCount).toBe(1);

    const reparent = (id: string, parent: string | null) =>
      operator(`/api/conversations/${id}/reparent`, "POST", { parent });
    expect((await reparent(c, o)).status).toBe(200);
    await until(async () => (await call(`/api/v1/agents/${c}`)).status === 404);
    expect((await reparent(c, r)).status).toBe(200);
    await until(async () => (await call(`/api/v1/agents/${c}`)).status === 200);
    expect((await reparent(r, o)).status).toBe(200);
    await until(async () => (await call("/api/v1/agents")).status === 403);
    expect(await (await call(`/api/v1/agents/${c}`)).json()).toEqual({
      detail: "this key's agent is no longer top-level",
      code: "forbidden",
    });
    expect((await reparent(r, null)).status).toBe(200);
    await until(async () => (await call("/api/v1/agents")).status === 200);

    let limited: Response | null = null;
    for (let i = 0; i < 121 && limited === null; i++) {
      const response = await call("/api/v1/agents/tags", "POST", {
        ids: [o],
        set: {},
        clear: [],
      });
      if (response.status === 429) limited = response;
    }
    expect(limited?.headers.get("retry-after")).toMatch(/^\d+$/);
    expect(await limited!.json()).toEqual({
      detail: "too many requests",
      code: "rate_limited",
    });

    expect((await operator(`/api/conversations/${r}`, "DELETE")).status).toBe(
      202,
    );
    await until(
      async () => (await operator(`/api/v1/agents/${r}`)).status === 404,
    );
    expect(await (await call("/api/v1/agents")).json()).toEqual({
      detail: "this key's agent was deleted",
      code: "forbidden",
    });
    const revived = await operator("/api/agent-archive/revive", "POST", {
      target: r,
    });
    expect(revived.status).toBe(200);
    expect((await call("/api/v1/agents")).status).toBe(403);

    const unknown = await call(
      "/api/v1/version",
      "GET",
      undefined,
      {},
      `recurse-api_${"0".repeat(16)}_${"1".repeat(64)}`,
    );
    const wrong = await call(
      "/api/v1/version",
      "GET",
      undefined,
      {},
      `${key.slice(0, -1)}${key.endsWith("0") ? "1" : "0"}`,
    );
    const malformed = await call(
      "/api/v1/version",
      "GET",
      undefined,
      {},
      "recurse-api_x",
    );
    expect(
      (await operator(`/api/settings/api-keys/${keyId}`, "DELETE")).status,
    ).toBe(200);
    const revoked = await call("/api/v1/version");
    const bodies = [];
    for (const response of [revoked, unknown, wrong, malformed])
      bodies.push([response.status, await response.json()]);
    expect(bodies).toEqual(
      Array(4).fill([401, { detail: "unauthorized", code: "unauthorized" }]),
    );
  } finally {
    await running.close();
    await app.instance.shutdown();
    await rm(root, { recursive: true, force: true });
  }
});

// Feature: #4033 API keys create agents only under their root, bounded by its set.
test("an API key creates bounded children under its subtree", async () => {
  const { root, env } = appWorld({ password: true });
  seedPiModelList(join(root, "data", "config"));
  const app = await buildApp({ env, sink: new WebLogSink(() => {}) });
  const prompts: string[] = [];
  const faux = fauxProvider();
  faux.setResponses(
    Array.from({ length: 8 }, () => async (request: { messages: unknown }) => {
      prompts.push(JSON.stringify(request.messages));
      return fauxAssistantMessage("created");
    }),
  );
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
  try {
    await until(() => app.instance.lifecycle.readinessSnapshot().ready);
    const login = await fetch(`${running.url}/login`, {
      method: "POST",
      redirect: "manual",
      body: new URLSearchParams({ password: PASSWORD }),
    });
    const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
    const operator = (path: string, method = "GET", body?: unknown) =>
      fetch(`${running.url}${path}`, {
        method,
        headers: { cookie, "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    const create = async (options: Record<string, unknown>) =>
      String((await app.instance.create.create(options)).id);
    const permissions = {
      name: "keyed",
      set: {
        messages: "tree",
        subagents: { remote: false, maxEffort: 2 },
        environments: ["local"],
      },
    };
    const r = await create({ title: "Root", permissions });
    const c = await create({ title: "Child", parent: r, permissions });
    const o = await create({ title: "Other", permissions });
    const mint = async (name: string, agent: string, max_agents?: number) =>
      (
        (await (
          await operator("/api/settings/api-keys", "POST", {
            name,
            agent,
            max_agents,
          })
        ).json()) as { id: string; key: string }
      ).key;
    const key = await mint("router", r);
    const post = (body: Record<string, unknown>, bearer = key) =>
      fetch(`${running.url}/api/v1/agents`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${bearer}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      });
    const record = (id: string) =>
      app.instance.conversations.load(id, { withPending: false })!;

    const made = await post({
      id: "a1a1a1a1a1a1",
      parent: c,
      title: "Keyed",
      prompt: "build it",
      effort: 3,
      permissions_json: { messages: "all", subagents: "none" },
    });
    expect(made.status).toBe(201);
    const reply = (await made.json()) as {
      agent: { id: string; parent: string };
      narrowed: string[] | null;
    };
    expect(reply.agent).toMatchObject({ id: "a1a1a1a1a1a1", parent: c });
    expect(reply.narrowed?.length).toBeGreaterThan(0);
    expect(record("a1a1a1a1a1a1")).toMatchObject({
      level: 2,
      permissions: { set: { messages: "tree", subagents: "none" } },
    });
    await until(() => prompts.length > 0);
    expect(prompts[0]).toContain(
      "[recurse-origin: service]\\n[recurse-from: key.router]\\nbuild it",
    );
    const again = await post({ id: "a1a1a1a1a1a1", parent: c, title: "Keyed" });
    expect([
      again.status,
      ((await again.json()) as { agent: { id: string } }).agent.id,
    ]).toEqual([201, "a1a1a1a1a1a1"]);

    expect(await (await post({ parent: o, title: "Escape" })).json()).toEqual({
      detail: "agent not found",
      code: "not_found",
    });
    for (const extra of [
      { model: "faux/faux-1" },
      { tags: { blue: null } },
      { taken_over: true },
      { safety_off: true },
      { workdir: "/tmp" },
    ]) {
      const refused = await post({ parent: c, title: "Wide", ...extra });
      expect([Object.keys(extra)[0], refused.status]).toEqual([
        Object.keys(extra)[0],
        422,
      ]);
    }
    const taken = await post({ id: o, parent: c, title: "Steal" });
    expect([taken.status, await taken.json()]).toEqual([
      409,
      { detail: "conflict", code: "conflict" },
    ]);

    const held = (work: () => Promise<void>) =>
      app.instance.lease.guardAsync("test_hold", null, work);
    let moved: Response | null = null;
    await held(async () => {
      const pending = post({ id: "b2b2b2b2b2b2", parent: c, title: "Late" });
      await until(() =>
        app.instance.tree.queuedSpawns().some((q) => q.cid === "b2b2b2b2b2b2"),
      );
      const child = record(c);
      child.parent = o;
      await app.instance.conversations.save(child);
      void pending.then((response) => (moved = response));
    });
    await until(() => moved !== null);
    expect([moved!.status, await moved!.json()]).toEqual([
      422,
      {
        detail: "The parent is no longer inside this API key's agents.",
        code: "invalid_request",
      },
    ]);
    expect(
      (
        await operator(`/api/conversations/${c}/reparent`, "POST", {
          parent: r,
        })
      ).status,
    ).toBe(200);

    const burst = await mint("burst", r);
    const placed = {
      parent: r,
      title: "Placed",
      permissions_json: { environments: ["mx1"] },
    };
    expect((await post(placed, burst)).status).toBe(403);
    let limited: Response | null = null;
    for (let i = 0; i < 21 && limited === null; i++) {
      const response = await post(placed, burst);
      if (response.status === 429) limited = response;
    }
    expect(limited?.headers.get("retry-after")).toMatch(/^\d+$/);
    expect(await limited!.json()).toEqual({
      detail: "too many creates",
      code: "rate_limited",
    });
    const small = await mint("small", r, 3);
    const full = await post({ parent: r, title: "Fourth" }, small);
    expect([full.status, await full.json()]).toEqual([
      429,
      {
        detail: "this key's agents are at max_agents (3)",
        code: "rate_limited",
      },
    ]);

    const pair = await mint("pair", r, 5);
    const racing = await Promise.all(
      [1, 2, 3, 4].map((n) => post({ parent: r, title: `Race ${n}` }, pair)),
    );
    expect(racing.map((response) => response.status).sort()).toEqual([
      201, 201, 429, 429,
    ]);

    let revoked: Response | null = null;
    await held(async () => {
      const pending = post({ id: "c3c3c3c3c3c3", parent: r, title: "Gone" });
      await until(() =>
        app.instance.tree.queuedSpawns().some((q) => q.cid === "c3c3c3c3c3c3"),
      );
      const keys = (await (
        await operator("/api/settings/api-keys")
      ).json()) as {
        id: string;
        name: string;
      }[];
      const id = keys.find((k) => k.name === "router")!.id;
      expect(
        (await operator(`/api/settings/api-keys/${id}`, "DELETE")).status,
      ).toBe(200);
      void pending.then((response) => (revoked = response));
    });
    await until(() => revoked !== null);
    expect([revoked!.status, await revoked!.json()]).toEqual([
      401,
      { detail: "unauthorized", code: "unauthorized" },
    ]);
    await until(
      async () =>
        (await app.instance.reconciler.readSpawnOutcome("c3c3c3c3c3c3")) !==
        null,
    );
    expect(record("c3c3c3c3c3c3")).toBeNull();
  } finally {
    await running.close();
    await app.instance.shutdown();
    await rm(root, { recursive: true, force: true });
  }
});
