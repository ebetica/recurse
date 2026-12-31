// The prompt's entry for tools/worktree.ts, from that command's own help.
import { section } from "@earendil-works/pi-durable";
import type { PluginServer } from "recurse/plugin";

export default ({ gitReady, toolHelp, wrap }: PluginServer) => {
  let help: Promise<string | undefined> | undefined;
  const entry = async () => {
    if (!(await gitReady?.())) return;
    help ??= toolHelp?.("worktree.ts");
    const text = await help;
    if (!text) return;
    const indented = text.replace(/^(?=.)/gm, "  ");
    return `bun $RECURSE_SRC/tools/worktree.ts\n${indented}`;
  };
  wrap("agent.prompt", (next) => (agent) => [
    ...next(agent),
    section("recurse_worktrees", entry),
  ]);
};
