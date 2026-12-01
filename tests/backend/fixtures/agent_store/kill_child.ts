// Child process: optionally commit one row, then die by SIGKILL inside the
// next apply (see kill_worker.ts).
import { mkdirSync, writeFileSync } from "node:fs";
import { AgentStore } from "../../../../src/agents/storage/agent_store";

const [dir, cid, mode] = process.argv.slice(2);
if (!dir || !cid || !mode) throw new Error("usage: kill_child.ts dir cid mode");
mkdirSync(dir, { recursive: true });
const store = new AgentStore(dir, {
  workerUrl: new URL("./kill_worker.ts", import.meta.url).href,
});
if (mode === "spill") {
  store.enqueueMetadata(cid, { id: cid, title: "committed" });
  if (!(await store.flush(cid))) throw new Error("first commit failed");
}
writeFileSync(`${store.dbPath(cid)}.kill`, mode);
store.enqueueMetadata(cid, { id: cid, title: "never committed" });
await store.flush(cid);
throw new Error("apply did not kill the process");
