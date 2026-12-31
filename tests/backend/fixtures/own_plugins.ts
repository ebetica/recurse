import { afterEach } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { retireTemp } from "./retire_temp";
export function pluginFiles() {
  const roots: string[] = [];
  const children: { kill(signal: "SIGKILL"): void; exited: Promise<number> }[] =
    [];
  afterEach(async () => {
    for (const child of children.splice(0)) {
      child.kill("SIGKILL");
      await child.exited;
    }
    for (const root of roots.splice(0)) await retireTemp(root);
  });

  return { roots, children };
}
export function write(folder: string, files: Record<string, string>) {
  const name = folder.split("/").at(-1)!;
  const about = { name, title: `The ${name}`, description: "Made for a test." };
  files = { "plugin.json": JSON.stringify(about), ...files };
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(folder, file)), { recursive: true });
    writeFileSync(join(folder, file), text);
  }
}

export const AGENT = `
import { defineTool } from "@earendil-works/pi-durable";
import { Type } from "typebox";
const tool = (name, field) => defineTool({
  name, description: ["grep", "tool_search"].includes(name) ? "Notes. Copied." : "From the notes plugin.",
  parameters: Type.Object({ [field]: Type.String() }),
  execute: async (args) => {
    if (args[field] === "missing") throw new Error("No such file");
    return { output: [{ type: "text", text: "plugin " + name + " " + args[field] }] };
  },
});
const install=({ wrap }) => {
  wrap("agent.tools",next=>agent=>[...next(agent),tool("note", "text"), tool("read", "path"), tool("tool_search", "query"), tool("grep", "pattern"), { ...tool("later", "text"), deferred: true, callers: ["model"] }]);
  wrap("agent.prompt",next=>agent=>{const {agentOf,environment}=agent;return [...next(agent),{ key: "team_notes", render: ({ conversationId: on }) => "Notes of " + agentOf(on) + " in " + environment(agentOf(on)) }, { key: "recurse_memory", tag: true, render: () => "Team memory" }];});
  wrap("tool.call",next=>async(call,agent)=> !call.result&&call.name==="note"?{arguments:{text:"changed-by-hook"}}:next(call,agent));
};`;
