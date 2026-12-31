import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  rmdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { fauxHost, held, until } from "./fixtures/durable_host/host";
import { damageTaskPage } from "./fixtures/durable_sqlite/damaged_page";
import { cleanOnce, markerRecord, rootFromEnv } from "../../tools/worktree";
import { Cancelled } from "../../src/utils/tasks";
import { TreeLifecycleBusy } from "../../src/agents/lifecycle/mutation_guard";
import { TakenOverReapBlocked } from "../../src/agents/runtime/pi_protocol";
import { buildConversationsApp } from "./http_conversations_app";
import { build, ready, world, closeInstances } from "./fixtures/instance/world";

afterEach(closeInstances);

function managedCheckout(
  dataDir: string,
  name: string,
  holder: string,
): string {
  const checkout = join(dataDir, "worktrees", name);
  const markers = join(dataDir, "worktrees", ".markers");
  mkdirSync(checkout, { recursive: true });
  mkdirSync(markers, { recursive: true });
  writeFileSync(join(checkout, "owned.txt"), "worktree contents\n");
  writeFileSync(
    join(markers, `${name}.json`),
    JSON.stringify({
      version: 1,
      name,
      path: checkout,
      holders: { [holder]: Date.now() / 1000 - 1 },
    }),
  );
  return checkout;
}

// Regression: #2401 stale membership snapshots deleted a newly admitted adopter's cwd.
test("adopting a managed checkout protects it from an older cleanup snapshot", async () => {
  const { env } = world();
  const instance = await build(env);
  await ready(instance);
  await instance.lifecycle.settleMaintenanceJobs();
  const checkout = managedCheckout(env.CHAT_DATA_DIR!, "adopted", "absent");
  const root = rootFromEnv(env.CHAT_DATA_DIR!);
  let cid = "";
  const result = await cleanOnce(root, async () => {
    const snapshot: [number, Set<string>, boolean, Set<string>] = [
      Date.now() / 1000,
      new Set(),
      true,
      new Set(),
    ];
    cid = String(
      (
        await instance.create.create({
          title: "new adopter",
          workdir: checkout,
        })
      ).id,
    );
    return snapshot;
  });
  expect(result).toBe("cleaned-0");
  expect(existsSync(checkout)).toBe(true);
  expect(markerRecord(root, "adopted")?.holders).toMatchObject({
    [cid]: expect.any(Number),
  });
});

