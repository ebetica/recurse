import { afterAll, afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
} from "node:fs";
import { cp } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import {
  ProcessLifecycle,
  type ProcessHandle,
} from "../../src/process_lifecycle.ts";
import { ShellRegistry } from "../../src/pi_bg_shell.ts";
import { StartupReader } from "../../src/search/index.ts";
import {
  daemonsOf,
  fauxHost,
  groupAlive,
  held,
  processAlive,
  rows,
  until,
} from "./fixtures/durable_host/host.ts";

const root = mkdtempSync(join(tmpdir(), "durable-restart-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const lifecycleOptions = (dataDir: string) => ({
  registry: new ShellRegistry({
    enabled: false,
    stateDir: dataDir,
    processStartedMs: Date.now(),
  }),
  shellStateDir: dataDir,
});

const storeFiles = (path: string) => [path, `${path}-wal`];

test("startup leaves idle sessions closed while a killed mid-generation turn resumes", async () => {
  const dataDir = mkdtempSync(join(root, "kill-"));
  const child = Bun.spawn(
    [
      process.execPath,
      join(import.meta.dir, "fixtures/durable_host/kill_child.ts"),
      dataDir,
    ],
    { stdout: "pipe", stderr: "inherit" },
  );
  try {
    const reader = child.stdout.getReader();
    let out = "";
    while (!out.includes("running")) {
      const { value, done } = await reader.read();
      if (done) throw new Error(`child exited: ${out}`);
      out += new TextDecoder().decode(value);
    }
    child.kill("SIGKILL");
    await child.exited;
  } finally {
    child.kill("SIGKILL");
  }
  const { faux, host, records, work } = fauxHost(dataDir);
  for (const cid of ["idle1", "idle2", "idle3", "unused"])
    records[cid] = { id: cid, backend: "durable", workdir: work };
  const opened: string[] = [];
  const warmed: string[] = [];
  host.deps.log = (event, fields) => {
    if (event === "durable_open") opened.push(String(fields.cid));
    if (event === "durable_store_warmed")
      warmed.push(`${fields.cid} ${fields.files}`);
  };
  const processes = new ProcessLifecycle(lifecycleOptions(dataDir));
  const files = (cid: string) => {
    const dir = join(host.storagePath(cid), "..");
    return readdirSync(dir)
      .sort()
      .map((name) => {
        const { size, mtimeMs } = statSync(join(dir, name));
        return { name, size, mtimeMs };
      });
  };
  const reader = new StartupReader(processes, "store-warm");
  host.deps.startupReader = () => new StartupReader(processes, "store-warm");
  faux.setResponses([fauxAssistantMessage("resumed answer")]);
  try {
    const killed = files("c1");
    expect(killed.map(({ name }) => name)).toContain("session.sqlite-wal");
    expect(await reader.warm(storeFiles(host.storagePath("c1")))).toBe(2);
    expect(files("c1")).toEqual(killed);
    await host.openLive();
    expect(warmed).toEqual([
      "c1 session.sqlite,session.sqlite-wal",
      "c1 message-search-state.json,transcript.txt",
      "idle1 session.sqlite,session.sqlite-wal",
      "idle2 session.sqlite,session.sqlite-wal",
      "idle3 session.sqlite,session.sqlite-wal",
    ]);
    const closed = files("idle1");
    expect(await reader.warm(storeFiles(host.storagePath("idle1")))).toBe(1);
    expect(files("idle1")).toEqual(closed);
    await reader.close();
    expect(processes.rows.size).toBe(0);
    console.log(
      `startup recovery opened ${opened.length} sessions: ${opened.join(", ")}`,
    );
    expect(opened).toEqual(["c1"]);
    expect([...host.owners.keys()].filter((id) => host.hasSession(id))).toEqual(
      ["c1"],
    );
    await until(async () => {
      const view = await host.view("c1", { limit: 50 });
      return view.turn_status === "idle" && view.blocks.length >= 2;
    });
    expect(await rows(host, "c1")).toEqual([
      ["user", "hello"],
      ["assistant", "resumed answer"],
    ]);
    expect(faux.state.callCount).toBe(1);
    const activity = join(host.storagePath("c1"), "..", "activity");
    await until(() => !existsSync(activity));
    const next = held(fauxAssistantMessage("lazy answer"));
    faux.setResponses([next.step]);
    await host.send("idle1", "wake lazily", "op:operator::lazy");
    await next.started;
    const idleActivity = join(host.storagePath("idle1"), "..", "activity");
    await until(() => existsSync(idleActivity));
    next.release();
    await until(() => host.runningCount() === 0 && !existsSync(idleActivity));
    expect(await rows(host, "idle1")).toEqual([
      ["user", "hello idle1"],
      ["assistant", "settled idle1"],
      ["user", "wake lazily"],
      ["assistant", "lazy answer"],
    ]);
    expect(opened).toEqual(["c1", "idle1"]);
  } finally {
    await reader.close();
    await host.close();
  }
}, 20_000);

