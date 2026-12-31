import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { buildApp, WebLogSink } from "../../src/web/app";
import { appWorld } from "./web_app_support";
import { retireTemp } from "./fixtures/retire_temp";
import { AgentStore } from "../../src/agents/storage/agent_store";

const chunk = (delta: object, finish: string | null = null) =>
  `data: ${JSON.stringify({ id: "s", object: "chat.completion.chunk", created: 0, model: "scripted", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
const TEXT =
  chunk({ role: "assistant", content: "scripted reply" }) +
  chunk({}, "stop") +
  "data: [DONE]\n\n";

const seen: string[] = [];
const turns: string[] = [];
const approved: boolean[] = [];
const paper: boolean[] = [];
const release = Promise.withResolvers<void>();
let rotations = 0;
let provider: ReturnType<typeof Bun.serve>;
beforeAll(() => {
  provider = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      if (new URL(request.url).pathname === "/rotate") {
        rotations++;
        await release.promise;
        return Response.json({ access: "paper-approved" });
      }
      const body = (await request.json()) as { model?: string };
      seen.push(String(body.model));
      if (
        !JSON.stringify(body).includes(
          "Name the conversation from the message.",
        )
      ) {
        if (body.model === "blue")
          approved.push(
            request.headers.get("authorization") === "Bearer paint-approved",
          );
        if (body.model === "page")
          paper.push(
            request.headers.get("authorization") ===
              (paper.length ? "Bearer paper-approved" : "Bearer paper-key"),
          );
        turns.push(String(body.model));
      }
      return new Response(TEXT, {
        headers: { "Content-Type": "text/event-stream" },
      });
    },
  });
});
afterAll(() => provider?.stop(true));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const json = (r: Response): Promise<any> => r.json();
async function until(check: () => Promise<boolean>, ms = 60_000) {
  const deadline = performance.now() + ms;
  while (!(await check().catch(() => false))) {
    if (performance.now() > deadline) throw new Error("condition timed out");
    await Bun.sleep(50);
  }
}

test("an off-ladder model create runs its first turn on that model", async () => {
  const { root, env } = appWorld();
  const config = join(env.CHAT_DATA_DIR!, "config");
  mkdirSync(config, { recursive: true });
  const level = { model: "recurse-test/ladder", reasoning: "low" };
  const ladderPathOnDisk = join(config, "effort-levels.json");
  writeFileSync(
    ladderPathOnDisk,
    JSON.stringify({
      default_level: 3,
      levels: {
        1: level,
        2: { ...level, reasoning: "high" },
        3: level,
        4: level,
        5: level,
      },
      version: 1,
    }),
  );
  writeFileSync(
    join(config, "model-providers.json"),
    JSON.stringify({
      default: "recurse-test/ladder",
      providers: {
        "recurse-test": {
          base_url: `http://127.0.0.1:${provider.port}/v1`,
          env_key: "RECURSE_TEST_KEY",
          wire_api: "completions",
          models: [
            { id: "ladder", context_window: 100000 },
            { id: "offladder", context_window: 100000 },
            { id: "sixth", context_window: 100000 },
          ],
        },
      },
    }),
  );
  env.RECURSE_TEST_KEY = "loopback-only";
  const seed = new AgentStore(join(env.CHAT_DATA_DIR!, "agents"));
  for (const record of [
    {
      id: "migration-level",
      level: 3,
      model: "recurse-test/offladder",
      effort: "high",
    },
    { id: "migration-default" },
    {
      id: "migration-pin",
      model: "recurse-test/offladder",
      effort: "high",
      pending_model: {
        model: "recurse-test/ladder",
        level: 2,
        effort: "default",
      },
    },
    {
      id: "migration-resumed",
      level: 3,
      model: "recurse-test/offladder",
      effort: "high",
      model_choice_version: 1,
    },
  ])
    seed.enqueueMetadata(record.id, {
      ...record,
      backend: "durable",
      title: record.id,
      workdir: root,
      tmp_key: record.id,
    });
  expect(await seed.dispose()).toBe(true);
  const app = await buildApp({
    env,
    sink: new WebLogSink(() => {}),
  });
  const running = await app.serve({ port: 0 });
  try {
    const api = (path: string, body?: object) =>
      fetch(`${running.url}${path}`, {
        method: body ? "POST" : "GET",
        body: body ? JSON.stringify(body) : undefined,
        headers: { "content-type": "application/json" },
      });
    await until(async () => (await json(await api("/api/status"))).ready);
    const ladderPath = "/api/settings/effort-levels";
    const legacyBytes = Buffer.from(
      await Bun.file(ladderPathOnDisk).arrayBuffer(),
    );
    const existingLadder = await json(await api(ladderPath));
    expect(existingLadder.levels["6"]).toEqual({
      model: level.model,
      reasoning: "max",
    });
    expect(Buffer.from(await Bun.file(ladderPathOnDisk).arrayBuffer())).toEqual(
      legacyBytes,
    );
    for (const invalid of [0, 7]) {
      expect(
        (
          await api(ladderPath, {
            levels: { ...existingLadder.levels, [invalid]: level },
          })
        ).status,
      ).toBe(422);
      expect(
        (await api(ladderPath, { ...existingLadder, default_level: invalid }))
          .status,
      ).toBe(422);
      expect((await api("/api/conversations", { level: invalid })).status).toBe(
        422,
      );
      expect(
        (
          await api("/api/conversations/spawn", {
            id: "rejectlevel",
            effort: invalid,
          })
        ).status,
      ).toBe(422);
    }
    for (const id of ["migration-level", "migration-default"]) {
      expect(app.instance.conversations.load(id)).toMatchObject({
        level: 3,
        model: "recurse-test/ladder",
        effort: "low",
        model_choice_version: 1,
      });
      expect(
        (await app.instance.agentStore.loadPersistedAgent(id))[0],
      ).toMatchObject({
        model: "recurse-test/ladder",
        effort: "low",
        model_choice_version: 1,
      });
    }
    for (const id of ["migration-pin", "migration-resumed"])
      expect(app.instance.conversations.load(id)).toMatchObject({
        model: "recurse-test/offladder",
        effort: "high",
      });
    expect(
      app.instance.conversations.load("migration-pin")?.pending_model,
    ).toMatchObject({ model: level.model, level: 2, effort: "high" });
    expect(
      await Bun.file(
        join(env.CHAT_DATA_DIR!, "conversation-model-choices.json"),
      ).json(),
    ).toMatchObject({ version: 1, rewritten: 3 });
    const created = await api("/api/conversations", {
      model: "recurse-test/offladder",
    });
    expect(created.status).toBe(200);
    const cid = String((await json(created)).id);
    const stored = app.instance.conversations.load(cid)!;
    expect(stored.level ?? null).toBeNull();
    expect(stored.model).toBe("recurse-test/offladder");
    expect(stored.backend).toBe("durable");
    expect(app.instance.conversations.conversationSettings(stored)).toEqual([
      "recurse-test/offladder",
      String(stored.effort),
    ]);

    const sent = await api(`/api/conversations/${cid}/deliver`, {
      content: "hello",
    });
    expect(sent.status).toBe(200);
    expect((await json(sent)).ok).toBe(true);
    await until(
      async () => seen.includes("offladder") && seen.includes("ladder"),
    );
    expect(new Set(seen)).toEqual(new Set(["offladder", "ladder"]));
    const inspected = await json(await api(`/api/conversations/${cid}/prompt`));
    expect(inspected.request.model.modelId).toBe("offladder");
    expect(inspected.naming.request.model.modelId).toBe("ladder");
    await until(
      async () =>
        (await json(await api(`/api/conversations/${cid}`))).status === "idle",
    );
    const ladderCreated = await api("/api/conversations", {
      level: 3,
      title: "Existing ladder agent",
    });
    expect(ladderCreated.status).toBe(200);
    const ladderCid = String((await json(ladderCreated)).id);
    const deliver = async (
      model: string,
      id = ladderCid,
      reasoning = model === "ladder" ? "low" : "high",
    ) => {
      const count = turns.length;
      expect(
        (
          await api(`/api/conversations/${id}/deliver`, {
            content: "hello",
          })
        ).status,
      ).toBe(200);
      await until(async () => {
        const row = await json(await api(`/api/conversations/${id}`));
        return turns.length > count && row.status === "idle";
      });
      expect(turns.slice(count)).toEqual([model]);
      const { request } = await json(
        await api(`/api/conversations/${id}/prompt`),
      );
      expect(request.model.modelId).toBe(model);
      expect(request.options.reasoning).toBe(reasoning);
    };
    await deliver("ladder");
    const modelOnly = await json(
      await api("/api/conversations/migration-default/model", {
        model: level.model,
      }),
    );
    expect(modelOnly.pending_model).toMatchObject({
      model: level.model,
      effort: "low",
    });
    await deliver("ladder", "migration-default");
    expect(app.instance.conversations.load("migration-default")?.effort).toBe(
      "low",
    );
    const changed = { model: "recurse-test/offladder", reasoning: "high" };
    expect(
      (
        await api("/api/settings/effort-levels", {
          levels: { 1: level, 2: level, 3: changed, 4: level, 5: level },
        })
      ).status,
    ).toBe(200);
    expect((await Bun.file(ladderPathOnDisk).json()).levels).not.toHaveProperty(
      "6",
    );
    await deliver("ladder");
    await deliver("ladder", "migration-level");
    expect(await app.instance.conversations.migrateModelChoices()).toBe(0);
    const fresh = await json(
      await api("/api/conversations", { level: 3, title: "New ladder agent" }),
    );
    await deliver("offladder", fresh.id);
    const derived = await json(
      await api("/api/conversations", { level: 6, title: "Derived level six" }),
    );
    await deliver("ladder", derived.id, "max");
    const sixth = { model: "recurse-test/sixth", reasoning: "medium" };
    const saved = await api(ladderPath, {
      default_level: 6,
      levels: { ...existingLadder.levels, 3: changed, 6: sixth },
    });
    expect(saved.status).toBe(200);
    expect((await json(await api(ladderPath))).default_level).toBe(6);
    const atSix = await api("/api/conversations", {
      level: 6,
      title: "Level six agent",
    });
    expect(atSix.status).toBe(200);
    const sixthId = (await json(atSix)).id;
    await deliver("sixth", sixthId, sixth.reasoning);
    expect(app.instance.conversations.load(sixthId)).toMatchObject({
      level: 6,
      model: sixth.model,
      effort: sixth.reasoning,
    });
    const selected = await api(`/api/conversations/${ladderCid}/model`, {
      level: 3,
    });
    expect(selected.status).toBe(200);
    expect((await json(selected)).pending_model).toEqual({
      level: 3,
      model: changed.model,
      effort: changed.reasoning,
    });
    expect(
      (
        await api("/api/settings/effort-levels", {
          levels: { 1: level, 2: level, 3: level, 4: level, 5: level },
        })
      ).status,
    ).toBe(200);
    expect((await json(await api(ladderPath))).levels["6"]).toEqual(sixth);
    await deliver("offladder");
    expect(app.instance.conversations.load(ladderCid)).toMatchObject({
      level: 3,
      model: changed.model,
      effort: changed.reasoning,
    });
    const turnCount = turns.length;
    delete env.RECURSE_TEST_KEY;
    await app.instance.durable.send(
      ladderCid,
      "Reply after sign out",
      "signed-out",
    );
    await until(async () =>
      (
        await json(await api(`/api/conversations/${ladderCid}/view`))
      ).blocks.some((block: { error?: string }) =>
        block.error?.includes("Pick an effort level again"),
      ),
    );
    await until(async () => !app.instance.durable.isRunning(ladderCid));
    const opened = await app.instance.durable.open(ladderCid);
    await opened.reporter?.kick();
    await Promise.all(app.detached);
    expect(
      await Bun.file(app.instance.config.paths.AVAILABLE_MODELS_FILE).exists(),
    ).toBe(false);
    expect(turns).toHaveLength(turnCount);
    env.RECURSE_TEST_KEY = "loopback-only";
    const spec =
      app.instance.config.models.customModelProviders()["recurse-test"]!;
    writeFileSync(
      join(config, "model-providers.json"),
      JSON.stringify({
        default: "recurse-test/ladder",
        providers: {
          "recurse-test": {
            ...spec,
            models: [{ id: "ladder", context_window: 100000 }],
          },
        },
      }),
    );
    await until(
      async () =>
        app.instance.config.models.customModelProviders()["recurse-test"]!
          .models.length === 1,
    );
    expect(
      (await app.instance.durable.models()).getModel(
        "recurse-test",
        "offladder",
      ),
    ).toBeUndefined();
    await expect(
      app.instance.durable.send(
        ladderCid,
        "Reply after model removal",
        "removed-model",
      ),
    ).rejects.toThrow("Pick an effort level again");
    expect(turns).toHaveLength(turnCount);
    expect(
      app.instance.conversations.load(ladderCid, {
        withPending: false,
        fields: ["id", "backend", "status", "missing"],
      }),
    ).toEqual({ id: ladderCid, backend: "durable", status: "idle" });
  } finally {
    await running.close();
    await app.instance.shutdown();
    await Promise.all(app.detached);
    rmSync(root, { recursive: true, force: true });
  }
}, 180_000);