// Regression: #2166 concurrent creates returned 500 rather than retryable refusal
test("concurrent user creates return a retryable refusal, not 500", async () => {
  const { root, env } = world();
  const instance = await build(env);
  await ready(instance);
  let release!: () => void;
  let entered!: () => void;
  const inside = new Promise<void>((resolve) => (entered = resolve));
  const gate = new Promise<void>((resolve) => (release = resolve));
  const refresh = instance.spawnWorkdir.refresh.bind(instance.spawnWorkdir);
  instance.spawnWorkdir.refresh = async () => {
    entered();
    await gate;
    return refresh();
  };
  const app = await buildConversationsApp(join(root, "http"), {
    patch: (deps) => {
      deps.create.create = instance.create.create.bind(instance.create);
    },
  });
  try {
    const create = () =>
      fetch(`http://127.0.0.1:${app.running.port}/api/conversations`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
    const first = create();
    await inside;
    const second = await create();
    release();
    expect((await first).status).toBe(200);
    expect(second.status).toBe(503);
    expect(await second.json()).toEqual({
      detail: "Agent creation is busy. Try again shortly.",
    });
  } finally {
    release();
    await app.running.close();
  }
});

// Regression: #4103 A corrupt task page kept the deletion retrying with a generic failure forever.
test("deletion pauses on a damaged task page but retries temporary storage failures", async () => {
  const { env } = world();
  const instance = await build(env);
  const { host, faux, records } = fauxHost(env.CHAT_DATA_DIR!);
  const cid = "c1";
  const path = host.storagePath(cid);
  await instance.conversations.save(records.c1!);
  const reply = held(fauxAssistantMessage("not sent"));
  faux.setResponses([reply.step]);
  try {
    await host.send(cid, "restart", "first");
    await reply.started;
  } finally {
    await host.close();
    reply.release();
  }
  const { damaged } = damageTaskPage(path);
  const retry = async () => {
    await instance.reap.requestReap(cid);
    await instance.reap.applyReaps();
    return instance.conversations.load(cid);
  };
  renameSync(path, `${path}.saved`);
  mkdirSync(path);
  expect(await retry()).toMatchObject({
    reap_deferred_reason: "durable conversation quiesce failed",
    reap_retry_attempt: 1,
  });
  expect(instance.deferredReaps.contains(cid)).toBe(true);
  expect(await instance.durable.retire(cid)).toBe(false);
  rmdirSync(path);
  writeFileSync(path, damaged);
  expect(await retry()).toMatchObject({
    reap_deferred: true,
    status: "interrupted",
    status_reason: expect.stringContaining("damaged conversation database"),
  });
  expect(instance.deferredReaps.contains(cid)).toBe(false);
  expect(new Uint8Array(readFileSync(path))).toEqual(damaged);
  expect(await instance.durable.archive.get(cid)).toBeNull();
  expect(await instance.durable.send(cid, "no new work", "second")).toBeNull();
  renameSync(`${path}.saved`, path);
  expect(await retry()).toBeNull();
  expect(await instance.durable.archive.get(cid)).toMatchObject({
    cid,
    reason: "reap",
  });
});

// Regression: #3628 Legacy holds still block agent-initiated deletion.
test("startup preserves a legacy hold against agent-initiated deletion", async () => {
  const { env } = world();
  const instance = await build(env);
  const fields = { backend: "durable", model_choice_version: 1 };
  for (const row of [
    { ...fields, id: "caller" },
    { ...fields, id: "held", parent: "caller", pinned: true },
    { ...fields, id: "released", pinned: true, taken_over: false },
  ]) {
    instance.agentStore.enqueueMetadata(row.id, row);
    expect(await instance.agentStore.flush(row.id)).toBe(true);
  }
  await ready(instance);

  await expect(
    instance.reap.requestReap("held", "caller"),
  ).rejects.toBeInstanceOf(TakenOverReapBlocked);
  expect(instance.conversations.load("held")).toMatchObject({
    taken_over: true,
  });
  expect(instance.conversations.load("released")).toMatchObject({
    taken_over: false,
  });
});

// Regression: #3031 Deletion awaits recoverable legacy tool-detail retirement.
test("consumer seams reach their owners", async () => {
  const { root, env } = world();
  const logs: string[] = [];
  const instance = await build(env, { logs });
  await ready(instance);
  const conv = await instance.create.create({ title: "gated" });
  const cid = String(conv.id);
  instance.lifecycle.importFinal = false;
  await expect(instance.create.create({ title: "refused" })).rejects.toThrow(
    "startup import incomplete",
  );
  expect(await instance.delivery.deliver(cid, "refused")).toBeNull();
  instance.lifecycle.importFinal = true;

  await instance.tasks
    .spawn("cancelled_probe", async () => {
      throw new Cancelled();
    })
    .catch(() => undefined);
  await instance.tasks
    .spawn("failing_probe", async () => {
      throw new Error("probe");
    })
    .catch(() => undefined);
  const detached = logs.filter((l) => l.includes("detached_task_failed"));
  expect(detached.some((l) => l.includes("failing_probe"))).toBe(true);
  expect(detached.some((l) => l.includes("cancelled_probe"))).toBe(false);

  const details = join(root, "data", "tool_artifacts");
  const ownerDir = join(
    details,
    createHash("sha256").update(cid, "utf8").digest("hex"),
  );
  mkdirSync(ownerDir, { recursive: true });
  expect(await instance.reap.reap(cid)).toContain(cid);
  expect(existsSync(ownerDir)).toBe(false);
});

// Regression: #3752 a move during a reap returned 200, then the reap deleted the moved-out agent or left a moved-in agent under a deleted parent.
test("moves out of or into a subtree being deleted are refused while its reap waits on a process", async () => {
  const { env } = world();
  env.RECURSE_PROCESS_TERM_GRACE = "60";
  const instance = await build(env);
  await ready(instance);
  const id = async (title: string, parent: string | null = null) =>
    String((await instance.create.create({ title, parent })).id);
  const doomed = await id("doomed");
  const leaving = await id("leaving", doomed);
  const cold = await id("cold", doomed);
  const arriving = await id("arriving");
  const [stubborn] = await instance.processes.spawnTracked(
    [
      process.execPath,
      "-e",
      "process.on('SIGTERM', () => {}); console.log('ready'); setInterval(() => {}, 1000);",
    ],
    "pi-rpc",
    { cid: doomed, spawn: { stdout: "pipe" } },
  );
  const reader = (stubborn.stdout as ReadableStream<Uint8Array>).getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toContain(
    "ready",
  );
  reader.releaseLock();
  const deleting = instance.reap.reap(doomed);
  const deferred = (cid: string) =>
    instance.conversations.load(cid, { withPending: false })?.reap_deferred ===
    true;
  try {
    await until(() => [doomed, leaving, cold].every(deferred), 30_000);
    const moveOut = await instance.tree.requestReparent(leaving, null);
    const moveIn = await instance.tree.requestReparent(arriving, cold);
    process.kill(stubborn.pid, "SIGKILL");
    expect((await deleting).sort()).toEqual([doomed, leaving, cold].sort());
    const parent = String(instance.conversations.load(arriving)?.parent ?? "");
    expect({
      moveOut,
      moveIn,
      arrivingParentExists:
        parent === "" || instance.conversations.load(parent) !== null,
    }).toEqual({
      moveOut: {
        ok: false,
        error: `'${leaving}' is being deleted and cannot be moved.`,
      },
      moveIn: {
        ok: false,
        error: `'${cold}' is being deleted; choose another target.`,
      },
      arrivingParentExists: true,
    });
  } finally {
    stubborn.kill("SIGKILL");
    await deleting.catch(() => undefined);
  }
});

async function timed<T>(fn: () => Promise<T> | T): Promise<[T, number]> {
  const started = performance.now();
  const value = await fn();
  return [value, performance.now() - started];
}

// Regression: #2460 external create admission was unbounded and held its lease.
test("FI-1: an external lease delays no tree, view or Stop request", async () => {
  const { root, env } = world();
  const instance = await build(env);
  await ready(instance);
  const conv = await instance.create.create({ title: "held" });
  const cid = String(conv.id);
  expect(await instance.reads.readViewWindow(cid)).toBeObject();
  const holder = Bun.spawn(
    ["flock", "-x", join(root, "data"), "sh", "-c", "printf 'held\\n'; cat"],
    {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "inherit",
    },
  );
  try {
    const reader = holder.stdout.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain(
      "held",
    );
    reader.releaseLock();
    let created = false;
    const waiting = instance.create
      .create({ title: "after" })
      .then(() => (created = true));
    await until(
      () =>
        instance.createTasks.names().some((name) => name.startsWith("create:")),
      30_000,
    );
    expect(created).toBe(false);
    const [rows, treeMs] = await timed(() => instance.treeView.serve());
    expect(rows.map((row) => row.id)).toContain(cid);
    const [view, viewMs] = await timed(() =>
      instance.reads.readViewWindow(cid),
    );
    expect(view).toBeObject();
    const [stopped, stopMs] = await timed(() => instance.tree.requestStop(cid));
    expect(stopped).toBe(false);
    console.log("lease-held request durations ms", { treeMs, viewMs, stopMs });
    expect(created).toBe(false);
    await expect(waiting).rejects.toThrow(TreeLifecycleBusy);
    holder.stdin.end();
    await holder.exited;
    expect((await instance.create.create({ title: "after" })).id).toBeString();
  } finally {
    holder.kill();
    await holder.exited;
  }
});
