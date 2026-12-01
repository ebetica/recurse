// Child process: Beta commits key "k", then Alpha's create with the same key
// stalls before its first commit; the parent SIGKILLs this process there.
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { TreeLifecycle } from "../../../../src/agents/lifecycle/mutation_guard";
import { createWorld } from "./world";

const root = process.argv[2];
if (!root) throw new Error("usage: crash_child.ts root");
const t = createWorld(root, {
  storeWorkerUrl: new URL("../agent_store/gated_worker.ts", import.meta.url)
    .href,
});
t.deps.lifecycle = new TreeLifecycle({
  dataDir: root,
  muteLockDir: join(root, "locks"),
  logger: t.deps.log,
});
await t.world.conversations.refreshProjection();
const service = (principal: string) =>
  t.create.createOrRejoinServiceConversation({
    title: null,
    servicePrincipal: principal,
    externalKey: "k",
    allowedModels: null,
    ownedLimit: 1,
  });
await service("beta");
await mkdir(join(root, "agents"), { recursive: true });
await writeFile(join(root, "agents", "stall-next"), "");
await service("alpha").catch(() => null);
setInterval(() => {}, 1 << 30);
