// Pi checks changed calls before they run. A plugin answer blocks execution
// and replaces only the result for that same task.
import {
  hook,
  ToolTask,
  GenerationTask,
  CompactionTask,
  LiveDoc,
  type Conversation,
  type HookApi,
  type ConversationDocToken,
} from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import {
  checkEnvironment,
  shownEnvironment,
  type Agent,
  type AgentEvent,
  type WorkScope,
  type Start,
  type VariableChange,
} from "../../../plugin";
import { changedHookEnvironment, type HookVariable } from "./environment";
import { Type as T } from "typebox";
import { Value } from "typebox/value";
import { messages, userInput, result } from "./results";
import { point, runWrapper, wrappers } from "../../../shared/extension_points";

const env = T.Refine(T.Unknown(), (v) => !!checkEnvironment(v));
const changes = T.Script({ env }, "{hook:string, label:string, env:env}[]");
const start = T.Script(
  { env, changes },
  "{text?:string, env?:env, sources?:string[], changes?:changes}",
);

async function pluginStart(
  agent: AgentEvent,
  run: string,
  messages: readonly unknown[],
) {
  const list = wrappers("agent.start");
  const owners = new Map<string, string>();
  const layer = async (at: number, input: unknown): Promise<Start> => {
    const item = list[at];
    if (!item) return {};
    const { plugin, wrapper } = item;
    return (await runWrapper(
      item.build,
      "agent.start",
      async (next) => {
        let below: Start = {};
        const value = (await wrapper(
          async (...args) => (below = (await next(...args)) as Start),
        )(input)) as Start;
        if (!Value.Check(start, value))
          throw new Error("Return an object with optional text and env.");
        if (value.env !== undefined) {
          for (const [key, valueOfKey] of Object.entries(value.env))
            if (valueOfKey !== below.env?.[key]) owners.set(key, plugin);
        }
        return value;
      },
      ([given]) => layer(at - 1, given),
      [input],
    )) as Start;
  };

  const {
    text,
    env,
    sources = [],
    changes = [],
  } = await layer(list.length - 1, { ...agent, run, messages });
  return {
    text,
    sources,
    changes: [
      ...changes,
      ...Object.entries(env ?? {}).map(([key, value]) => ({
        hook: "plugin:" + owners.get(key),
        label: owners.get(key)!,
        env: { [key]: value },
      })),
    ],
  };
}
const request = point("agent.request", () => undefined, {
  schema: T.Script({ messages }, "undefined | {messages:messages}"),
});
const finish = point("agent.finish", () => undefined, {
  schema: T.Script(
    { userInput },
    `undefined | {kind:"continue", continue:userInput}
    | {kind:"tasks", tasks:{task:{definition:{name:string}}}[]}`,
  ),
});
const compact = point("agent.compact", () => undefined, {
  schema: T.Script(
    'undefined | {kind:"decline"} | {kind:"summary", summary:string}',
  ),
});
const decision = T.Script(
  { changes, result },
  "undefined | {arguments?:{}, block?:string, changes?:changes, result?:result}",
);
type Tool = ReturnType<typeof point<"tool.call">>;
type Decision = Awaited<ReturnType<Tool>>;
const environmentOf = (args: Record<string, unknown>, fallback: string) =>
  [args.environment, args.fromEnvironment, args.toEnvironment].find(
    (label): label is string => typeof label === "string",
  ) ?? fallback;

