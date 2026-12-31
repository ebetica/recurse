import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { until } from "./fixtures/durable_host/host";
import {
  buildFaux,
  closeInstances,
  ready,
  world,
} from "./fixtures/instance/world";

afterEach(closeInstances);

// Regression: #4415 an accepted answer was lost when its delivery failed, and hung the chat when a clear followed it
test("an answer the server accepts always reaches the agent", async () => {
  const { env } = world();
  const config = join(env.CHAT_DATA_DIR!, "config");
  mkdirSync(config, { recursive: true });
  writeFileSync(join(config, "plugins.json"), '{"sandbox":true}');
  const { faux, logs, rebuild, ...built } = await buildFaux(env);
  let { instance } = built;
  await ready(instance);
  const cid = String((await instance.create.create({ title: "Asks" })).id);
  let { durable } = instance;
  const { settings } = durable.deps;
  const text = async () => JSON.stringify(await durable.view(cid));
  const ask = async (question: string) => {
    faux.setResponses([
      ...[
        fauxToolCall("tool_search", { query: "extend_permissions" }),
        fauxToolCall("extend_permissions", {
          folders: [`/srv/${question}`],
          reason: question,
        }),
      ].map((call) => fauxAssistantMessage(call, { stopReason: "toolUse" })),
      fauxAssistantMessage(`Asked: ${question}`),
      fauxAssistantMessage(`Heard about ${question}`),
    ]);
    await instance.delivery.deliver(cid, "Go", { origin: "operator" });
    await until(async () => (await text()).includes(`Asked: ${question}`));
    await until(() => !durable.isRunning(cid));
    return durable.questions(cid)[0]!.id;
  };
  const activity = join(durable.storagePath(cid), "..", "activity");
  const heard = (question: string) =>
    until(async () => (await text()).includes(`Heard about ${question}`));

  const first = await ask("Ship?");
  durable.deps.settings = () => ["faux/gone", "off"];
  expect(
    await durable.answer(cid, first, "Allow once").catch(String),
  ).toContain("Model faux/gone is unavailable.");
  expect(durable.questions(cid)).toHaveLength(1);
  durable.deps.settings = settings;

  const { answered } = durable.deps;
  durable.deps.answered = () => Promise.reject(new Error("not delivered"));
  expect(await durable.answer(cid, first, "Allow once")).toBe(true);
  const failures = () =>
    logs.filter((line) => line.includes("event=durable_answer_failed")).length;
  await until(() => failures() > 1);
  expect(durable.questions(cid)).toEqual([]);
  await until(() => !existsSync(activity));
  durable.deps.answered = answered;
  await heard("Ship?");

  const second = await ask("Restart?");
  await instance.shutdown();
  instance = await rebuild();
  ({ durable } = instance);
  await ready(instance);
  expect((await durable.question(cid, second))?.reason).toBe("Restart?");
  expect(await durable.answer(cid, second, "Allow once")).toBe(true);
  await heard("Restart?");

  let last = "";
  for (const question of ["Clear?", "Again?"]) {
    last = await ask(question);
    const answered = durable.answer(cid, last, "Allow once");
    await durable.clear(cid);
    expect(await answered).toBe(true);
    await until(() => durable.pendingActions(cid).length === 0);
    await heard(question);
    expect(await text()).not.toContain(`Asked: ${question}`);
  }
  const next = await ask("Next?");
  expect(await durable.answer(cid, last, "Allow once")).toBe(false);
  expect(await durable.answer(cid, next, "Allow once")).toBe(true);
  await heard("Next?");

  const fourth = await ask("Gone?");
  const cleared = durable.clear(cid);
  expect(await durable.answer(cid, fourth, "Allow once")).toBe(false);
  await cleared;
  await until(() => durable.pendingActions(cid).length === 0);
  expect(durable.questions(cid)).toEqual([]);
}, 30_000);
