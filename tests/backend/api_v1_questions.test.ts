import { expect, test } from "bun:test";
import { cp, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  createModels,
  fauxProvider,
  fauxAssistantMessage,
} from "@earendil-works/pi-ai";
import { ensureAgentToken } from "../../src/auth/agent_token";
import { buildApp, WebLogSink } from "../../src/web/app";
import { until } from "./fixtures/durable_host/host";
import { retireTemp } from "./fixtures/retire_temp";
import { appWorld, PASSWORD } from "./web_app_support";

// Feature: #4499 An installed copy can ask, resume and deliver answers but only the owner can answer over HTTP.
test("Questions runs from the user's folder and accepts only the owner's answer", async () => {
  const { root, env } = appWorld({ password: true });
  const data = env.CHAT_DATA_DIR!;
  const plugins = join(data, "plugins");
  await mkdir(join(data, "config"), { recursive: true });
  await writeFile(join(data, "config", "plugins.json"), '{"questions":false}');
  const copy = join(plugins, "polls");
  await cp("src/extensions/plugins/questions", copy, { recursive: true });
  for (const file of ["plugin.json", "methods.ts"]) {
    const path = join(copy, file);
    await writeFile(
      path,
      (await Bun.file(path).text()).replace('"questions"', '"polls"'),
    );
  }
  const consumer = join(plugins, "colour");
  await mkdir(consumer);
  await writeFile(
    join(consumer, "plugin.json"),
    '{"name":"colour","needs":["polls"]}',
  );
  await writeFile(
    join(consumer, "server.ts"),
    `import {answered} from "../polls/contract";
    export default ({wrap})=>wrap(answered,next=>async event=>event.handler.name==="colour"?"Paint it "+event.answer:next(event));`,
  );
  const app = await buildApp({ env, sink: new WebLogSink(() => {}) });
  const faux = fauxProvider({ tokensPerSecond: 20000 });
  const models = createModels();
  models.setProvider(faux.provider);
  Object.assign(app.instance.durable.deps, {
    models,
    settings: () => ["faux/faux-1", "off"],
  });
  const running = await app.serve({ port: 0 });
  try {
    await until(() => app.instance.lifecycle.readinessSnapshot().ready);
    const agent = String(
      (await app.instance.create.create({ title: "Palette" })).id,
    );
    const login = await fetch(`${running.url}/login`, {
      method: "POST",
      redirect: "manual",
      body: new URLSearchParams({ password: PASSWORD }),
    });
    const owner = { cookie: login.headers.get("set-cookie")!.split(";")[0]! };
    const post = (
      path: string,
      body: object,
      headers: Record<string, string> = owner,
    ) =>
      fetch(running.url + path, {
        method: "POST",
        headers: {
          origin: new URL(running.url).origin,
          "sec-fetch-site": "same-origin",
          "content-type": "application/json",
          ...headers,
        },
        body: JSON.stringify(body),
      });
    const link = await post("/api/settings/share-links", {
      agent,
      label: "Review",
    });
    if (!link.ok) throw new Error(await link.text());
    const [path, secret] = ((await link.json()) as { path: string }).path.split(
      "#",
    );
    const session = await post(`${path}/session`, { secret }, {});
    const guest = { cookie: session.headers.get("set-cookie")!.split(";")[0]! };
    const loopback = {
      "x-loopback-token": await ensureAgentToken(data, agent),
    };
    for (const [set, status] of [
      [{ tools: ["read"] }, 403],
      [{ environments: ["local"] }, 403],
      [{ tools: ["plugin:memory"], environments: ["local"] }, 200],
    ] satisfies [import("../../src/permissions").PermissionSet, number][]) {
      const id = String(
        (
          await app.instance.create.create({
            permissions: { name: "custom", set },
          })
        ).id,
      );
      const response = await post(
        "/api/v1/plugins/memory/read",
        { agent: id },
        { "x-loopback-token": await ensureAgentToken(data, id) },
      );
      expect(response.status).toBe(status);
    }
    const manage = async (name: string, action: string) =>
      expect(
        (await post("/api/settings/plugins/own", { name, action })).status,
      ).toBe(200);
    const base = "/api/v1/plugins/polls/";
    const list = () => post(base + "list", { agent });
    expect((await list()).status).toBe(404);
    await manage("polls", "on");
    await manage("colour", "on");
    const ask = {
      agent,
      question: "Which colour?",
      answers: ["blue", "red"],
      handler: { name: "colour", data: null },
    };
    expect((await post(base + "ask", ask)).status).toBe(200);
    const { questions } = (await (await list()).json()) as {
      questions: { id: string }[];
    };
    expect(questions).toMatchObject([
      { question: ask.question, answers: ask.answers },
    ]);
    const input = { agent, question: questions[0]!.id, answer: "blue" };
    for (const other of [
      { ...ask, needs: "colour" },
      { ...ask, handler: { name: "ink", data: null } },
      { ...ask, answers: ["green"] },
    ])
      expect((await post(base + "ask", other)).status).toBe(200);
    const pending = (await (await list()).json()) as {
      questions: { id: string }[];
    };
    expect(pending.questions).toHaveLength(3);
    for (const caller of [guest, loopback]) {
      expect((await post(base + "answer", input, caller)).status).toBe(403);
      expect((await post(base + "ask", ask, caller)).status).toBe(403);
    }
    await manage("polls", "off");
    expect((await list()).status).toBe(404);
    await manage("polls", "on");
    expect(await (await list()).json()).toEqual(pending);
    expect(
      (await post(base + "answer", { ...input, answer: "other" })).status,
    ).toBe(422);
    let received = "";
    faux.setResponses([
      async (request) => {
        received = JSON.stringify(request.messages);
        return fauxAssistantMessage("Done");
      },
    ]);
    expect((await post(base + "answer", input)).status).toBe(200);
    await until(() => !!received);
    expect(received).toContain("Paint it blue");
    expect(await (await list()).json()).toEqual({
      questions: pending.questions.filter(({ id }) => id !== input.question),
    });
    expect((await post(base + "answer", input)).status).toBe(404);
  } finally {
    await running.close();
    await app.instance.shutdown();
    await Promise.all(app.detached);
    await retireTemp(root);
  }
});
