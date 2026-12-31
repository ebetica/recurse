import type { ViewPage, ViewRow } from "../../src/shared/conversation_view";
import { afterAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxThinking,
  fauxToolCall,
  type MutableModels,
} from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import {
  AgentDoc,
  Harness,
  InboxDoc,
  LiveDoc,
} from "@earendil-works/pi-durable";
import {
  DurableHost,
  type DurableHostDeps,
} from "../../src/agents/durable/host";
import { DurableViews } from "../../src/agents/durable/durable_rows.ts";
import { ReportDoc } from "../../src/agents/durable/report.ts";
import { deliverStop, withDurableStop } from "../../src/web/tree.ts";
import { HttpError } from "../../src/web/router/index.ts";
import {
  INFO,
  RuntimeLogger,
  WARNING,
} from "../../src/observability/runtime_logging.ts";
import {
  fauxHost,
  groupAlive,
  held,
  idle,
  processAlive,
  rows,
  testDeps,
  until,
} from "./fixtures/durable_host/host.ts";

const root = mkdtempSync(join(tmpdir(), "durable-host-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

type Rec = Record<string, unknown>;

function hostFor(
  records: Record<string, Rec>,
  models: MutableModels,
  {
    model,
    dataDir = mkdtempSync(join(root, "data-")),
    ...options
  }: Partial<DurableHostDeps> & { model?: string } = {},
): DurableHost {
  return new DurableHost({
    ...testDeps(
      dataDir,
      (cid) => records[cid] ?? null,
      () => Object.keys(records),
      model,
    ),
    ...options,
    models,
  });
}

function fauxModels() {
  const faux = fauxProvider({ tokensPerSecond: 20_000 });
  const models = createModels();
  models.setProvider(faux.provider);
  return { faux, models };
}

function stopDeps(host: DurableHost, records: Record<string, Rec>) {
  const piPath = () => {
    throw new Error("a Durable stop reached the Pi path");
  };
  return withDurableStop(
    {
      loadConversation: (cid) => records[cid] ?? null,
      activeRunId: () => null,
      liveStatus: piPath,
      requestStopProcesses: piPath,
      requestStop: piPath,
      tokenHex: () => "0".repeat(32),
      nowSeconds: () => 1,
      log: new RuntimeLogger("test", { write: () => undefined } as never, 10),
    },
    {
      owns: (cid) => host.owns(records[cid]),
      stopStatus: (cid) => host.stopStatus(cid),
      stop: (cid, run) => host.stop(cid, run),
      stopProcesses: (cid) => host.stopProcesses(cid, { idleOnly: true }),
    },
  );
}

async function shellGroup(host: DurableHost, cid: string): Promise<number> {
  const { harness } = await host.open(cid);
  let pgid: number | undefined;
  await until(async () => {
    const task = (await harness.inspect(context)).tasks.find(
      ({ record }) => record.kind === "recurse.shell",
    );
    pgid = (task?.record.input as { pgid?: number } | undefined)?.pgid;
    return pgid !== undefined;
  });
  return pgid!;
}

const startShell = () =>
  fauxAssistantMessage(
    fauxToolCall("bash", { command: "sleep 60", background: true }),
    { stopReason: "toolUse" },
  );

const record = (cid: string, workdir: string): Rec => ({
  id: cid,
  backend: "durable",
  workdir,
});

describe("DurableHost", () => {
  // Feature: #2538 view eviction is shared across conversations.
  test.each([1, 2])("cached views share budget %i", async (maxViews) => {
    const { faux, models } = fauxModels();
    faux.setResponses([fauxAssistantMessage("kept")]);
    const records: Record<string, Rec> = { c0: record("c0", root) };
    const host = hostFor(records, models);
    (host as unknown as { views: DurableViews }).views = new DurableViews({
      maxViews,
      idleTtl: 600,
    });
    try {
      await host.send("c0", "original", "r0");
      await until(async () => {
        const page = await host.view("c0");
        return (
          page.turn_status === "idle" &&
          page.blocks.some(
            (block) => block.role === "assistant" && block.text === "kept",
          )
        );
      });
      const first = await host.view("c0", { limit: 1 });
      expect(first.blocks.length).toBe(1);
      expect((await host.view("c0", { limit: 1 })).instance_id).toBe(
        first.instance_id,
      );
      let newest!: ViewPage;
      for (let i = 1; i <= maxViews; i++) {
        const cid = `c${i}`;
        records[cid] = record(cid, root);
        newest = await host.view(cid);
      }
      expect((await host.view(`c${maxViews}`)).instance_id).toBe(
        newest.instance_id,
      );
      const revisited = await host.view("c0", { limit: 1 });
      expect(revisited.instance_id).not.toBe(first.instance_id);
      expect(revisited.session).toBe(first.session!);
      expect(revisited.blocks).toEqual(first.blocks);
    } finally {
      await host.close();
    }
  });

  // Feature: #2308 live tool age must survive cached view reads.
  test("cached views refresh a running tool's persisted execution age", async () => {
    const { faux, models } = fauxModels();
    faux.setResponses([
      fauxAssistantMessage(
        fauxToolCall("bash", { command: "printf 'ready\\n'; sleep 60" }),
        {
          stopReason: "toolUse",
        },
      ),
      fauxAssistantMessage("finished"),
    ]);
    const host = hostFor({ c1: record("c1", root) }, models);
    try {
      await host.send("c1", "Run the command", "r1");
      let first: Partial<ViewRow> = {};
      let initial!: ViewPage;
      await until(async () => {
        initial = await host.view("c1");
        first = initial.blocks.find((block) => block.running) ?? {};
        return first.running === true && String(first.result).includes("ready");
      });
      const { harness, conversation } = await host.open("c1");
      const live = await harness.snapshot(LiveDoc, conversation.id, context);
      const slot = live!.tools!.find((slot) => slot.status === "running")!;
      const task = await harness.getTask(slot.taskId!, context);
      expect(first.tool_started_at_ms).toBe(task!.startedAt!);
      expect(typeof first.tool_started_at_ms).toBe("number");
      expect(typeof first.tool_elapsed_ms).toBe("number");
      const report = await harness.snapshot(
        ReportDoc,
        conversation.id,
        context,
      );
      expect(first.artifact_id).toBe(
        `d-${report!.generation}-${String(task!.id)}`,
      );
      let later!: ViewRow;
      let page!: ViewPage;
      await until(async () => {
        page = await host.view("c1");
        later = page.blocks.find((block) => block.id === first.id)!;
        return Number(later.tool_elapsed_ms) > Number(first.tool_elapsed_ms);
      });
      expect(page.revision).toBe(initial.revision);
      expect(later.tool_started_at_ms).toBe(task!.startedAt!);
      expect(later.artifact_id).toBe(first.artifact_id!);
      expect(
        Number(later.tool_started_at_ms) + Number(later.tool_elapsed_ms),
      ).toBeLessThanOrEqual(Date.now());
      await host.stop("c1");
      await until(async () => (await host.view("c1")).turn_status === "idle");
      const settled = (await host.view("c1")).blocks.find(
        (block) => block.id === first.id,
      )!;
      expect(settled.tool_started_at_ms).toBeUndefined();
      expect(settled.tool_elapsed_ms).toBeUndefined();
    } finally {
      await host.close();
    }
  });

  // Regression: #3013 live view subscribers must see deferred progress before it is stored.
  test("view subscribers see streamed answers before their progress is persisted", async () => {
    const faux = fauxProvider({ tokensPerSecond: 100 });
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses([fauxAssistantMessage("streamed answer ".repeat(1000))]);
    const host = hostFor({ c1: record("c1", root) }, models);
    const { harness } = await host.open("c1");
    let persisted = false;
    const commits = harness.observeCommits({
      end: () => {},
      advance: ({ changes }) => {
        for (const change of changes)
          if (
            change.type === "document" &&
            change.kind === "change" &&
            change.record.kind === LiveDoc.definition.kind &&
            JSON.stringify(change.value.generation ?? null).includes("streamed")
          )
            persisted = true;
      },
    });
    let progress: ViewPage | undefined;
    const unsubscribe = host.subscribeView("c1", () => {
      void host.view("c1").then((page) => {
        if (
          !persisted &&
          page.blocks.some(
            (row) =>
              row.role === "assistant" && String(row.text).includes("streamed"),
          )
        )
          progress = page;
      });
    });
    try {
      await host.send("c1", "Stream an answer", "stream");
      await until(() => progress !== undefined);
      expect(progress!.turn_status).not.toBe("idle");
      expect(persisted).toBe(false);
    } finally {
      unsubscribe();
      commits.detach();
      await host.close();
    }
  });

  // Regression: #2410 unavailable selections name the model and how to repair it.
  test("an unknown model fails the conversation with a clear error", async () => {
    const { models } = fauxModels();
    const host = hostFor({ c1: record("c1", root) }, models, {
      model: "meta/muse-spark-1.3-contributor",
    });
    try {
      await expect(host.send("c1", "hi", "r1")).rejects.toThrow(
        "Model meta/muse-spark-1.3-contributor is unavailable. Pick an effort level again in the model picker. If needed, update the ladder in Settings first.",
      );
    } finally {
      await host.close();
    }
    const { faux, models: known } = fauxModels();
    const answer = held(fauxAssistantMessage("stopped"));
    faux.setResponses([answer.step]);
    let selection = "faux/faux-1";
    const queued = hostFor({ c1: record("c1", root) }, known, {
      settings: () => [selection, "off"],
    });
    const activity = join(queued.storagePath("c1"), "..", "activity");
    try {
      await queued.send("c1", "hi", "r1");
      await answer.started;
      await queued.send("c1", "waits for a model", "r2");
      await until(() => existsSync(activity));
      selection = "missing/model";
      await queued.stop("c1");
      await until(() => queued.metadata("c1").pending[0]?.error !== undefined);
    } finally {
      await queued.close();
    }
    expect(existsSync(activity)).toBe(false);
  });

  // Regression: #2626 slow opens include environment and storage detail fields.
  test.each([false, true])("open phase fields by speed", async (slow) => {
    let clock = 0;
    const { models } = fauxModels();
    const logged: unknown[][] = [];
    const host = hostFor({ c1: record("c1", root) }, models, {
      openClock: () => (slow ? (clock += 1000) : clock),
      log: (...entry) => logged.push(entry),
    });
    try {
      await host.open("c1");
    } finally {
      await host.close();
    }
    const opens = logged.filter(([event]) => event === "durable_open");
    const [[, fields, level]] = opens as [string, Rec, number][];
    const phases =
      "runtime env search safety storage harness root_conversation root_snapshot root_mcp root_import root_report root track recover resume";
    const names = phases.split(" ").map((name) => `${name}_ms`);
    const details = slow
      ? [
          "env_settings_ms",
          "env_clear_ms",
          "env_dir_ms",
          "env_files_ms",
          "storage_migration_ms",
          "storage_metadata_ms",
          "storage_queue_ms",
          "storage_dispatch_ms",
          "storage_execution_ms",
          "storage_reply_ms",
          "storage_db_bytes",
          "storage_wal_bytes",
          "storage_stat_ms",
          "storage_native_ms",
          "storage_pragmas_ms",
          "storage_journal_mode_ms",
        ]
      : [];
    expect(opens).toHaveLength(1);
    expect(Object.keys(fields)).toEqual([
      "cid",
      ...names,
      "focus_wait_ms",
      ...details,
      "total_ms",
    ]);
    expect(fields.cid).toBe("c1");
    for (const name of [...names, "focus_wait_ms", ...details, "total_ms"]) {
      expect(Number.isFinite(fields[name])).toBe(true);
      expect(fields[name]).toBeGreaterThanOrEqual(0);
    }
    expect(level).toBe(slow ? WARNING : INFO);
  });

  test("a repeated request id is admitted once", async () => {
    const { faux, models } = fauxModels();
    faux.setResponses([
      fauxAssistantMessage("one"),
      fauxAssistantMessage("two"),
    ]);
    const host = hostFor({ c1: record("c1", root) }, models);
    try {
      await host.send("c1", "hello", "op:operator::k1");
      await host.send("c1", "hello", "op:operator::k1");
      await until(
        async () =>
          (await host.view("c1", { limit: 50 })).turn_status === "idle",
      );
      expect(await rows(host, "c1")).toEqual([
        ["user", "hello"],
        ["assistant", "one"],
      ]);
      expect(faux.state.callCount).toBe(1);
    } finally {
      await host.close();
    }
  });

  test("a stop naming a stale run is refused with 409 and leaves the live run going", async () => {
    const { faux, models } = fauxModels();
    const { step, release } = held(fauxAssistantMessage("late"));
    faux.setResponses([step]);
    const records = { c1: record("c1", root) };
    const host = hostFor(records, models);
    const deps = stopDeps(host, records);
    try {
      await host.send("c1", "first", "r1");
      await until(async () => host.runningCount() === 1);
      const run = host.liveStatus("c1")[1]!;
      const stale = await deliverStop(deps, "c1", { run_id: "stale-run" }).then(
        () => 200,
        (error: HttpError) => error.status,
      );
      expect(stale).toBe(409);
      expect(host.liveStatus("c1")).toEqual(["running", run]);
      const unscoped = await deliverStop(deps, "c1", {}).then(
        () => 200,
        (error: HttpError) => error.status,
      );
      expect(unscoped).toBe(422);
      const exact = await deliverStop(deps, "c1", { run_id: run });
      expect(exact.status).toBe(200);
      await until(async () => host.runningCount() === 0);
    } finally {
      release();
      await host.close();
    }
  });

  // Regression: #4092 A stale idle Stop cancelled a new turn's foreground codemode script.
  test("idle Stop refuses a turn started before the process snapshot", async () => {
    const { host, records, faux, work } = fauxHost(
      mkdtempSync(join(root, "race-")),
    );
    const deps = stopDeps(host, records);
    const command =
      "touch started; while ! test -e release; do sleep 0.1; done; touch survived";
    faux.setResponses([
      fauxAssistantMessage(
        fauxToolCall("codemode", {
          code: `return await tools.bash({command:${JSON.stringify(command)}})`,
        }),
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("finished"),
    ]);
    const request = deps.requestStopProcesses;
    deps.requestStopProcesses = async (...args) => {
      await host.send("c1", "start", "r1");
      await until(() => existsSync(join(work, "started")));
      return request(...args);
    };
    try {
      const status = await deliverStop(deps, "c1", {}).then(
        (response) => response.status,
        (error: HttpError) => error.status,
      );
      writeFileSync(join(work, "release"), "");
      await until(idle(host));
      expect(existsSync(join(work, "survived"))).toBe(true);
      expect(status).toBe(422);
    } finally {
      await host.close();
    }
  });

  // Feature: #2538 retirement hides the run before the Harness closes.
  test("retire stops the run, closes the Harness, retires its storage, and refuses sends", async () => {
    const { faux, models } = fauxModels();
    const { step, release } = held(fauxAssistantMessage("late"));
    faux.setResponses([step]);
    const records: Record<string, Rec> = { c1: record("c1", root) };
    const host = hostFor(records, models);
    const storage = join(host.storagePath("c1"), "..", "..");
    try {
      await host.send("c1", "first", "r1");
      await until(async () => host.runningCount() === 1);
      const { harness } = await host.open("c1");
      records.c1!.reap_deferred = true;
      expect(host.liveStatus("c1")).toEqual([null, null]);
      expect(host.metadata("c1")).toMatchObject({
        status: "idle",
        active_run: null,
      });
      expect(host.runningCount()).toBe(0);
      expect(host.runningConversations()).toEqual([]);
      expect(await host.send("c1", "after the stamp", "r2")).toBeNull();
      expect(await host.retire("c1", 5000)).toBe(true);
      expect(host.runningCount()).toBe(0);
      await expect(harness.inspect(context)).rejects.toThrow();
      expect(existsSync(storage)).toBe(false);
      expect(readdirSync(join(storage, "..", "..", "trash")).length).toBe(1);
      await expect(host.open("c1")).rejects.toThrow("being deleted");
      delete records.c1;
      expect(await host.send("c1", "after deletion", "r3")).toBeNull();
    } finally {
      release();
      await host.close();
    }
  });

  // Feature: #2538 retirement discards row state after failed closes.
  test("retire keeps the storage until the Harness closes, even when the abort fails", async () => {
    const { faux, models } = fauxModels();
    let restoreClose: (() => void) | undefined;
    const { step, release } = held(fauxAssistantMessage("late"));
    faux.setResponses([step]);
    const records: Record<string, Rec> = { c1: record("c1", root) };
    const host = hostFor(records, models);
    const storage = join(host.storagePath("c1"), "..", "..");
    try {
      await host.send("c1", "first", "r1");
      await until(async () => host.runningCount() === 1);
      const { harness } = await host.open("c1");
      records.c1!.reap_deferred = true;
      const close = harness.close.bind(harness);
      restoreClose = () => {
        harness.close = close;
      };
      harness.abortTask = async () => {
        throw new Error("abort failed");
      };
      harness.close = async () => {
        throw new Error("close failed");
      };
      expect(await host.retire("c1", 5000)).toBe(false);
      expect(existsSync(storage)).toBe(true);
      expect(
        (host as unknown as { liveRows: Map<string, unknown> }).liveRows.size,
      ).toBe(0);
      harness.close = async (ctx) => {
        await close(ctx);
        throw new Error("failed after sealing");
      };
      expect(await host.retire("c1", 5000)).toBe(false);
      harness.close = close;
      expect(await host.retire("c1", 5000)).toBe(true);
      await expect(harness.inspect(context)).rejects.toThrow();
      expect(existsSync(storage)).toBe(false);
    } finally {
      restoreClose?.();
      release();
      await host.close();
    }
  });

  test("the view shows user, assistant, and tool rows", async () => {
    const work = mkdtempSync(join(root, "work-"));
    writeFileSync(join(work, "note.txt"), "durable note\n");
    const { faux, models } = fauxModels();
    faux.setResponses([
      fauxAssistantMessage(
        [
          fauxText("Reading."),
          fauxToolCall("read", { path: "note.txt" }, { id: "t1" }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("It says durable note."),
    ]);
    const host = hostFor({ c1: record("c1", work) }, models);
    try {
      await host.send("c1", "read note.txt", "r1");
      await until(async () => {
        const view = await host.view("c1", { limit: 50 });
        return view.turn_status === "idle" && view.blocks.length === 4;
      });
      const view = await rows(host, "c1");
      expect(view.slice(0, 2)).toEqual([
        ["user", "read note.txt"],
        ["assistant", "Reading."],
      ]);
      expect(view[2]![0]).toBe("tool");
      expect(String(view[2]![1])).toContain("durable note");
      expect(view[3]).toEqual(["assistant", "It says durable note."]);
    } finally {
      await host.close();
    }
  });

  test("status, queued input, thinking text, and the compaction summary", async () => {
    const { faux, models } = fauxModels();
    const { step, release } = held(
      fauxAssistantMessage([
        fauxThinking("**Plan** check the queue"),
        fauxText("first answer"),
      ]),
    );
    faux.setResponses([
      step,
      fauxAssistantMessage("second answer"),
      fauxAssistantMessage("summary of the work"),
    ]);
    const host = hostFor({ c1: record("c1", root) }, models);
    try {
      await host.send("c1", "first", "op:operator::k1");
      await until(async () => host.runningCount() === 1);
      const second = `second ${"x".repeat(100_000)}`;
      await host.send("c1", second, "op:operator::k2");
      await until(async () => host.metadata("c1").pending.length === 1);
      expect(host.metadata("c1")).toMatchObject({
        status: "running",
        pending: [{ id: "op:operator::k2", role: "user", content: second }],
      });
      release();
      await until(async () => host.metadata("c1").status === "idle");
      expect(host.metadata("c1")).toMatchObject({
        active_run: null,
        pending: [],
      });
      const blocks = (await host.view("c1")).blocks;
      const reply = blocks.find((b) => b.text === "first answer")!;
      expect(reply.thinking_title).toBe("Plan");
      expect(await host.thinking("c1", reply.offset as number)).toEqual({
        text: "**Plan** check the queue",
        live: false,
      });
      const { harness, conversation } = await host.open("c1");
      await harness.waitForTask(
        await conversation.compact(undefined, context),
        context,
      );
      const marker = (await host.view("c1")).blocks.find(
        (b) => b.role === "compaction",
      )!;
      expect(String(marker.text)).toContain("summary of the work");
    } finally {
      await host.close();
    }
  });

  // Regression: #2519 Stop must see idle even while the run tracker is held. (also Feature #2538 row status agrees with /view despite held tracking.)
  test("stop processes stops a background shell's process group", async () => {
    const { faux, models } = fauxModels();
    faux.setResponses([startShell(), fauxAssistantMessage("started")]);
    const records = { c1: record("c1", root) };
    const host = hostFor(records, models);
    const { harness } = await host.open("c1");
    const snapshot = harness.snapshot.bind(harness);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let trackerHeld = false;
    harness.snapshot = new Proxy(snapshot, {
      async apply(target, thisArg, args) {
        const result = await Reflect.apply(target, thisArg, args);
        if (
          !trackerHeld &&
          args[0] === InboxDoc &&
          host.liveStatus("c1")[0] === "running"
        ) {
          trackerHeld = true;
          await held;
        }
        return result;
      },
    });
    try {
      await host.send("c1", "start a shell", "r1");
      const pgid = await shellGroup(host, "c1");
      await until(
        async () =>
          (await host.view("c1", { limit: 50 })).turn_status === "idle",
      );
      expect(trackerHeld).toBe(true);
      expect(host.liveStatus("c1")).toEqual([null, null]);
      expect(host.metadata("c1")).toMatchObject({
        status: "idle",
        active_run: null,
      });
      expect(host.runningCount()).toBe(0);
      expect(host.runningConversations()).toEqual([]);
      expect(groupAlive(pgid)).toBe(true);
      expect(host.shells("c1").items.map((i) => [i.command, i.mode])).toEqual([
        ["sleep 60", "background"],
      ]);
      const response = await deliverStop(stopDeps(host, records), "c1", {});
      expect(((await response.json()) as Rec).status).toBe("stopped_processes");
      await until(async () => !groupAlive(pgid));
      await until(async () => host.shells("c1").active_count === 0);
    } finally {
      release();
      harness.snapshot = snapshot;
      await host.close();
    }
  });

  // Regression: #2799 idle Harnesses release SQLite descriptors and reopen without losing replies or live shells.
  test("idle Harnesses close, reopen on send, and retain live shells", async () => {
    const { faux, models } = fauxModels();
    const dataDir = mkdtempSync(join(root, "idle-"));
    const records = { c1: record("c1", root), c2: record("c2", root) };
    const host = hostFor(records, models, { dataDir, harnessIdleMs: 100 });
    const descriptors = () =>
      readdirSync("/proc/self/fd")
        .flatMap((fd) => {
          try {
            return [readlinkSync(`/proc/self/fd/${fd}`)];
          } catch {
            return [];
          }
        })
        .filter((path) =>
          path.startsWith(
            join(dataDir, "conversations", "c1", "durable", "session.sqlite"),
          ),
        );
    try {
      faux.setResponses([fauxAssistantMessage("first reply")]);
      await host.send("c1", "first", "r1");
      await until(idle(host));
      const first = await host.open("c1");
      expect(descriptors().length).toBe(2);
      const inspecting = Promise.withResolvers<void>();
      const expire = Promise.withResolvers<void>();
      const viewing = Promise.withResolvers<void>();
      const read = Promise.withResolvers<void>();
      const inspect = first.harness.inspect.bind(first.harness);
      const snapshot = first.harness.snapshot.bind(first.harness);
      first.harness.inspect = async (ctx) => {
        const result = await inspect(ctx);
        inspecting.resolve();
        await expire.promise;
        return result;
      };
      first.harness.snapshot = new Proxy(snapshot, {
        async apply(target, thisArg, args) {
          if (args[0] === ReportDoc) {
            viewing.resolve();
            await read.promise;
          }
          return Reflect.apply(target, thisArg, args);
        },
      });
      try {
        await inspecting.promise;
        const page = host.view("c1").then(
          (value) => value,
          (error) => error,
        );
        await viewing.promise;
        expire.resolve();
        await host.serial("c1", async () => {});
        expect(host.hasSession("c1")).toBe(true);
        read.resolve();
        expect(JSON.stringify(await page)).toContain("first reply");
      } finally {
        expire.resolve();
        read.resolve();
        first.harness.inspect = inspect;
        first.harness.snapshot = snapshot;
      }
      await first.harness.closed;
      await until(() => descriptors().length === 0);
      const failing = await host.open("c1");
      const close = failing.harness.close.bind(failing.harness);
      let attempted!: () => void;
      const failure = new Promise<void>((resolve) => (attempted = resolve));
      failing.harness.close = async () => {
        attempted();
        throw new Error("injected close failure");
      };
      await failure;
      failing.harness.close = close;
      faux.setResponses([fauxAssistantMessage("retry reply")]);
      await host.send("c1", "retry after failed close", "retry-close");
      await failing.harness.closed;
      await until(idle(host));
      expect(await rows(host, "c1")).toContainEqual([
        "assistant",
        "retry reply",
      ]);
      const retried = await host.open("c1");
      expect(retried.harness).not.toBe(failing.harness);
      await retried.harness.closed;
      await until(() => descriptors().length === 0);
      faux.setResponses([startShell(), fauxAssistantMessage("shell reply")]);
      await host.send("c1", "start shell", "r2");
      const pgid = await shellGroup(host, "c1");
      await until(idle(host));
      const reopened = await host.open("c1");
      expect(reopened.harness).not.toBe(first.harness);
      expect(await rows(host, "c1")).toContainEqual([
        "assistant",
        "first reply",
      ]);
      expect(await rows(host, "c1")).toContainEqual([
        "assistant",
        "shell reply",
      ]);
      const other = await host.open("c2");
      await other.harness.closed;
      expect((await host.open("c1")).harness).toBe(reopened.harness);
      expect(groupAlive(pgid)).toBe(true);
      expect(descriptors().length).toBe(2);
      await host.stopProcesses("c1");
      await reopened.harness.closed;
      await until(() => descriptors().length === 0);
      expect(groupAlive(pgid)).toBe(false);
      faux.setResponses([fauxAssistantMessage("last reply")]);
      await host.send("c1", "last", "r3");
      await until(idle(host));
      expect(await rows(host, "c1")).toContainEqual([
        "assistant",
        "last reply",
      ]);
      const expiring = await host.open("c1");
      const fork = expiring.conversation.fork.bind(expiring.conversation);
      const closing = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const captures = expiring.captures.close.bind(expiring.captures);
      expiring.captures.close = async () => {
        closing.resolve();
        await resume.promise;
        return captures();
      };
      expiring.conversation.fork = async (...args) => {
        await closing.promise;
        return fork(...args);
      };
      Object.assign(records, {
        side: { ...record("side", root), side_of: "c1" },
      });
      try {
        const failure = await host.open("side").then(() => "", String);
        expect(failure).toContain("main conversation closed");
      } finally {
        resume.resolve();
      }
      await expiring.harness.closed;
      const beforeClear = await host.open("c1");
      expect((await host.open("side")).harness).toBe(beforeClear.harness);
      expect(await host.retire("side")).toBe(true);
      await host.clear("c1");
      await until(
        async () => (await host.open("c1")).harness !== beforeClear.harness,
      );
      const cleared = await host.open("c1");
      await cleared.harness.closed;
      await until(() => descriptors().length === 0);
    } finally {
      await host.close();
    }
  });

  // Regression: #4626 A failed open lost the Harness when cleanup also failed.
  test("an unfinished open closes before another Harness starts", async () => {
    const { host, faux, records, work } = fauxHost(
      mkdtempSync(join(root, "partial-")),
    );
    const { runtime } = await import("../../src/agents/durable/host/load");
    const worker = host.sqlite(await runtime());
    const database = worker.openDatabase.bind(worker);
    const stores = [host.storagePath("c1"), host.storagePath("c2")];
    const failures: string[] = [];
    worker.openDatabase = async (...args) => {
      const db = await database(...args);
      const [path, , , readOnly] = args;
      if (readOnly || !stores.includes(path)) return db;
      const close = db.close.bind(db);
      db.close = async () => {
        await close();
        if (broken) {
          failures.push(path);
          throw new Error("storage close failed");
        }
      };
      return db;
    };
    const open = Harness.open;
    let opens = 0;
    let first: Harness | undefined;
    let broken = false;
    let release = false;
    Harness.open = async (...args) => {
      opens++;
      if (broken)
        args[0].scanTasks = async () => {
          throw new Error("tasks unavailable");
        };
      const harness = await open.apply(Harness, args);
      if (opens === 1) {
        first = harness;
        const close = harness.close.bind(harness);
        harness.root = async () => {
          throw new Error("root unavailable");
        };
        harness.close = async (ctx) => {
          if (!release) throw new Error("cleanup unavailable");
          return close(ctx);
        };
      }
      return harness;
    };
    try {
      await expect(host.open("c1")).rejects.toThrow("root unavailable");
      await expect(host.open("c1")).rejects.toThrow("cleanup unavailable");
      expect(opens).toBe(1);
      release = true;
      faux.setResponses([fauxAssistantMessage("recovered")]);
      await host.send("c1", "retry", "input");
      await first!.closed;
      await until(idle(host));
      expect(await rows(host, "c1")).toContainEqual(["assistant", "recovered"]);
      const { harness } = await host.open("c1");
      broken = true;
      const result = await harness.close(context).catch((error) => error);
      expect(String(result)).toContain("storage close failed");
      await expect(host.open("c1")).rejects.toThrow("Restart Recurse");
      records.c2 = record("c2", work);
      await expect(host.open("c2")).rejects.toThrow("tasks unavailable");
      await expect(host.open("c2")).rejects.toThrow("Restart Recurse");
      expect(failures).toEqual(stores);
    } finally {
      Harness.open = open;
      release = true;
      await first?.close(context);
      const result = await host.close().catch((error) => error);
      if (broken) expect(String(result)).toContain("Restart Recurse");
    }
  });

  // Regression: #4606 A failed clear left new messages in archived storage.
  test.each([false, true])(
    "a failed clear close keeps the next reply across restart (sealed=%s)",
    async (sealed) => {
      const { faux, models } = fauxModels();
      const records = { c1: record("c1", root) };
      const dataDir = mkdtempSync(join(root, "clear-"));
      const failed = Promise.withResolvers<void>();
      const host = hostFor(records, models, {
        dataDir,
        log: (event) => {
          if (event === "durable_clear_failed") failed.resolve();
        },
      });
      try {
        faux.setResponses([
          fauxAssistantMessage("one"),
          fauxAssistantMessage("two"),
        ]);
        await host.send("c1", "before", "r1");
        await until(idle(host));
        const { harness } = await host.open("c1");
        const close = harness.close.bind(harness);
        harness.close = async (ctx) => {
          if (sealed) await close(ctx);
          throw new Error("injected close failure");
        };
        try {
          await host.clear("c1");
          await failed.promise;
        } finally {
          harness.close = close;
        }
        await host.open("c1");
        await until(() => !host.pendingActions("c1").includes("clear"));
        await host.send("c1", "after", "r2");
        await until(idle(host));
      } finally {
        await host.close();
      }
      const next = hostFor(records, models, { dataDir });
      try {
        expect(await rows(next, "c1")).toEqual([
          ["user", "after"],
          ["assistant", "two"],
        ]);
      } finally {
        await next.close();
      }
    },
  );

  // Regression: #4606 Deletion retired storage still open for shutdown cleanup.
  test("retire defers while shutdown reads a sealed session's commands", async () => {
    const { models } = fauxModels();
    const records = { c1: record("c1", root) };
    const failed = Promise.withResolvers<void>();
    const reading = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const host = hostFor(records, models, {
      log: (event) => {
        if (event === "durable_clear_failed") failed.resolve();
      },
    });
    try {
      const { harness } = await host.open("c1");
      const close = harness.close.bind(harness);
      harness.close = async (ctx) => {
        await close(ctx);
        throw new Error("injected cleanup failure");
      };
      try {
        await host.clear("c1");
        await failed.promise;
      } finally {
        harness.close = close;
      }
      const load = host.models.bind(host);
      host.models = async () => {
        reading.resolve();
        await gate.promise;
        return load();
      };
      try {
        void host.close();
        await reading.promise;
      } finally {
        host.models = load;
      }
      records.c1.reap_deferred = true;
      expect(await host.retire("c1")).toBe(false);
      expect(existsSync(host.storagePath("c1"))).toBe(true);
    } finally {
      gate.resolve();
      await host.close();
    }
  });

  // Regression: #4606 Deletion closed the idle Harness a second time.
  test("retire joins an idle close instead of closing twice", async () => {
    const { models } = fauxModels();
    const records = { c1: record("c1", root) };
    const host = hostFor(records, models, { harnessIdleMs: 100 });
    const gate = Promise.withResolvers<void>();
    try {
      const { harness } = await host.open("c1");
      const close = harness.close.bind(harness);
      harness.close = async (ctx) => {
        await close(ctx);
        await gate.promise;
      };
      await harness.closed;
      records.c1.reap_deferred = true;
      expect(await host.retire("c1", 0)).toBe(false);
      expect(existsSync(host.storagePath("c1"))).toBe(true);
      const retired = host.retire("c1");
      gate.resolve();
      expect(await retired).toBe(true);
    } finally {
      gate.resolve();
      await host.close();
    }
  });

  // Regression: #4606 One idle close blocked shutdown of every agent's commands.
  test("shutdown stops other shells during an idle close", async () => {
    const { faux, models } = fauxModels();
    const records = { c1: record("c1", root), c2: record("c2", root) };
    const host = hostFor(records, models, { harnessIdleMs: 100 });
    const gate = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    try {
      const { harness } = await host.open("c1");
      const close = harness.close.bind(harness);
      harness.close = async (ctx) => {
        started.resolve();
        await gate.promise;
        return close(ctx);
      };
      await started.promise;
      faux.setResponses([startShell(), fauxAssistantMessage("started")]);
      await host.send("c2", "start shell", "r2");
      const pgid = await shellGroup(host, "c2");
      expect(groupAlive(pgid)).toBe(true);
      void host.close();
      await until(() => !groupAlive(pgid));
    } finally {
      gate.resolve();
      await host.close();
    }
  });

  test("retire stops the conversation's shell groups before closing its Harness", async () => {
    const { faux, models } = fauxModels();
    faux.setResponses([startShell(), fauxAssistantMessage("started")]);
    const records: Record<string, Rec> = { c1: record("c1", root) };
    const counts: [string | null, number][] = [];
    const host: DurableHost = hostFor(records, models, {
      rowChanged: (cid) =>
        counts.push([host.liveStatus(cid)[0], host.shells(cid).active_count]),
    });
    const storage = join(host.storagePath("c1"), "..", "..");
    try {
      await host.send("c1", "start a shell", "r1");
      const pgid = await shellGroup(host, "c1");
      expect(groupAlive(pgid)).toBe(true);
      await until(async () =>
        counts.some(([run, live]) => run === null && live === 1),
      );
      records.c1!.reap_deferred = true;
      expect(await host.retire("c1")).toBe(true);
      expect(groupAlive(pgid)).toBe(false);
      expect(existsSync(storage)).toBe(false);
      expect(counts.at(-1)![1]).toBe(0);
      expect(
        (host as unknown as { liveRows: Map<string, unknown> }).liveRows.size,
      ).toBe(0);
    } finally {
      await host.close();
    }
  });

  test("shutdown stops each shell group", async () => {
    const { faux, models } = fauxModels();
    faux.setResponses([startShell(), fauxAssistantMessage("started")]);
    const records: Record<string, Rec> = { c1: record("c1", root) };
    const host = hostFor(records, models);
    await host.send("c1", "start a shell", "r1");
    const pgid = await shellGroup(host, "c1");
    expect(groupAlive(pgid)).toBe(true);
    await until(() => host.runningCount() === 0);
    const activity = join(host.storagePath("c1"), "..", "activity");
    const failed = await host.close().then(
      () => null,
      (error: unknown) => String(error),
    );
    expect(failed).toBeNull();
    expect(groupAlive(pgid)).toBe(false);
    expect(existsSync(activity)).toBe(true);
  }, 20_000);

  // Feature: #4425 nothing waits for what a finished command left running
  test("a tool's leftover helper lets the server sleep, a leftover server keeps it awake, and neither is awaited", async () => {
    const { faux, models } = fauxModels();
    const leave = (command: string) =>
      fauxAssistantMessage(fauxToolCall("bash", { command }), {
        stopReason: "toolUse",
      });
    faux.setResponses([
      leave("setsid sleep 60 >/dev/null 2>&1 & echo helper"),
      fauxAssistantMessage("helped"),
      leave("sleep 60 & echo server"),
      fauxAssistantMessage("served"),
    ]);
    const records: Record<string, Rec> = { c1: record("c1", root) };
    const host = hostFor(records, models);
    const activity = join(host.storagePath("c1"), "..", "activity");
    await host.send("c1", "leave a helper", "r1");
    await until(() => host.shells("c1").items[0]?.left === "quiet");
    await until(() => host.runningCount() === 0 && !existsSync(activity));
    await host.send("c1", "leave a server", "r2");
    await until(() => host.shells("c1").items[0]?.left === "notify");
    await until(() => host.runningCount() === 0);
    expect(host.cacheWarmBusy("c1")).toBe(false);
    expect(host.shells("c1").awaited_count).toBe(0);
    expect(host.shells("c1").active_count).toBe(2);
    await host.close();
    expect(existsSync(activity)).toBe(true);
  }, 20_000);

  // Regression: #4425 shutdown killed the script an agent started to restart the server
  test("a detached script an agent starts can stop the server and start a new one, which keeps its own processes", async () => {
    const dataDir = mkdtempSync(join(root, "self-restart-"));
    const old = Bun.spawn(
      [
        process.execPath,
        join(import.meta.dir, "fixtures/durable_host/self_restart_child.ts"),
        dataDir,
        "old",
      ],
      { stdout: "inherit", stderr: "inherit" },
    );
    const restarted = join(dataDir, "restarted");
    let pids: number[] = [];
    try {
      await until(() => existsSync(restarted));
      pids = readFileSync(restarted, "utf8").split(" ").map(Number);
      expect(pids.map(processAlive)).toEqual([true, true]);
      expect(await old.exited).toBe(0);
    } finally {
      old.kill("SIGKILL");
      for (const pid of pids) process.kill(pid, "SIGKILL");
    }
  }, 30_000);

  test("shells source the conversation's env file, not one the server process names", async () => {
    const { faux, models } = fauxModels();
    faux.setResponses([
      fauxAssistantMessage(
        fauxToolCall("bash", { command: 'echo "probe=$DURABLE_PROBE"' }),
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("done"),
    ]);
    const records = { c1: record("c1", root) };
    const server = mkdtempSync(join(root, "server-tmp-"));
    writeFileSync(join(server, "env.sh"), "export DURABLE_PROBE=server\n");
    const saved = {
      tmp: process.env.RECURSE_AGENT_TMPDIR,
      file: process.env.RECURSE_AGENT_ENV_FILE,
    };
    process.env.RECURSE_AGENT_TMPDIR = server;
    process.env.RECURSE_AGENT_ENV_FILE = join(server, "env.sh");
    const host = hostFor(records, models);
    try {
      const own = (await host.deps.agentEnv(records.c1))
        .RECURSE_AGENT_ENV_FILE!;
      writeFileSync(own, "export DURABLE_PROBE=conversation\n");
      await host.send("c1", "probe", "r1");
      await until(async () =>
        (await rows(host, "c1")).some(([, text]) => text === "done"),
      );
      const tool = (await rows(host, "c1")).find(([role]) => role === "tool");
      expect(String(tool?.[1])).toContain("probe=conversation");
    } finally {
      for (const [name, value] of [
        ["RECURSE_AGENT_TMPDIR", saved.tmp],
        ["RECURSE_AGENT_ENV_FILE", saved.file],
      ] as const)
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      await host.close();
    }
  });

  test("wait ends on a background shell's exit, which posts exactly one notice", async () => {
    const { faux, models } = fauxModels();
    faux.setResponses([
      fauxAssistantMessage(
        fauxToolCall("bash", {
          command: "sleep 0.5; echo shell-finished",
          background: true,
        }),
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
      fauxAssistantMessage("saw it"),
      fauxAssistantMessage("unexpected"),
    ]);
    const host = hostFor({ c1: record("c1", root) }, models);
    try {
      await host.send("c1", "run and wait", "r1");
      await until(async () =>
        (await rows(host, "c1")).some(([, text]) => text === "saw it"),
      );
      await until(
        async () =>
          (await host.view("c1", { limit: 50 })).turn_status === "idle",
      );
      await until(async () =>
        (await host.view("c1", { limit: 50 })).blocks.some(
          (block) => block.role === "shell-notice",
        ),
      );
      const view = await rows(host, "c1");
      expect(view.filter(([role]) => role === "user")).toEqual([
        ["user", "run and wait"],
      ]);
      const blocks = (await host.view("c1", { limit: 50 })).blocks;
      const notices = blocks.filter((b) => b.role === "shell-notice");
      expect(notices.length).toBe(1);
      expect(String(notices[0]!.text)).toMatch(
        /^Background shell finished · `sleep 0\.5; echo shell-finished` · exit 0 · /,
      );
      expect(String((notices[0]!.meta as Rec).body)).toContain(
        "shell-finished",
      );
      const { conversation } = await host.open("c1");
      const { messages } = await conversation.context(context);
      expect(
        JSON.stringify(messages.filter((m) => m.role === "user")),
      ).toContain("exited 0 after");
      expect(
        view.some(([, text]) =>
          String(text).startsWith("wait:A backgrounded shell reported"),
        ),
      ).toBe(true);
      expect(faux.state.callCount).toBe(3);
    } finally {
      await host.close();
    }
  });

  test("review is skipped only while the document and the record carry the same OFF revision", async () => {
    const { models } = fauxModels();
    const records = {
      c1: { ...record("c1", root), safety_off: true, safety_rev: 5 },
    };
    const changed: string[] = [];
    let notify = () => {};
    const host = hostFor(records, models, {
      safetyChanged: (cid) => {
        changed.push(cid);
        notify();
      },
    });
    const changes = async (done: () => boolean) => {
      while (!done()) await new Promise<void>((resolve) => (notify = resolve));
    };
    try {
      const { harness, conversation } = await host.open("c1");
      expect(host.metadata("c1").safety_off_active).toBe(false);
      const safety = new URL("../../src/safety/durable.ts", import.meta.url)
        .href;
      const { setSafetyReviewOff, safetyReviewOff } = (await import(
        safety
      )) as {
        safetyReviewOff: (
          h: unknown,
          c: unknown,
          ctx: unknown,
        ) => Promise<boolean>;
        setSafetyReviewOff: (
          c: unknown,
          off: boolean,
          ctx: unknown,
          rev?: number,
        ) => Promise<boolean>;
      };
      const opened = changed.length;
      await setSafetyReviewOff(conversation, true, context, 4);
      await changes(() => changed.length > opened);
      expect(await safetyReviewOff(harness, conversation, context)).toBe(true);
      expect(host.metadata("c1").safety_off_active).toBe(false);
      expect(host.safetyOffAllowed("c1", 4)).toBe(false);
      const seen = changed.length;
      await setSafetyReviewOff(conversation, true, context, 5);
      await changes(() => host.metadata("c1").safety_off_active);
      expect(host.safetyOffAllowed("c1", 5)).toBe(true);
      records.c1.safety_rev = 6;
      expect(host.metadata("c1").safety_off_active).toBe(false);
      expect(changed.slice(seen)).toEqual(["c1"]);
    } finally {
      await host.close();
    }
  });

  test("the inspector serves the request the provider received, including a read image, from its file once idle and after restarts, with earlier user messages byte-identical across a restart", async () => {
    const work = mkdtempSync(join(root, "work-"));
    writeFileSync(
      join(work, "pixel.png"),
      new Uint8Array(Buffer.from(PIXEL_PNG, "base64")),
    );
    const { faux, models } = fauxModels();
    const received: string[] = [];
    const answer =
      (message: ReturnType<typeof fauxAssistantMessage>) =>
      (request: unknown) => {
        received.push(JSON.stringify(request));
        return message;
      };
    faux.setResponses([
      answer(
        fauxAssistantMessage(fauxToolCall("read", { path: "pixel.png" }), {
          stopReason: "toolUse",
        }),
      ),
      answer(fauxAssistantMessage("a pixel")),
      answer(fauxAssistantMessage("a second answer")),
    ]);
    const records = { c1: record("c1", work) };
    const dataDir = mkdtempSync(join(root, "data-"));
    const file = join(
      dataDir,
      "conversations",
      "c1",
      "durable",
      "last-request.json",
    );
    const served = async (current: DurableHost) => {
      const prompt = await current.prompt("c1");
      const request = JSON.parse(received.at(-1)!) as { messages: Rec[] };
      expect(prompt.capture_status).toBe("captured");
      expect(prompt.backend).toBe("durable");
      expect(JSON.stringify((prompt.request as Rec).context)).toBe(
        received.at(-1)!,
      );
      expect(prompt.system_messages).toEqual(
        request.messages.filter((message) => message.role === "system"),
      );
      expect((prompt.system_messages as Rec[]).length).toBeGreaterThan(0);
      return request;
    };
    let host = hostFor(records, models, { dataDir, captureIdleMs: 200 });
    const setModelTools = async (modelTools?: { add: string[] }) => {
      const { conversation } = await host.open("c1");
      await conversation.commit(async (tx) => {
        const agent = await tx.doc(AgentDoc, conversation.id);
        if (modelTools) agent.modelTools = modelTools;
        else delete agent.modelTools;
      }, context);
    };
    try {
      expect((await host.prompt("c1")).capture_status).toBe("unavailable");
      await setModelTools({ add: ["artifact", "recurse_settings"] });
      await host.send("c1", "look at pixel.png", "r1");
      await until(async () => received.length === 2);
      await until(
        async () =>
          (await host.view("c1", { limit: 50 })).turn_status === "idle",
      );
      const result = (await served(host)).messages.find(
        (message) => message.role === "toolResult",
      );
      expect(result?.content).toContainEqual(
        expect.objectContaining({ type: "image", mimeType: "image/png" }),
      );
      await until(async () => existsSync(file));
      renameSync(file, `${file}.aside`);
      await until(
        async () => (await host.prompt("c1")).capture_status === "unavailable",
      );
      renameSync(`${file}.aside`, file);
      await served(host);
      await setModelTools();
    } finally {
      await host.close();
    }
    host = hostFor(records, models, {
      dataDir,
      wallClock: () => Date.now() + 10 * 60_000,
    });
    try {
      await served(host);
      await host.send("c1", "and again", "r2");
      await until(async () => received.length === 3);
      await until(
        async () =>
          (await host.view("c1", { limit: 50 })).turn_status === "idle",
      );
      const users = (at: number) =>
        (JSON.parse(received[at]!) as { messages: Rec[] }).messages
          .filter((message) => message.role === "user")
          .map((message) => JSON.stringify(message));
      expect(users(2).slice(0, -1)).toEqual(users(1));
      const changes = (JSON.parse(received[2]!) as { messages: Rec[] }).messages
        .filter((message) => message.role === "system")
        .slice(1);
      expect(JSON.stringify(changes)).not.toContain("toolsRemoved");
      await served(host);
      await until(async () => !existsSync(file));
    } finally {
      await host.close();
    }
    host = hostFor(records, models, { dataDir });
    try {
      expect((await host.prompt("c1")).capture_status).toBe("unavailable");
    } finally {
      await host.close();
    }
  });

  // Regression: #2431 an oversized request faulted every turn instead of replying.
  test("a request over 8 MiB replies and the inspector shows all of it", async () => {
    const { faux, models } = fauxModels();
    faux.setResponses([fauxAssistantMessage("still here")]);
    const host = hostFor({ c1: record("c1", root) }, models);
    const big = "x".repeat(9 * 1024 * 1024);
    try {
      await host.send("c1", big, "r1");
      await until(async () =>
        JSON.stringify((await host.view("c1", { limit: 50 })).blocks).includes(
          "still here",
        ),
      );
      const prompt = await host.prompt("c1");
      expect(prompt.capture_status).toBe("captured");
      expect((prompt.system_messages as Rec[]).length).toBeGreaterThan(0);
      expect(JSON.stringify((prompt.request as Rec).context)).toContain(big);
    } finally {
      await host.close();
    }
  });
});

const PIXEL_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
