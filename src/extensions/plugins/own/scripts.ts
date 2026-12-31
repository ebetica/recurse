// A codemode call can finish in the background, after the model's tool call
// returned. These handlers follow the script task and its open agent instead.
import type { ToolExecutionResult } from "@earendil-works/pi-durable";
import type { Agent, OpenAgent, ScriptEvents, ToolCall } from "../../../plugin";
import { runWrapper, type PluginRun } from "../../../shared/extension_points";

import { Type as T } from "typebox";
import { result } from "./results";
const work = new WeakMap<Agent, ScriptWork>();
export function scripts(agent: Agent) {
  let current = work.get(agent);
  if (!current) work.set(agent, (current = new ScriptWork()));
  return current;
}
class ScriptWork {
  version = 0;
  private readonly callbacks = new Set<ScriptEvents>();
  add(agent: OpenAgent, build: PluginRun, handlers: ScriptEvents) {
    const { signal } = build;
    if (signal.aborted || agent.signal.aborted) return;
    const run = async <T>(where: string, action: () => Promise<T>) => {
      return (await runWrapper(build, where, action, () => undefined, [], {
        schema:
          where === "script finish"
            ? T.Union([T.Undefined(), result])
            : T.Undefined(),
      })) as T | undefined;
    };
    const entry: ScriptEvents = {
      prepare: (code) => run("script prepare", () => handlers.prepare(code)),
      finish: (result, tool) =>
        run("script finish", () => handlers.finish(result, tool)),
      idle: () => run("script idle", () => handlers.idle()),
    };
    this.callbacks.add(entry);
    const drop = () => {
      this.callbacks.delete(entry);
    };
    signal.addEventListener("abort", drop, {
      once: true,
      signal: agent.signal,
    });
    agent.signal.addEventListener("abort", drop, { once: true, signal });
  }
  async prepare(code?: string) {
    for (const entry of this.callbacks) await entry.prepare(code);
    this.version++;
  }
  async finish(result: ToolExecutionResult, tool: ToolCall) {
    for (const entry of this.callbacks)
      result = (await entry.finish(result, tool)) ?? result;
    return result;
  }
  async idle() {
    for (const entry of this.callbacks) await entry.idle();
  }
}
