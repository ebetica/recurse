// Test-only wrapper: a marker beside the database makes the next apply die by
// SIGKILL of the whole process, either after creating only the first schema
// table ("schema") or after an uncommitted write has spilled into it ("spill").
import "../../../../src/agents/storage/agent_store.worker";
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { Database } from "bun:sqlite";
import type { WorkerRequest } from "../../../../src/agents/storage/agent_store";
declare const self: { onmessage: (event: MessageEvent<WorkerRequest>) => void };
const handle = self.onmessage;
self.onmessage = (event: MessageEvent<WorkerRequest>) => {
  const marker = `${event.data.path}.kill`;
  if (event.data.kind === "apply" && existsSync(marker)) {
    const mode = readFileSync(marker, "utf8");
    unlinkSync(marker);
    const db = new Database(event.data.path, { create: true });
    if (mode === "schema")
      db.run("CREATE TABLE agent (cid TEXT PRIMARY KEY, data TEXT NOT NULL);");
    if (mode === "spill") {
      db.run("PRAGMA journal_mode=DELETE;");
      db.run("PRAGMA synchronous=FULL;");
      db.run("PRAGMA cache_size=1;");
      db.run("BEGIN IMMEDIATE;");
      db.run("UPDATE agent SET data = ? WHERE cid = ?;", [
        JSON.stringify({ partial: "x".repeat(200_000) }),
        event.data.cid,
      ]);
    }
    process.kill(process.pid, "SIGKILL");
    return;
  }
  handle.call(self, event);
};
