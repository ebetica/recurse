import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { until } from "./fixtures/durable_host/host";
import {
  buildFaux,
  closeInstances,
  ready,
  world,
} from "./fixtures/instance/world";
import { buildConversationsApp } from "./http_conversations_app";

afterEach(closeInstances);

type Counts = Record<"input" | "output" | "cache_read" | "cache_write", number>;
const zero = (): Counts => ({
  input: 0,
  output: 0,
  cache_read: 0,
  cache_write: 0,
});
const add = (a: Counts, b: Counts): Counts => ({
  input: a.input + b.input,
  output: a.output + b.output,
  cache_read: a.cache_read + b.cache_read,
  cache_write: a.cache_write + b.cache_write,
});

// Feature: #3902 lifetime token usage survives Clear and folds deleted subagents into their parent.
test("token usage keeps own, live, deleted and total counts across Clear and reaping", async () => {
  const { root, env } = world();
  const { instance, faux } = await buildFaux(env);
  faux.setResponses(
    Array.from({ length: 40 }, (_, i) => fauxAssistantMessage(`Reply ${i}`)),
  );
  await ready(instance, 10_000);
  const app = await buildConversationsApp(join(root, "http"), {
    patch: (routes) => {
      routes.reads.readTokenUsage = (cid) => instance.reads.readTokenUsage(cid);
    },
  });
  try {
    const create = async (title: string, parent?: string) =>
      String((await instance.create.create({ title, parent })).id);
    const parent = await create("Parent");
    const child = await create("Child", parent);
    const grandchild = await create("Grandchild", child);
    const quiet = async () => {
      for (const cid of [parent, child, grandchild])
        if (instance.conversations.load(cid))
          await (await instance.durable.open(cid)).reporter?.kick();
      return instance.durable.runningCount() === 0;
    };
    const send = async (cid: string, text: string) => {
      await instance.delivery.deliver(cid, text, { origin: "operator" });
      await until(quiet);
    };
    const history = async (cid: string) => {
      let sum = zero();
      for (const block of (await instance.durable.view(cid, { limit: 200 }))
        .blocks as any[])
        if (block.role === "assistant" && block.usage)
          sum = add(sum, {
            input: block.usage.input,
            output: block.usage.output,
            cache_read: block.usage.cacheRead,
            cache_write: block.usage.cacheWrite,
          });
      return sum;
    };
    const route = async (cid: string) =>
      (await (
        await fetch(
          `http://127.0.0.1:${app.running.port}/api/conversations/${cid}/token-usage`,
        )
      ).json()) as Record<string, unknown>;

    await send(parent, "Parent first");
    await send(child, "Child first");
    await send(grandchild, "Grandchild first");
    const childBeforeClear = await history(child);
    expect(childBeforeClear.output).toBeGreaterThan(0);
    await instance.durable.clear(child);
    await until(
      () => instance.durable.metadata(child).pending_actions.length === 0,
    );
    expect(await history(child)).toEqual(zero());
    await send(child, "Child after clear");
    const childOwn = add(childBeforeClear, await history(child));
    const grandOwn = await history(grandchild);
    expect(grandOwn.output).toBeGreaterThan(0);

    expect(await route(child)).toEqual({
      own: childOwn,
      live_subagents: grandOwn,
      deleted_subagents: zero(),
      total: add(childOwn, grandOwn),
      since: null,
    });

    expect(await instance.reap.reap(grandchild)).toEqual([grandchild]);
    await until(quiet);
    const parentOwn = await history(parent);
    const childAfterReap = add(childBeforeClear, await history(child));
    expect(await route(parent)).toEqual({
      own: parentOwn,
      live_subagents: childAfterReap,
      deleted_subagents: grandOwn,
      total: add(parentOwn, add(childAfterReap, grandOwn)),
      since: null,
    });
    const response = await fetch(
      `http://127.0.0.1:${app.running.port}/api/conversations/${grandchild}/token-usage`,
    );
    expect(response.status).toBe(404);
  } finally {
    await app.running.close();
  }
}, 30_000);
