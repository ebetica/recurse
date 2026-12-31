// The prompt's memory section: where an agent's notes are, how to keep them,
// and the index of saved ones.
import { dirname, isAbsolute, relative, sep } from "node:path";
import { section } from "@earendil-works/pi-durable";
import {
  HOME_SCAN_MS,
  captureHomeMemorySnapshot,
  captureMemorySnapshot,
  LINE_BREAKS,
  type MemoryIndex,
  type MemorySnapshot,
} from "./snapshot";
import type { PluginServer } from "recurse/plugin";
import { memory } from "./contract";
import { remoteReader } from "./remote";

function promptText(value: string): string {
  let text = "";
  for (const char of value) {
    const code = char.codePointAt(0)!;
    if (LINE_BREAKS.test(char)) text += `&#x${code.toString(16)};`;
    else if (char === "\t") text += "&#9;";
    else if (code < 0x20 || code === 0x7f)
      text += `\\x${code.toString(16).padStart(2, "0")}`;
    else
      text +=
        char === "&"
          ? "&amp;"
          : char === "<"
            ? "&lt;"
            : char === ">"
              ? "&gt;"
              : char;
  }
  return text;
}
function promptPath(path: string, dataDir: string): string {
  const rel = relative(dataDir, path);
  if (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
    return promptText(`$CHAT_DATA_DIR/${rel.split(sep).join("/")}`);
  return promptText(path);
}
export function renderMemoryPrompt(
  snapshot: MemorySnapshot,
  dataDir: string,
): string {
  const prefix = [
    `Memory directories — local: ${promptPath(snapshot.paths.local, dataDir)}; shared tree: ${promptPath(snapshot.paths.tree, dataDir)}; shared global: ${promptPath(snapshot.paths.global, dataDir)}.`,
    "Read relevant memories; update existing files, keep titles short and prune stale local notes. Suggest global cleanup; add global memories only when asked.",
    "Global memories are shared by all agents; tree memories by agents in the current tree; local memories belong to this agent. Read/edit files directly; only Markdown with title/date front matter is indexed.",
    "<memory>",
  ];
  const entryLines = (index: MemoryIndex) =>
    index.entries.map(
      (entry) =>
        `- ${promptText(entry.path)}: ${promptText(entry.title)}, ${promptText(entry.date)}`,
    );
  const scopes = (["global", "tree", "local"] as const).map((key) => ({
    label: key[0]!.toUpperCase() + key.slice(1),
    lines: entryLines(snapshot[key]),
    truncated: snapshot[key].truncated,
  }));
  const scope = (
    label: string,
    lines: string[],
    truncated: boolean,
  ): string[] => [
    `${label}:${!lines.length && !truncated ? " <none/>" : ""}`,
    ...lines,
    ...(truncated ? ["- [index truncated]"] : []),
  ];
  const assemble = () =>
    [
      ...prefix,
      ...scopes.flatMap(({ label, lines, truncated }) =>
        scope(label, lines, truncated),
      ),
      "</memory>",
    ].join("\n");
  let prompt = assemble();
  while (Buffer.byteLength(prompt, "utf8") > 64 * 1024) {
    const largest = scopes.reduce((a, b) =>
      Buffer.byteLength(a.lines.at(-1) ?? "", "utf8") >=
      Buffer.byteLength(b.lines.at(-1) ?? "", "utf8")
        ? a
        : b,
    );
    if (!largest.lines.length)
      throw new Error("memory paths exceed the prompt snapshot limit");
    largest.lines.pop();
    largest.truncated = true;
    prompt = assemble();
  }
  return prompt;
}

export default ({
  files,
  home,
  treeRoot,
  escapeReminderMarkers,
  provide,
  wrap,
}: PluginServer) => {
  const read = async ({ agent }: { agent: string }) => {
    const env = files();
    if (!env) return null;
    const root = treeRoot(agent);
    if (home === "local")
      return captureMemorySnapshot(agent, env.cwd, undefined, root);
    const deadline = AbortSignal.timeout(HOME_SCAN_MS);
    return captureHomeMemorySnapshot(
      remoteReader(env, deadline),
      agent,
      env.cwd,
      undefined,
      root,
      deadline,
    );
  };
  provide(memory, { read });
  wrap("agent.prompt", (next) => (agent) => [
    ...next(agent),
    section("recurse_memory", async ({ conversationId }) => {
      const snapshot = await read({ agent: agent.agentOf(conversationId) });
      const text = snapshot
        ? renderMemoryPrompt(snapshot, dirname(dirname(snapshot.paths.global)))
        : `Memories are in the default environment ${home}, which is not connected; none are listed until it is.`;
      return escapeReminderMarkers(
        `Keep durable work in your worktree or memory.\n${text}`,
      );
    }),
  ]);
};