// Regression: #4631 Retrying a failed rotation write replaced archived history; #4626 each crash must preserve history and held input.
test.each([
  "closed",
  "directory",
  "session.sqlite",
  "session.sqlite-wal",
  "session.sqlite-shm",
  "transcript.txt",
  "message-search.tsv",
  "message-search-state.json",
  "metadata",
  "indexed",
  "retired",
  "rotated",
  "rotation write retry",
  "archive stat error",
  "clear read error",
  "submitted-1",
  "submitted-2",
])("clear survives SIGKILL after %s", async (step) => {
  const data = mkdtempSync(join(root, "clear-"));
  const child = Bun.spawn(
    [
      process.execPath,
      join(import.meta.dir, "fixtures/durable_host/kill_child.ts"),
      data,
      step,
    ],
    { stdout: "pipe", stderr: "inherit" },
  );
  try {
    await child.exited;
    expect(child.signalCode).toBe("SIGKILL");
    expect((await new Response(child.stdout).text()).trim()).toBe(step);
  } finally {
    child.kill("SIGKILL");
  }
  const { host, faux } = fauxHost(data);
  const history = fauxHost(mkdtempSync(join(root, "history-")));
  try {
    faux.setResponses([
      fauxAssistantMessage("answer two"),
      fauxAssistantMessage("answer three"),
    ]);
    await host.openLive();
    await until(() => faux.state.callCount === 2);
    await until(async () =>
      (await rows(host, "c1")).some(([, text]) => text === "answer three"),
    );
    expect(
      (await rows(host, "c1")).filter(([role]) => role === "user"),
    ).toEqual([
      ["user", "second"],
      ["user", "third"],
    ]);
    expect(faux.state.callCount).toBe(2);
    const archives = await host.archive.search("", 0);
    expect(archives).toHaveLength(1);
    await cp(
      join(host.archive.root, archives[0]!.archive_id),
      join(history.host.storagePath("c1"), ".."),
      { recursive: true },
    );
    expect(await rows(history.host, "c1")).toEqual([
      ["user", "old input"],
      ["assistant", "old answer"],
    ]);
  } finally {
    await host.close();
    await history.host.close();
  }
});

async function killedWithShell(
  dataDir: string,
  phase: (name: string) => void = () => {},
): Promise<number> {
  phase("shell fixture spawn");
  const child = Bun.spawn(
    [
      process.execPath,
      join(import.meta.dir, "fixtures/durable_host/shell_child.ts"),
      dataDir,
    ],
    { stdout: "pipe", stderr: "inherit" },
  );
  let pgid: number;
  let daemons: number[] = [];
  try {
    phase("shell fixture stdout");
    const reader = child.stdout.getReader();
    let out = "";
    while (!out.includes("\n")) {
      const { value, done } = await reader.read();
      if (done) throw new Error(`child exited: ${out}`);
      out += new TextDecoder().decode(value);
    }
    const shown = JSON.parse(out) as {
      pgid: number;
      read: string;
      notes: string;
    };
    pgid = shown.pgid;
    expect(shown.read).toContain("alpha");
    expect(shown.notes).toBe("beta\n");
    daemons = daemonsOf(child.pid);
    expect(daemons.length).toBeGreaterThan(0);
    phase("shell fixture exit");
    child.kill("SIGKILL");
    await child.exited;
  } finally {
    child.kill("SIGKILL");
  }
  phase("daemon exit");
  await until(() => !daemons.some(processAlive));
  phase("shell fixture group check");
  await until(() => !groupAlive(pgid));
  return pgid;
}

function restartedHost(
  dataDir: string,
  log: (event: string) => void = () => undefined,
) {
  const restarted = fauxHost(dataDir);
  restarted.host.deps.log = log;
  return restarted;
}