// Each wrapper sees the call it was given, then the call returned by next.
const tool: Tool = async (call, agent) => {
  const list = wrappers("tool.call");
  const layer = async (
    index: number,
    input: typeof call,
    owner: AgentEvent,
  ): Promise<Decision> => {
    const item = list[index];
    if (!item) return;
    const { wrapper } = item;
    let args = input.arguments;
    const where = () => environmentOf(args, agent.environmentName);
    const event = {
      ...owner,
      get environmentName() {
        return where();
      },
      scope: (label = where()) => agent.scope(label),
    };
    return runWrapper(
      item.build,
      "tool.call",
      (next) => wrapper(next)(input, event),
      async (given) => {
        const call = given[0] as typeof input;
        const below = await layer(index - 1, call, given[1] as AgentEvent);
        args = below?.arguments ?? call.arguments;
        return below;
      },
      [input, event],
      { schema: decision },
    ) as Promise<Decision>;
  };
  return layer(list.length - 1, call, agent);
};
export function pluginEvents(
  agent: Agent,
  scope: WorkScope,
  conversation: (id: Conversation["id"]) => Promise<Conversation>,
  docToken: ConversationDocToken<{
    vars: Record<string, HookVariable>;
    machines?: Record<string, Record<string, HookVariable>>;
  }>,
  sources: () => Promise<Set<string>>,
) {
  // Pi passes the original model call to afterTool, not the arguments it ran.
  const decisions = new Map<string, NonNullable<Decision>>();
  const starts = new Map<string, { run: string; text?: string; at?: number }>();
  const at = (api: HookApi, ctx: Context) => {
    const label = agent.environment(agent.id);
    const conversation = String(api.conversationId);
    const key = async () => {
      const run = (await api.snapshot(LiveDoc, api.conversationId, ctx))?.run;
      return {
        conversation,
        run: run
          ? `${run.inputs[0] ?? `entry ${run.first ?? run.taskId}`}`
          : `task ${api.taskId}`,
        input: run?.first,
      };
    };
    return {
      ...agent,
      root: agent.id,
      task: String(api.taskId),
      environmentName: label,
      scope: (where = label) => scope(where),
      key,
      id: agent.agentOf(api.conversationId),
      signal: ctx.abortSignal ?? new AbortController().signal,
    };
  };
  const commit = async (
    api: HookApi,
    ctx: Context,
    label: string,
    changes: VariableChange[],
    entry?: { text: string; hooks: string[]; input?: string },
  ) => {
    if (!entry && !changes.length) return;
    const live = changes.length ? await sources() : new Set<string>();
    await (
      await conversation(api.conversationId)
    ).commit(async (tx) => {
      if (changes.length) {
        const doc = await tx.doc(docToken, api.conversationId);
        const next = changedHookEnvironment(
          label === "local" ? doc.vars : (doc.machines?.[label] ?? {}),
          changes,
          live,
        );
        if (label === "local") doc.vars = next;
        else doc.machines = { ...doc.machines, [label]: next };
      }
      if (entry)
        await tx.appendEntry(api.conversationId, {
          kind: "recurse.hook-context",
          data: {
            ...entry,
            ...(changes.length && {
              env: shownEnvironment(changes),
            }),
          },
        });
    }, ctx);
  };
  return {
    compact: {
      name: "recurse-events-compact",
      hooks: [
        hook(CompactionTask, {
          beforeCompact: (input, api, ctx) => compact(input, at(api, ctx)),
        }),
      ],
    },
    main: {
      name: "recurse-events",
      hooks: [
        hook(GenerationTask, {
          beforeRequest: async (input, api, ctx) => {
            const event = at(api, ctx);
            const { conversation, run, input: first } = await event.key();
            const { messages } = input;
            let start = starts.get(conversation);
            if (start?.run !== run) {
              let index = messages.length;
              while (
                index &&
                ["system", "user"].includes(messages[index - 1]!.role)
              )
                index--;
              const inputs = messages.slice(index);
              const { text, changes, sources } = await pluginStart(
                event,
                run,
                inputs,
              );
              if (event.signal.aborted) return;
              start = {
                run,
                text,
                at: inputs.find((m) => m.role === "user")?.timestamp,
              };
              starts.set(conversation, start);
              if (text || changes.length)
                await commit(api, ctx, event.environmentName, changes, {
                  text: text ?? "",
                  hooks: sources,
                  ...(first !== undefined && { input: String(first) }),
                });
            }
            const index = start.text
              ? messages.findIndex(
                  (m) => m.role === "user" && m.timestamp === start.at,
                )
              : -1;
            if (index < 0) return request(input, event);
            const started = [...messages];
            started.splice(index, 0, {
              role: "user",
              content: start.text!,
              timestamp: start.at!,
            });
            return (
              (await request({ messages: started }, event)) ?? {
                messages: started,
              }
            );
          },
          onYield: (answer, api, ctx) => finish(answer, at(api, ctx)),
        }),

        hook(ToolTask, {
          beforeTool: async (call, api, ctx) => {
            const changed = await tool(call, at(api, ctx));
            if (!changed) return;
            if (changed.result || changed.arguments)
              decisions.set(String(api.taskId), changed);
            if (changed.result) return { block: "Answered" };
            return { block: changed.block, arguments: changed.arguments };
          },
          afterTool: async (call, result, api, ctx) => {
            const before = decisions.get(String(api.taskId));
            decisions.delete(String(api.taskId));
            const event = at(api, ctx);
            const args = before?.arguments ?? call.arguments;
            const changed = await tool(
              { ...call, arguments: args, result: before?.result ?? result },
              event,
            );
            if (changed?.changes?.length)
              await commit(
                api,
                ctx,
                environmentOf(args, event.environmentName),
                changed.changes,
              );
            return changed?.result ?? before?.result;
          },
        }),
      ],
    },
  };
}
