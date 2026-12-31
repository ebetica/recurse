import { afterAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { DamagedConversationStore } from "../../src/agents/durable/host";
import { damageTaskPage } from "./fixtures/durable_sqlite/damaged_page";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  fauxAssistantMessage,
  type Context as ModelContext,
} from "@earendil-works/pi-ai";
import { fauxHost, idle, until } from "./fixtures/durable_host/host.ts";
import { CURRENT_SQLITE_SCHEMA_VERSION } from "@earendil-works/pi-durable/storage/sqlite";
import { WARNING } from "../../src/observability/runtime_logging.ts";

const root = mkdtempSync(join(tmpdir(), "durable-store-upgrade-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

// Regression: #4103 A sealed Pi session wraps the storage error that blocked cleanup.
test("retiring a failed Harness recognizes damage through Pi's SessionFailed", async () => {
  const data = mkdtempSync(join(root, "sealed-"));
  const { host, faux } = fauxHost(data);
  const path = host.storagePath("c1");
  faux.setResponses([fauxAssistantMessage("saved")]);
  await host.send("c1", "first", "test");
  await until(idle(host));
  await host.close();
  const { damaged, id } = damageTaskPage(path);
  writeFileSync(path, damaged);
  const restarted = fauxHost(data);
  try {
    const { harness } = await restarted.host.open("c1");
    expect(
      await harness.getTask(id, BACKGROUND_CONTEXT).catch((e) => e),
    ).toMatchObject({ code: "SQLITE_CORRUPT" });
    restarted.records.c1!.reap_deferred = true;
    const outcome = await restarted.host.retire("c1").catch((e) => e);
    await harness.closed;
    const phase = restarted.host.owners.get("c1")?.phase;
    if (phase?.is === "closing") await phase.done;
    expect(outcome).toBeInstanceOf(DamagedConversationStore);
    expect(existsSync(path)).toBe(true);
  } finally {
    await restarted.host.close();
  }
});

const schemaVersion = (path: string) => {
  const db = new Database(path, { readonly: true });
  try {
    return (
      db.query("SELECT version FROM durable_schema").get() as {
        version: number;
      }
    ).version;
  } finally {
    db.close();
  }
};

const groupAlive = (pgid: number) => {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
};

// Feature: #2960 a Pi 1.3.0 store migrates in place, and interrupted replies exhaust their retry budget without leaving commands running.
test("a Pi 1.3.0 store migrates on open, and repeated interrupted attempts stop the reply and its background command", async () => {
  const dir = mkdtempSync(join(root, "c-"));
  const { host, faux, work } = fauxHost(dir);
  const path = host.storagePath("c1");
  mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.exec(
    readFileSync(
      join(import.meta.dir, "fixtures/pi_1_3_store/session.sql"),
      "utf8",
    ).replaceAll("/pi-1.3-fixture/work", work),
  );
  db.close();
  expect(schemaVersion(path)).toBe(1);
  const child = join(
    import.meta.dir,
    "fixtures/durable_crash_loop/crash_child.ts",
  );
  for (const mode of ["send", "open", "open", "open"]) {
    const crashed = Bun.spawn([process.execPath, child, dir, mode], {
      stdout: "inherit",
      stderr: "inherit",
    });
    expect(await crashed.exited).toBe(70);
  }
  expect(schemaVersion(path)).toBe(CURRENT_SQLITE_SCHEMA_VERSION);
  const requests: ModelContext[] = [];
  faux.setResponses([
    (request: ModelContext) => {
      requests.push(structuredClone(request));
      return fauxAssistantMessage("Acknowledged stopped command.");
    },
    (request: ModelContext) => {
      requests.push(structuredClone(request));
      return fauxAssistantMessage("Answer after the crashes.");
    },
  ]);
  await host.open("c1");
  await until(() => requests.length === 1);
  await until(idle(host));
  const rows = (await host.view("c1", { limit: 50 })).blocks as {
    text: string;
    result: unknown;
    error_detail: unknown;
  }[];
  const pgid = Number(
    /pgid (\d+)\)/.exec(JSON.stringify(rows.map((row) => row.result)))![1],
  );
  await until(() => !groupAlive(pgid));
  expect(rows.map((row) => row.text)).toContain("Remembered PI13-CODEWORD.");
  expect(rows.map((row) => row.error_detail).filter(Boolean)).toEqual([
    "The reply was interrupted when the server restarted; send again to retry.\n\nThe host stopped while the model was answering, on attempt 4",
  ]);
  expect(requests).toHaveLength(1);
  expect(JSON.stringify(requests[0]!.messages.at(-1))).toContain(
    '"shellNotice":true',
  );
  await host.send(
    "c1",
    "[recurse-origin: operator]\nafter the crashes",
    "op:2",
  );
  await until(idle(host));
  expect(requests).toHaveLength(2);
  const said = JSON.stringify(requests[1]!.messages);
  expect(said).toContain("PI13-TOOL-OUTPUT");
  expect(said).toContain("after the crashes");
  expect(
    ((await host.view("c1", { limit: 50 })).blocks as { text: string }[]).at(
      -1,
    )!.text,
  ).toBe("Answer after the crashes.");
  await host.close();
}, 60_000);

// Regression: #4070 a store whose submissions index was damaged never opened after Pi's migration failed with SQLITE_CORRUPT_INDEX.
test("a Pi 1.3.0 store with a damaged index is reindexed once, then migrates and opens with its history", async () => {
  const dir = mkdtempSync(join(root, "c-"));
  const { host } = fauxHost(dir);
  const logged: {
    event: string;
    fields: Record<string, unknown>;
    level?: number;
  }[] = [];
  host.deps.log = (event, fields, level) =>
    logged.push({ event, fields, level });
  const path = host.storagePath("c1");
  mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.exec(
    readFileSync(
      join(import.meta.dir, "fixtures/pi_1_3_store/session.sql"),
      "utf8",
    ),
  );
  db.exec(
    "CREATE TABLE empty_rows (conversation_id, request_id); CREATE INDEX empty_index ON empty_rows (conversation_id, request_id);",
  );
  db.close();
  const bytes = new Uint8Array(readFileSync(path));
  const rootPage = (index: string, table: string) => {
    const prefix = `index${index}${table}`;
    return Buffer.from(bytes).lastIndexOf(prefix) + prefix.length;
  };
  const damaged = rootPage("submissions_by_request", "submissions");
  const empty = rootPage("empty_index", "empty_rows");
  [bytes[damaged], bytes[empty]] = [bytes[empty]!, bytes[damaged]!];
  writeFileSync(path, bytes);
  const check = new Database(path, { readonly: true });
  expect(
    (
      check.query("PRAGMA integrity_check").all() as {
        integrity_check: string;
      }[]
    ).map((row) => row.integrity_check),
  ).toContain("row 1 missing from index submissions_by_request");
  check.close();
  expect(schemaVersion(path)).toBe(1);

  const rows = (await host.view("c1", { limit: 50 })).blocks as {
    text: string;
  }[];

  expect(rows.map((row) => row.text)).toContain("Remembered PI13-CODEWORD.");
  expect(
    logged
      .filter((entry) => entry.event.startsWith("durable_store_reindexed"))
      .map(({ fields, level }) => [fields.cid, level]),
  ).toEqual([["c1", WARNING]]);
  await host.close();
  expect(schemaVersion(path)).toBe(CURRENT_SQLITE_SCHEMA_VERSION);
  const repaired = new Database(path, { readonly: true });
  expect(repaired.query("PRAGMA integrity_check").all()).toEqual([
    { integrity_check: "ok" },
  ]);
  repaired.close();
}, 60_000);
