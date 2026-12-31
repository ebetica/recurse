import type { PluginServer } from "recurse/plugin";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Type } from "typebox";

void (({ wrap, api, message, dataDir, signal, log }: PluginServer) => {
  wrap("agent.tools", (next) => (agent) => [
    ...next(agent),
    {
      name: "set_goal",
      description: "Set your goal. When it is met, set it to empty text.",
      parameters: Type.Object({ goal: Type.String() }),
      execute: async ({ goal }) => {
        await writeFile(join(dataDir, agent.id), goal);
        return "Saved.";
      },
    },
  ]);

  const remind = async () => {
    for (const id of await readdir(dataDir)) {
      const goal = await readFile(join(dataDir, id), "utf8");
      if (goal && (await api("GET /agents/{id}/idle", { id })).idle)
        await message(id, `You are idle, but your goal isn't met: ${goal}`);
    }
  };
  const timer = setInterval(() => remind().catch((e) => log(`${e}`)), 600_000);
  signal.addEventListener("abort", () => clearInterval(timer));
});