// Feature: #4532 an installed provider signs two agents in with one token refresh.
test("an installed model provider signs in, refreshes once across agents and forgets the sign-in on removal", async () => {
  const { env, root } = appWorld();
  const config = join(env.CHAT_DATA_DIR!, "config");
  mkdirSync(config, { recursive: true });
  writeFileSync(
    join(config, "model-providers.json"),
    JSON.stringify({
      providers: {
        paper: {
          base_url: "http://127.0.0.1:" + provider.port + "/v1",
          wire_api: "completions",
          env_key: "PAPER_MODEL_KEY",
          models: [{ id: "page", context_window: 100000 }],
        },
      },
    }),
  );
  const name = "colours";
  const model = "paint/blue";
  const folder = join(env.CHAT_DATA_DIR!, "plugins", name);
  const source = () => {
    mkdirSync(folder, { recursive: true });
    writeFileSync(
      join(folder, "plugin.json"),
      JSON.stringify({
        name,
        title: "Colours",
        description: "A model for painting.",
      }),
    );
    writeFileSync(
      join(folder, "server.ts"),
      `export default ({wrap,route})=>{
     let refreshes=0;
     const models={base_url:"http://127.0.0.1:${provider.port}/v1",wire_api:"completions",models:[{id:"blue",context_window:100000,effort:null}]};
     const signIn={
       async start(){return {url:"https://example.test/authorize",state:"private-verifier"}},
       async finish(code,state){if(code!=="confirmed"||state!=="private-verifier")throw Error("private-verifier");return {access:"old-paint",refresh:"new-brush",expires:1}},
       async refresh(value){if(value!=="new-brush")throw Error();refreshes++;return {access:"paint-approved"}}
     };
     let waiting=false;
     const device={
       async start(){return {url:"https://example.test/device",code:"SKY",state:"private-verifier"}},
       async finish(code,state,signal){
         if(code!==undefined||state!=="private-verifier")throw Error();
         waiting=true;
         return new Promise((_,reject)=>signal.addEventListener("abort",()=>reject(Error("private-verifier"))));
       }
     };
     const paper={...signIn,async refresh(_,signal){return (await fetch("http://127.0.0.1:${provider.port}/rotate",{signal})).json()}};
     wrap("models.providers",next=>()=>[...next(),{name:"paint",models,signIn},{name:"ink",models,signIn:device},{name:"paper",signIn:paper}]);
     route("GET","/waiting",()=>Response.json(waiting));
     route("GET","/refreshes",()=>Response.json(refreshes));
   }`,
    );
  };
  source();
  const open = () => buildApp({ env, sink: new WebLogSink(() => {}) });
  let app = await open();
  let running = await app.serve({ port: 0 });
  const close = async () => {
    await running.close();
    await app.instance.shutdown();
    await Promise.all(app.detached);
  };
  try {
    const api = async (path: string, body?: object, status = 200) => {
      const response = await fetch(running.url + path, {
        method: body ? "POST" : "GET",
        headers: { origin: running.url, "content-type": "application/json" },
        body: body ? JSON.stringify(body) : undefined,
      });
      expect(response.status).toBe(status);
      const data = await json(response);
      expect(JSON.stringify(data)).not.toMatch(
        /private-verifier|old-paint|new-brush|paint-approved|paper-approved|paper-key/,
      );
      return data;
    };
    await until(async () => app.instance.lifecycle.readinessSnapshot().ready);
    const own = (action: string) =>
      api("/api/settings/plugins/own", { name, action });
    const list = async () =>
      (await api("/api/v1/providers")).providers.find(
        (p: { name: string }) => p.name === "custom:paint",
      );
    const saved = "/api/v1/providers/custom:paper/sign-in";
    await api(saved, { key: "paper-key" });
    await own("on");
    const page = (
      await api("/api/conversations", { title: "paper", model: "paper/page" })
    ).id;
    const write = () =>
      api("/api/conversations/" + page + "/deliver", { content: "hello" });
    await write();
    await until(async () => !app.instance.durable.isRunning(page));
    expect(paper).toEqual([true]);
    expect(await list()).toMatchObject({ signed_in: false });
    const path = "/api/v1/providers/custom:paint/sign-in";
    const stale = await api(path, {});
    const { url, attempt } = await api(path, {});
    expect(url).toBe("https://example.test/authorize");
    await api(path, { cancel: stale.attempt });
    await api(path + "?attempt=" + attempt, { code: "wrong" }, 502);
    await api(path + "?attempt=" + attempt, { code: "confirmed" });
    await api(path, { cancel: attempt });
    expect(await list()).toMatchObject({ signed_in: true });
    const ids: string[] = [];
    for (const title of ["sky", "sea"])
      ids.push((await api("/api/conversations", { title, model })).id);
    await Promise.all(
      ids.map((id) =>
        api("/api/conversations/" + id + "/deliver", { content: "hello" }),
      ),
    );
    await until(async () =>
      ids.every((id) => !app.instance.durable.isRunning(id)),
    );
    for (const id of ids)
      expect(
        JSON.stringify(await api("/api/conversations/" + id + "/view")),
      ).toContain("scripted reply");
    expect(approved).toEqual([true, true]);
    expect(await api("/plugins/colours/refreshes")).toBe(1);
    const device = "/api/v1/providers/custom:ink/sign-in";
    const current = await api(device, {});
    expect(current.user_code).toBe("SKY");
    const polling = api(
      device + "?attempt=" + current.attempt,
      { poll: true },
      502,
    );
    await until(() => api("/plugins/colours/waiting"));
    const login = await api(saved, {});
    await api(saved + "?attempt=" + login.attempt, { code: "confirmed" });
    const form = "/api/pi/custom-provider-auth/paper/";
    await api(form + "logout?plugin=", {}, 409);
    await api(form + "api-key?plugin=", { key: "from-old-form" }, 409);
    const dialog = await api(saved, {});
    await write();
    await until(async () => rotations === 1);
    expect(await app.instance.durable.stop(page)).toBe(true);
    await own("off");
    await polling;
    release.resolve();
    await api(saved + "?plugin=colours", { cancel: dialog.attempt }, 409);
    await api(form + "logout?plugin=colours", {}, 409);
    expect((await api("/api/pi/custom-provider-auth")).paper.configured).toBe(
      true,
    );
    await expect(
      app.instance.durable.send(
        ids[0]!,
        "After turning off",
        "disabled-provider",
      ),
    ).rejects.toThrow("Pick an effort level again");
    expect(await list()).toBeUndefined();
    expect(app.instance.conversations.load(ids[0]!)?.model).toBe(model);
    await own("on");
    await api(device + "?attempt=" + current.attempt, { poll: true }, 502);
    expect(await list()).toMatchObject({ signed_in: true });
    await until(async () => !app.instance.durable.isRunning(page));
    await write();
    await until(async () => !app.instance.durable.isRunning(page));
    expect(rotations).toBe(1);
    expect(paper).toEqual([true, true]);
    const pending = await api(device, {});
    const during = api(
      device + "?attempt=" + pending.attempt,
      { poll: true },
      502,
    );
    await until(() => api("/plugins/colours/waiting"));
    await own("remove");
    await during;
    await close();
    source();
    app = await open();
    running = await app.serve({ port: 0 });
    await until(async () => app.instance.lifecycle.readinessSnapshot().ready);
    await own("on");
    expect(await list()).toMatchObject({ signed_in: false });
    const status = await api("/api/pi/custom-provider-auth");
    expect(status.ink.configured).toBe(false);
    expect(status.paper).toMatchObject({ configured: true, signed_in: false });
  } finally {
    release.resolve();
    await close();
    await retireTemp(root);
  }
});
