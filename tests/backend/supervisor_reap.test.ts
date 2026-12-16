import { afterAll, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { open, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  SupervisorReap,
  SupervisorCreate,
  SpawnWorkdir,
  type DoomedScan,
  type ReapDeps,
} from "../../src/agents/supervisor";
import { DeferredReaps } from "../../src/agents/lifecycle/retry/retry_schedule";
import { archiveLiveRecord } from "../../src/agents/reap_history";
import { TreeLifecycle } from "../../src/agents/lifecycle/mutation_guard";
import { flockExclusive } from "../../src/utils/flock";
import { switchoverWorld, until } from "./fixtures/durable_host/host";
import { buildConversationsApp } from "./http_conversations_app";
import {
  ProcessCleanupPending,
  TakenOverReapBlocked,
} from "../../src/agents/runtime/pi_protocol";
import { ShellRegistry } from "../../src/pi_bg_shell";
import { ProcessLifecycle } from "../../src/process_lifecycle";
import {
  RuntimeLogger,
  type RuntimeLogRecord,
} from "../../src/observability/runtime_logging";
import { Cancelled, TaskSet } from "../../src/utils/tasks";
import { buildWorld, counter } from "./fixtures/agent_node/world";

type Json = any;
const WALL = 1_700_000_000.0;
const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const BASE = {
  title: null,
  model: "claude-opus-4-7",
  effort: "high",
  backend: "durable",
  created: WALL - 60,
  updated: WALL - 60,
  status: "idle",
};
function setup(spec: Json, overrides: Partial<ReapDeps> = {}) {
  const root = mkdtempSync(join(tmpdir(), "supervisor-reap-"));
  roots.push(root);
  for (const name of ["msgs", "trash", "mute-locks", "title-locks"])
    mkdirSync(join(root, name), { recursive: true });
  const calls: Json[] = [];
  const legacy: string[] = [];
  const logs: Json[] = [];
  const world = buildWorld({
    root,
    clock: { mono: 1000.0, wall: WALL },
    storeIds: counter("s", 3),
    sink: { write: () => {} },
    scheduler: null,
  });
  const log = new RuntimeLogger(
    "recurse.agents",
    {
      write: (record: RuntimeLogRecord) =>
        logs.push([
          record.level,
          record.message,
          record.conversation_id === "-" ? null : record.conversation_id,
        ]),
    } as never,
    10,
  );
  const records: boolean[] = [...(spec.records ?? [])];
  const shells: boolean[] = [...(spec.shells ?? [])];
  const now = () => WALL;
  const deferred = new DeferredReaps({
    conversations: world.conversations,
    dropTurnSystemPrompt: async (conv) =>
      void calls.push(["drop_prompt", conv.id, false]),
    log,
    now,
  });
  const nodes = world.nodes;
  const sorted = (s: Set<string>) => [...s].sort();
  const scan = (cid: string): DoomedScan => [
    0,
    [cid, ...world.conversations.descendants(cid)],
    new Set(),
    new Set(),
  ];
  const deps: ReapDeps = {
    errors: { ProcessCleanupPending, TakenOverReapBlocked },
    conversations: world.conversations,
    configActions: world.configActions,
    serviceBindings: world.serviceBindings,
    nodes,
    lifecycle: { guardAsync: (_s, _c, fn) => fn({} as never, null) },
    tree: {
      doomedScan: scan,
      revalidateScan: (s) =>
        s === null ? null : [[...s[1]], new Set(s[2]), new Set(s[3])],
      takeoverReapBlocker: (doomed) => {
        for (const d of doomed) {
          const conv = world.conversations.load(d, { withPending: false });
          if (conv !== null && conv.taken_over === true)
            return [d, typeof conv.title === "string" ? conv.title : null];
        }
        return null;
      },
    },
    deferred,
    processes: {
      drainReaps: async () => void calls.push(["drain"]),
      cleanupCurrentRecordsFor: async (cids) => {
        const ok = records.length ? records.shift()! : true;
        calls.push(["records", sorted(cids), ok]);
        return ok;
      },
      cleanupBackgroundRecordsFor: async (cids) => {
        const ok = shells.length ? shells.shift()! : true;
        calls.push(["shells", sorted(cids), ok]);
        return ok;
      },
      processRecordBlockersFor: async (cids) => {
        const rows = (spec.blockers ?? [])
          .filter((b: Json) => cids.has(b[0]))
          .map((b: Json) => ({
            cid: b[0],
            instanceId: b[1],
            recordId: b[2],
            pid: b[3],
            reason: b[4],
          }));
        calls.push(["blockers", sorted(cids), rows.length]);
        return rows;
      },
      stopIdleShellsFor: async () => [0, 0],
      hasRetainedShellsFor: () => false,
    },
    agentStore: {
      retireFiles: (cid) => world.agentStore.retireFiles(cid),
      close: async (cid, timeout) => {
        if ((spec.close_fail ?? []).includes(cid)) {
          calls.push(["close", cid, false]);
          return false;
        }
        const ok = await world.agentStore.close(cid, timeout);
        calls.push(["close", cid, ok]);
        return ok;
      },
      forget: (cid) => world.agentStore.forget(cid),
    },
    agentTemp: {
      newAgentTempKey: async (cid) => {
        calls.push(["new_key", cid]);
        return `20240101-fix${cid}`;
      },
      retireMemberCollection: async (cid, key) => {
        const reason = (spec.collection_fail ?? {})[cid];
        calls.push(["collection", cid, key]);
        return reason !== undefined ? [false, reason] : [true, null];
      },
      cleanupAgentTemps: async (owners) =>
        void calls.push(["cleanup_temps", owners.map((o) => [...o])]),
      markTrashDrainDue: () => void calls.push(["drain_due"]),
      addConversationUpload: async (_cid, _data, _name, options) =>
        await options!.held!(async () => ({})),
      cancelConversationCrop: async () => {},
    },
    retireLegacySession: async (conv) => (legacy.push(String(conv.id)), false),
    archiveLiveRecord: (cid, _conv, paths, date, key) => {
      calls.push([
        "archive",
        cid,
        paths.map((p) => p.split("/").pop()),
        date,
        key,
      ]);
      return !(spec.archive_fail ?? []).includes(cid);
    },
    retireToolDetails: (cid) => void calls.push(["tool_details", cid]),
    dropTurnSystemPrompt: async (conv, dropCapture) =>
      void calls.push(["drop_prompt", conv.id, dropCapture]),
    viewCache: { drop: () => false },
    deliver: async (cid, content, o) => {
      calls.push(["deliver", cid, content, o]);
      return "m1";
    },
    paths: {
      msgDir: join(root, "msgs"),
      trashDir: join(root, "trash"),
      muteLockDir: join(root, "mute-locks"),
      titleLockDir: join(root, "title-locks"),
      reviewerJournalRoot: join(root, "reviewer-journals"),
    },
    log,
    now,
    tasks: new TaskSet(() => {}),
    ...overrides,
  };
  return {
    root,
    world,
    deps,
    reap: new SupervisorReap(deps),
    deferred,
    calls,
    logs,
    legacy,
  };
}

async function seed(env: ReturnType<typeof setup>, spec: Json) {
  for (const row of spec.rows)
    await env.world.conversations.save({ ...BASE, ...row });
  for (const row of spec.rows) await env.world.agentStore.flush(row.id, 5);
  for (const name of spec.ledgers ?? [])
    writeFileSync(join(env.root, "msgs", name), "{}\n");
}

// Regression: #2460 deletion's lifecycle lease refused the next create.
test("delete then immediate HTTP create waits for the real reap lease", async () => {
  const env = setup({});
  await seed(env, { rows: [{ id: "old" }] });
  const lifecycle = new TreeLifecycle({
    dataDir: env.root,
    muteLockDir: env.deps.paths.muteLockDir,
    logger: env.deps.log,
  });
  env.deps.lifecycle = lifecycle;
  const create = new SupervisorCreate({
    ...env.deps,
    ...env.world,
    lifecycle,
    importFinalized: () => true,
    spawnWorkdir: new SpawnWorkdir(env.root, async () => env.root),
    drafts: {
      claimAttachmentDraft: async () => {},
      transferAttachmentDraft: async () => {},
    },
    agentTemp: {
      ...env.deps.agentTemp,
      ensureAgentTemp: async () => env.root,
      safeRemoveTempKey: async () => true,
    },
    bumpTreeTopology: () => {},
    deliverPlatformNote: (cid, content) => env.deps.deliver(cid, content, {}),
    sleep: async () => {},
  });
  const attempted = Promise.withResolvers<void>();
  const app = await buildConversationsApp(join(env.root, "http"), {
    patch: (deps) => {
      deps.reap.requestReap = env.reap.requestReap.bind(env.reap);
      deps.create.create = (options) => {
        const work = create.create(options);
        attempted.resolve();
        return work;
      };
    },
  });
  const fd = await open(env.root, "r");
  const unlock = await flockExclusive(fd.fd, env.root);
  let reaping: Promise<void> | undefined;
  try {
    const base = `http://127.0.0.1:${app.running.port}/api/conversations`;
    const deleted = await fetch(`${base}/old`, { method: "DELETE" });
    expect(deleted.status).toBe(202);
    reaping = env.reap.applyReaps();
    await until(() => lifecycle.currentHolder()?.site === "supervisor.reap");
    const pending = fetch(base, { method: "POST" });
    await attempted.promise;
    unlock();
    expect((await pending).status).toBe(200);
    await reaping;
    await env.deps.tasks.drain();
    expect(env.world.conversations.load("old")).toBeNull();
    expect(env.logs.map((row) => row[1]).join("\n")).toMatch(
      /event=tree_lifecycle_queued .*holder_site=supervisor.reap .*waited_seconds=\d+\.\d+ waiter_kind=task waiter_site=create/,
    );
  } finally {
    unlock();
    await fd.close();
    await reaping;
    await app.running.close();
  }
});

test("an unexpected failure parks the root once and re-raises", async () => {
  const spec = { rows: GROUP_TREE };
  const env = setup(spec);
  await seed(env, spec);
  env.deps.processes.drainReaps = async () => {
    throw new TypeError("drain broke");
  };
  await expect(env.reap.reap("a", null)).rejects.toThrow("drain broke");
  const row = env.world.conversations.load("a")!;
  expect(row.reap_deferred_reason).toBe("deletion failed (TypeError)");
  expect(env.deferred.snapshot().map(([c, r]) => [c, r.attempts])).toEqual([
    ["a", 1],
  ]);
  env.deps.processes.drainReaps = async () => {
    throw new Error("again");
  };
  await expect(env.reap.reap("a", null)).rejects.toThrow("again");
  expect(env.world.conversations.load("a")!.reap_deferred_reason).toBe(
    "deletion failed (Error)",
  );
});

// Regression: #3165 a failed live archive hid its error code behind stale status.
test("a failed live archive names its error code, then a retry archives and deletes", async () => {
  const stale =
    "Deletion requested; the backend is removing this agent. | Reap deferred (live-archive failed); uncommitted turn dropped.";
  const rows = [
    { id: "solo", parent: "boss", status: "interrupted", status_reason: stale },
    { id: "boss" },
  ];
  const env = setup({ rows });
  await seed(env, { rows, ledgers: ["solo.jsonl"] });
  const history = join(env.root, "history");
  writeFileSync(history, "");
  env.deps.archiveLiveRecord = (cid, conv, paths, date, key) =>
    archiveLiveRecord(cid, conv, paths, date, key, {
      historyDir: history,
      trashDir: join(env.root, "trash"),
    });
  await expect(env.reap.reap("solo", null)).rejects.toThrow(
    "live-archive failed: ENOTDIR",
  );
  expect(env.world.conversations.load("solo")!.status_reason).toBe(
    "Deletion requested; the backend is removing this agent. | Reap deferred (live-archive failed: ENOTDIR); uncommitted turn dropped.",
  );
  expect(env.logs.map((row) => row[1]).join("\n")).toMatch(
    /event=live_archive_failed .*error_code=ENOTDIR/,
  );
  rmSync(history);
  expect(await env.reap.reap("solo", null)).toEqual(["solo"]);
  expect(env.world.conversations.load("solo")).toBeNull();
  const [partition] = await readdir(history);
  const [archived] = await readdir(join(history, partition!));
  expect(
    await readdir(join(history, partition!, archived!, "messages")),
  ).toEqual(["solo.jsonl"]);
});

// Regression: #4103 A retry of the parent retried its damaged child and discarded the child's files.
test("a damaged child keeps its files while a transient parent deletion retries", async () => {
  const parks: string[] = [];
  const world = await switchoverWorld({
    write: (record) => {
      if (record.message.includes("event=agent_reap_deferred"))
        parks.push(record.conversation_id);
    },
  });
  const { conversations, agentTemp, durable, deferredReaps, reap, seed } =
    world.instance;
  try {
    await conversations.save({ id: "parent", backend: "durable" });
    await conversations.save({
      id: "child",
      backend: "durable",
      parent: "parent",
    });
    const scratch = await agentTemp.ensureAgentTemp(world.load("child")!);
    await reap.checkConversationCropOwner("child");
    const broken = durable.storagePath("child");
    mkdirSync(dirname(broken), { recursive: true });
    writeFileSync(broken, "not a database");
    const blocked = durable.storagePath("parent");
    mkdirSync(blocked, { recursive: true });
    await reap.requestReap("parent");
    await reap.requestReap("child");
    await reap.applyReaps();
    expect(world.load("child")?.reap_deferred_reason).toContain(
      "damaged conversation database",
    );
    expect(parks).toEqual(["child", "parent"]);
    expect(deferredReaps.snapshot()).toMatchObject([
      ["parent", { attempts: 1 }],
    ]);
    rmdirSync(blocked);
    rmSync(broken);
    await until(
      () =>
        Number(deferredReaps.schedule.record("parent")?.next_due) <=
        Date.now() / 1000,
    );
    await reap.applyReaps();
    expect(world.load("parent")).toBeNull();
    expect(
      world.instance.treeView.serve().find((row) => row.id === "child"),
    ).toMatchObject({
      reap_deferred: true,
      status_reason: expect.stringContaining("damaged conversation database"),
    });
    expect(world.instance.nodes.ownerAdmits("child")).toBe(false);
    await expect(reap.checkConversationCropOwner("child")).rejects.toThrow(
      "attachment owner not found",
    );
    expect(existsSync(scratch)).toBe(true);
    await seed.seedDeferredReapRequests();
    await reap.applyReaps();
    expect(world.load("child")).toBeNull();
    expect(existsSync(scratch)).toBe(false);
  } finally {
    await world.close();
  }
});

// Regression: #4103 A paused parent left a retired child in the tree until another retry.
test("a damaged root detaches its retired child before pausing", async () => {
  const world = await switchoverWorld();
  const {
    conversations,
    agentTemp,
    durable,
    deferredReaps,
    nodes,
    reap,
    treeView,
  } = world.instance;
  try {
    await conversations.save({ id: "parent", backend: "durable" });
    await conversations.save({
      id: "child",
      backend: "durable",
      parent: "parent",
    });
    const scratch = await agentTemp.ensureAgentTemp(world.load("child")!);
    await reap.checkConversationCropOwner("child");
    const broken = durable.storagePath("parent");
    mkdirSync(dirname(broken), { recursive: true });
    writeFileSync(broken, "not a database");
    await reap.requestReap("parent");
    await reap.applyReaps();
    expect(treeView.serve().map((row) => row.id)).toEqual(["parent"]);
    expect(world.load("child")).toBeNull();
    expect(nodes.existing("child")).toBeNull();
    expect(existsSync(scratch)).toBe(false);
    expect(deferredReaps.snapshot()).toEqual([]);
    expect(nodes.ownerAdmits("parent")).toBe(false);
  } finally {
    await world.close();
  }
});

test("a failed taken-over deletion notice is logged, the intent dropped", async () => {
  const rows = [
    { id: "held", parent: "boss", taken_over: true },
    { id: "boss" },
  ];
  const env = setup({ rows });
  await seed(env, { rows });
  env.deps.deliver = async () => {
    throw new Error("down");
  };
  env.deferred.queueDeferredReap("held", { requestedBy: "boss" });
  await env.reap.applyReaps();
  expect(env.deferred.snapshot()).toEqual([]);
  expect(
    env.logs.some((l) => l[1].includes("taken_over_reap_notice_failed")),
  ).toBe(true);
});

// Regression: #4201 a deletion report reopened child locks and unlinked them during revive
test("member lock files are unlinked after retire", async () => {
  const locks: string[] = [];
  const notices: string[][] = [];
  const world = await switchoverWorld({
    write(record) {
      if (record.message.includes("event=durable_send_admitted"))
        notices.push(locks.filter((file) => existsSync(file)));
    },
  });
  const { conversations, config, reap } = world.instance;
  try {
    await conversations.save({ id: "boss", backend: "durable" });
    for (const id of ["solo", "quiet"]) {
      await conversations.save({
        id,
        parent: "boss",
        backend: "durable",
        muted: id === "quiet",
      });
      for (const dir of [
        config.paths.MUTE_LOCK_DIR,
        config.paths.TITLE_LOCK_DIR,
      ]) {
        const path = join(dir, id + ".lock");
        mkdirSync(dir, { recursive: true });
        writeFileSync(path, "");
        locks.push(path);
      }
      expect(await reap.reap(id)).toEqual([id]);
      expect(world.instance.nodes.existing(id)).toBeNull();
      expect(locks.filter((file) => existsSync(file))).toEqual([]);
      expect(
        existsSync(join(conversations.agentStore.baseDir, id + ".sqlite")),
      ).toBe(false);
      expect(notices).toEqual([[]]);
    }
  } finally {
    await world.close();
  }
});

const PY = process.execPath;
const strays: number[] = [];
afterAll(() => {
  for (const pgid of strays)
    try {
      process.kill(-pgid, "SIGKILL");
    } catch {}
});

async function groupMembers(pgid: number): Promise<number[]> {
  const found: number[] = [];
  for (const name of await readdir("/proc")) {
    if (!/^\d+$/u.test(name)) continue;
    try {
      const raw = await readFile(`/proc/${name}/stat`, "utf8");
      const fields = raw
        .slice(raw.lastIndexOf(")") + 1)
        .trim()
        .split(/\s+/u);
      if (Number(fields[2]) === pgid) found.push(Number(name));
    } catch {}
  }
  return found;
}

function killProbe(pgid: number): string {
  try {
    process.kill(-pgid, 0);
    return "alive";
  } catch (error) {
    return String((error as { code?: string }).code);
  }
}

async function expectGroupGone(pgid: number): Promise<void> {
  let members = await groupMembers(pgid);
  for (let i = 0; i < 40 && members.length; i++) {
    await Bun.sleep(25);
    members = await groupMembers(pgid);
  }
  expect({ pgid, members }).toEqual({ pgid, members: [] });
  expect(killProbe(pgid)).toBe("ESRCH");
}

async function expectGroupAlive(pgid: number): Promise<void> {
  expect((await groupMembers(pgid)).length).toBeGreaterThan(0);
}

function groupWorld(spec: Json) {
  const state = join(mkdtempSync(join(tmpdir(), "reap-groups-")), "state");
  roots.push(state);
  const life = new ProcessLifecycle({
    registry: new ShellRegistry({
      enabled: true,
      stateDir: state,
      processStartedMs: Date.now(),
    }),
    shellStateDir: state,
    termGraceMs: 200,
    killGraceMs: 500,
    baseEnv: () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin" }),
  });
  const env = setup(spec, { processes: life });
  const spawn = async (cid: string, argv?: string[]) => {
    const [proc] = await life.spawnTracked(
      argv ?? [PY, "-e", "setInterval(() => {}, 1000)"],
      "pi-rpc",
      { cid, spawn: { stdout: "ignore" } },
    );
    strays.push(proc.pid);
    return proc.pid;
  };
  return { ...env, life, spawn };
}

const GROUP_TREE = [
  { id: "a", parent: "boss" },
  { id: "a1", parent: "a" },
  { id: "b", parent: "boss" },
  { id: "b1", parent: "b" },
  { id: "boss" },
];

test("groups: concurrent subtree reaps stop every member group", async () => {
  const spec = { rows: GROUP_TREE };
  const env = groupWorld(spec);
  await seed(env, spec);
  const pgids = await Promise.all(
    ["a", "a1", "b", "b1"].map((c) => env.spawn(c)),
  );
  const [left, right] = await Promise.all([
    env.reap.reap("a", null),
    env.reap.reap("b", null),
  ]);
  expect([left, right]).toEqual([
    ["a", "a1"],
    ["b", "b1"],
  ]);
  for (const pgid of pgids) await expectGroupGone(pgid);
  expect(env.world.conversations.load("boss")).not.toBeNull();
  expect(env.life.rows.size).toBe(0);
});

test("groups: a taken-over descendant refuses an agent reap and keeps its group", async () => {
  const rows = GROUP_TREE.map((r) =>
    r.id === "a1" ? { ...r, taken_over: true } : r,
  );
  const spec = { rows };
  const env = groupWorld(spec);
  await seed(env, spec);
  const pgid = await env.spawn("a1");
  await expect(env.reap.reap("a", "boss")).rejects.toBeInstanceOf(
    TakenOverReapBlocked,
  );
  await expectGroupAlive(pgid);
  expect(env.world.conversations.load("a1")).not.toBeNull();
  expect(await env.reap.reap("a", null)).toEqual(["a", "a1"]);
  await expectGroupGone(pgid);
});

test("groups: late admissions after the fence are refused", async () => {
  const spec = { rows: GROUP_TREE };
  const env = groupWorld(spec);
  await seed(env, spec);
  const pgid = await env.spawn("b1");
  const node = env.world.nodes.node("b1");
  expect(await env.reap.reap("b", null)).toEqual(["b", "b1"]);
  await expectGroupGone(pgid);
  expect(node.tryAdmitFileOp()).toBe(false);
  await expect(
    env.reap.admitConversationUpload("b1", new Uint8Array([1]), "x.txt"),
  ).rejects.toThrow("attachment owner not found");
  expect(env.world.nodes.existing("b1")).toBeNull();
  expect(env.world.conversations.load("b1")).toBeNull();
  expect(existsSync(join(env.world.agentStore.baseDir, "b1.sqlite"))).toBe(
    false,
  );
});

test("groups: a reap cut off mid-way retries from the durable intent", async () => {
  const spec = { rows: GROUP_TREE };
  const env = groupWorld(spec);
  await seed(env, spec);
  const pgid = await env.spawn("a1");
  const controller = new AbortController();
  const drain = env.life.drainReaps.bind(env.life);
  env.life.drainReaps = async () => {
    controller.abort();
    await drain();
  };
  await expect(
    env.reap.reap("a", null, { signal: controller.signal }),
  ).rejects.toBeInstanceOf(Cancelled);
  env.life.drainReaps = drain;
  await expectGroupAlive(pgid);
  const flagged = ["a", "a1"].filter(
    (c) =>
      env.world.conversations.load(c, { withPending: false })?.reap_deferred,
  );
  expect(flagged).toEqual(["a", "a1"]);
  env.deferred.queueDeferredReap("a", { attempt: 0 });
  await env.reap.applyReaps();
  await expectGroupGone(pgid);
  expect(env.world.conversations.load("a")).toBeNull();
  expect(env.world.conversations.load("a1")).toBeNull();
  expect(env.deferred.snapshot()).toEqual([]);
});

// Regression: #3102 Pinned database retirement must not block the main thread.
test("a replied agent retires its database off-thread without copying it", async () => {
  const root = mkdtempSync(join(tmpdir(), "reap-store-trace-"));
  roots.push(root);
  const child = Bun.spawn(
    [
      process.execPath,
      "--preload",
      join(import.meta.dir, "../dev/blocking_trace_preload.ts"),
      join(import.meta.dir, "fixtures/agent-store-retirement-trace.ts"),
    ],
    {
      env: { ...process.env, RECURSE_BLOCKING_TRACE: join(root, "trace.json") },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [output, error, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  expect({ code, error }).toEqual({ code: 0, error: "" });
  const result = JSON.parse(output);
  expect(result.answered).toBe(true);
  expect(result.requests).toBeGreaterThan(0);
  expect(result.moved).toBe(true);
  expect(result.absent).toBe(true);
  expect(result.blocking).toEqual([]);
  expect(result.retirementBlocking).toEqual([]);
}, 30_000);