describe("failed-open recovery diagnostics", () => {
  let pending: { phase: string } | undefined;
  afterEach(() => {
    const unfinished = pending;
    pending = undefined;
    if (unfinished)
      throw new Error(`Failed-open recovery awaiting ${unfinished.phase}`);
  });

  // Regression: #3106 A recovery timeout identifies the unfinished await.
  test("a failed open after shell recovery leaves no group or storage lock", async () => {
    const stage = { phase: "shell fixture setup" };
    pending = stage;
    const phase = (name: string) => {
      stage.phase = name;
    };
    const dataDir = mkdtempSync(join(root, "kill-open-failure-"));
    const pgid = await killedWithShell(dataDir, phase);
    let fail = true;
    const { host, faux } = restartedHost(dataDir, (event) => {
      if (event === "durable_open" && fail)
        throw new Error("open report failed");
    });
    faux.setResponses(
      Array.from({ length: 4 }, () => fauxAssistantMessage("resumed answer")),
    );
    try {
      phase("failed host open");
      const failed = await host.open("c1").catch((error: unknown) => error);
      expect(String(failed)).toContain("open report failed");
      phase("recovered shell group check");
      expect(groupAlive(pgid)).toBe(false);
      fail = false;
      phase("host reopen");
      const opened = await host.open("c1");
      expect(opened.ready).toBe(true);
      phase("reopened shell group check");
      expect(groupAlive(pgid)).toBe(false);
    } finally {
      phase("host close");
      await host.close();
      if (pending === stage) pending = undefined;
    }
  }, 20_000);
});

test("a deletion after a restart retires a conversation this process never opened, whose shell died with its daemon", async () => {
  const dataDir = mkdtempSync(join(root, "kill-reap-"));
  const pgid = await killedWithShell(dataDir);
  const { host, records } = restartedHost(dataDir);
  const storage = join(host.storagePath("c1"), "..", "..");
  try {
    records.c1!.reap_deferred = true;
    expect(await host.retire("c1")).toBe(true);
    expect(groupAlive(pgid)).toBe(false);
    expect(existsSync(storage)).toBe(false);
  } finally {
    await host.close();
  }
}, 20_000);

type OwnedProcess = Parameters<ProcessLifecycle["cleanupProcessObject"]>[0];

class SilentChildren extends ProcessLifecycle {
  override async spawnTracked<
    T extends OwnedProcess = ReturnType<typeof Bun.spawn>,
  >(
    ...args: Parameters<ProcessLifecycle["spawnTracked"]>
  ): Promise<[T, ProcessHandle]> {
    const spawned = await super.spawnTracked<T>(...args);
    process.kill(-spawned[0].pid, "SIGSTOP");
    return spawned;
  }
}

test("a server killed with a running background shell loses its group with the daemon, posts one lost notice on restart, and finishes the run", async () => {
  const dataDir = mkdtempSync(join(root, "kill-shell-"));
  const pgid = await killedWithShell(dataDir);
  const { faux, host } = fauxHost(dataDir);
  faux.setResponses(
    Array.from({ length: 4 }, () => fauxAssistantMessage("resumed answer")),
  );
  const silent = new SilentChildren(lifecycleOptions(dataDir));
  host.deps.startupReader = () => new StartupReader(silent, "store-warm", 200);
  const failures: string[] = [];
  host.deps.log = (event, fields) => {
    if (event === "durable_store_warm_failed")
      failures.push(String(fields.error));
  };
  try {
    await host.openLive();
    expect(failures).toEqual([
      "Error: Startup process store-warm did not answer in 200 ms",
    ]);
    await until(() => silent.rows.size === 0);
    await until(async () => {
      const view = await host.view("c1", { limit: 50 });
      return (
        view.turn_status === "idle" &&
        (await rows(host, "c1")).some(([, text]) =>
          String(text).includes("the server restarted"),
        ) &&
        (await rows(host, "c1")).at(-1)?.[1] === "resumed answer"
      );
    });
    expect(groupAlive(pgid)).toBe(false);
    const view = await rows(host, "c1");
    expect(
      view.filter(([, text]) => String(text).includes("the server restarted"))
        .length,
    ).toBe(1);
    expect(view.at(-1)).toEqual(["assistant", "resumed answer"]);
  } finally {
    await host.close();
  }
}, 20_000);
