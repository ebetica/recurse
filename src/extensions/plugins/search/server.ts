// One search process per running plugin, one set of tools per open agent.
import { join } from "node:path";
import {
  section,
  type ToolExecutionResult,
  type ToolHooks,
} from "@earendil-works/pi-durable";
import type { Agent, OpenAgent, PluginServer } from "recurse/plugin";
import { FffWorker } from "./fff_worker";
import { adaptPiTool } from "./pi_tool_adapter";
import { trimSearchResult } from "./search-results";

const GUIDELINE =
  "For searching, use the built-in `grep`/`find` tools; use `rg` when bash is required, not `grep`.";

type Connection = Awaited<ReturnType<FffWorker["open"]>>;
export function searchTools(
  { definitions, hold }: Connection,
  {
    streamMask,
    background,
  }: Pick<OpenAgent, "background"> & Partial<Pick<OpenAgent, "streamMask">>,
) {
  return definitions
    .map((tool) => adaptPiTool(tool, streamMask))
    .map((tool): typeof tool => ({
      ...tool,
      execute(args, api, context) {
        const { pattern, path } = args as Record<string, unknown>;
        return background(
          {
            name: "Search",
            cancelled: "The search was cancelled; its scan may still finish.",
            stop: "Stop it, and any other search running in this conversation or its side chats",
            label: `${tool.name} ${String(pattern)}${path ? ` in ${String(path)}` : ""}`,
            run: async (ctx) =>
              (await tool.execute(args, api, ctx)) as ToolExecutionResult,
            process: hold,
          },
          api,
          context,
        );
      },
    }));
}

function afterSearch(
  call: Parameters<ToolHooks["afterTool"]>[0],
  result: ToolExecutionResult,
) {
  // Invariant: Apply the non-idempotent search line cap exactly once.
  const patch = trimSearchResult({
    type: "tool_result",
    toolName: call.name,
    content: result.output ?? [],
    details: result.details,
    isError: result.isError ?? false,
    toolCallId: call.id,
    input: call.arguments,
  });
  return patch?.content ? { ...result, output: patch.content } : undefined;
}

export default ({ wrap, signal, log, waitUntil }: PluginServer) => {
  const worker = new FffWorker(undefined, (event, fields) =>
    log(`${event}: ${JSON.stringify(fields)}`),
  );
  signal.addEventListener("abort", () => waitUntil(worker.close()));
  void worker
    .warm()
    .catch((error) => log(`durable_search_warm_failed: ${error}`));
  wrap("files.find", () => async (agent, cwd, query, cancel) => {
    try {
      return (await worker.fileNames(agent, cwd, query, cancel)).paths;
    } catch (error) {
      if (cancel.aborted) return [];
      throw error;
    }
  });
  const tools = new WeakMap<Agent, ReturnType<typeof searchTools>>();
  wrap("agent.open", (next) => async (agent) => {
    await next(agent);
    if (signal.aborted || agent.signal.aborted) return;
    const connection = await worker.open(
      agent.cwd,
      {
        "fff-frecency-db": join(agent.dataDir, "search-frecency"),
        "fff-history-db": join(agent.dataDir, "search-history"),
      },
      agent.id,
    );
    if (agent.signal.aborted || signal.aborted) return connection.close();
    agent.signal.addEventListener(
      "abort",
      () => agent.waitUntil(connection.close()),
      { signal },
    );
    tools.set(agent, searchTools(connection, agent));
  });
  wrap("agent.tools", (next) => (agent) => [
    ...next(agent),
    ...(tools.get(agent) ?? []),
  ]);
  wrap("agent.prompt", (next) => (agent) => [
    ...next(agent),
    section("recurse_search", () => GUIDELINE),
  ]);
  wrap("tool.call", (next) => async (call, agent) => {
    const changed = await next(call, agent);
    if (!call.result) return changed;
    const result = afterSearch(call, changed?.result ?? call.result);
    return result ? { ...changed, result } : changed;
  });
};
