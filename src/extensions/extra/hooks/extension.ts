// tool_call/tool_result on ToolTask (codemode's nested calls too) before safety
// review; before_agent_start, context and agent_before_settle on
// GenerationTask, session_before_compact on CompactionTask (agent_settled in
// host/follow.ts). Each stops with the Durable task; run-start text is kept.
import type {
  CompactionTask,
  Conversation,
  ConversationDocToken,
  defineExtension,
  GenerationTask,
  hook,
  HookApi,
  JsonObject,
  LiveDoc,
  ToolExecutionResult,
  ToolTask,
} from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import type { HookScope, Hooks } from "./hooks";
import type { HookEnvironmentChange, HookVariable } from "./environment";

type Durable = {
  defineExtension: typeof defineExtension;
  hook: typeof hook;
  GenerationTask: typeof GenerationTask;
  ToolTask: typeof ToolTask;
  CompactionTask: typeof CompactionTask;
  LiveDoc: typeof LiveDoc;
  HookEnvironmentDoc: ConversationDocToken<{
    vars: Record<string, HookVariable>;
    machines?: Record<string, Record<string, HookVariable>>;
  }>;
};

const LOCAL_ENVIRONMENT = "local";

const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** How many tool tasks may hold `tool_call` notes and arguments for later. */
const MAX_PENDING = 1024;

/** The entry that records the run-start text hooks added to a request. */
const HOOK_CONTEXT_ENTRY = "recurse.hook-context";

/** What the thread shows of hook env changes: one row per name. */
const shownEnvironment = (changes: HookEnvironmentChange[]) =>
  changes.flatMap(({ label, env }) =>
    Object.entries(env).map(([name, value]) => ({ name, value, hook: label })),
  );

/** `rt` is the Durable API, passed in so this module stays light to import. */
export function hooksExtension(
  rt: Durable,
  hooks: Hooks,
  cid: string,
  scope: HookScope,
  conversation: (id: Conversation["id"]) => Promise<Conversation>,
  current: () => string,
) {
  // A tool call's hooks run on the environment the call was pinned to; a copy's
  // on its source environment (its target when only that is named). Hooks see
  // these arguments as named since the rename (environment, not environment).
  const environmentOf = (args: Record<string, unknown>) =>
    [args.environment, args.fromEnvironment, args.toEnvironment].find(
      (label): label is string => typeof label === "string",
    ) ?? current();
  const at = (label: string) => () => scope(label);
  // Committed in the Durable task that ran the hooks, so a replay re-applies
  // it; kept for the environment the hooks ran on.
  const commitEnvironment = async (
    tx: Parameters<Parameters<Conversation["commit"]>[0]>[0],
    id: Conversation["id"],
    changes: HookEnvironmentChange[],
    label: string,
  ) => {
    const doc = await tx.doc(rt.HookEnvironmentDoc, id);
    if (label === LOCAL_ENVIRONMENT)
      doc.vars = await hooks.changedEnvironment(cid, doc.vars, changes);
    else
      doc.machines = {
        ...doc.machines,
        [label]: await hooks.changedEnvironment(
          cid,
          doc.machines?.[label] ?? {},
          changes,
        ),
      };
  };
  const pending = new Map<string, { notes: string[]; input?: JsonObject }>();
  // The run a request belongs to: the input that started it, which every
  // generation it hands over to keeps.
  const request = async (api: HookApi, context: Context) => {
    const run = (await api.snapshot(rt.LiveDoc, api.conversationId, context))
      ?.run;
    return {
      conversation: String(api.conversationId),
      run: run
        ? `${run.inputs[0] ?? `entry ${run.first ?? run.taskId}`}`
        : `task ${api.taskId}`,
      signal: context.abortSignal,
      input: run?.first,
    };
  };
  return rt.defineExtension({
    name: "recurse-hooks",
    hooks: [
      rt.hook(rt.GenerationTask, {
        beforeRequest: async ({ messages }, api, context) => {
          const { input, ...key } = await request(api, context);
          const label = current();
          const {
            messages: changed,
            added,
            env = [],
          } = await hooks.beforeRequest(cid, at(label), { ...key, messages });
          // Recorded for the thread only; the model never sees this entry.
          if (added || env.length)
            await (
              await conversation(api.conversationId)
            ).commit(async (tx) => {
              if (env.length)
                await commitEnvironment(tx, api.conversationId, env, label);
              await tx.appendEntry(api.conversationId, {
                kind: HOOK_CONTEXT_ENTRY,
                data: {
                  ...(added ?? { text: "", hooks: [] }),
                  ...(env.length && { env: shownEnvironment(env) }),
                  ...(input !== undefined && { input: String(input) }),
                },
              });
            }, context);
          return changed && { messages: changed as Message[] };
        },
        onYield: async (answer, api, context) => {
          const text = await hooks.beforeSettle(cid, at(current()), {
            ...(await request(api, context)),
            answer: (Array.isArray(answer.content) ? answer.content : [])
              .flatMap((part) => (part.type === "text" ? [part.text] : []))
              .join("\n"),
          });
          // The `origin` field marks the part for the thread, which shows it
          // as a platform notice; providers send only its text.
          return text === undefined
            ? undefined
            : {
                kind: "continue",
                continue: [{ type: "text", text, origin: "hook" } as const],
              };
        },
      }),
      rt.hook(rt.ToolTask, {
        beforeTool: async (call, api, context) => {
          const { input, block, notes } = await hooks.toolCall(
            cid,
            at(environmentOf(call.arguments)),
            call,
            () => request(api, context),
            context.abortSignal,
          );
          const ran = block === undefined ? (input as JsonObject) : undefined;
          if (notes.length || ran) {
            if (pending.size >= MAX_PENDING)
              pending.delete(pending.keys().next().value!);
            pending.set(String(api.taskId), { notes, input: ran });
          }
          if (block !== undefined) return { block };
          return ran && { arguments: ran };
        },
        afterTool: async (call, result, api, context) => {
          const { notes: before = [], input } =
            pending.get(String(api.taskId)) ?? {};
          pending.delete(String(api.taskId));
          const label = environmentOf(call.arguments);
          const after = await hooks.toolResult(
            cid,
            at(label),
            call,
            {
              content: result.output ?? [],
              details: result.details,
              isError: result.isError === true,
            },
            () => request(api, context),
            context.abortSignal,
          );
          if (after.env.length)
            await (
              await conversation(api.conversationId)
            ).commit(
              (tx) =>
                commitEnvironment(tx, api.conversationId, after.env, label),
              context,
            );
          const env = after.env.length
            ? shownEnvironment(after.env)
            : undefined;
          const notes = [...before, ...after.notes];
          if (!after.result && !notes.length && !input) return undefined;
          const details = after.result ? after.result.details : result.details;
          const output = [
            ...((after.result?.content ?? result.output ?? []) as NonNullable<
              ToolExecutionResult["output"]
            >),
            ...(notes.length
              ? [{ type: "text" as const, text: notes.join("\n") }]
              : []),
          ];
          // The arguments a hook changed go in the details, which the UI
          // shows and the model never sees; every Recurse tool's details are
          // an object or absent, so other details are kept as they are.
          return {
            ...result,
            output,
            ...((after.result || input) && {
              details: ((input || env) &&
              (details === undefined || object(details))
                ? {
                    ...details,
                    ...(input && { recurseHookArguments: input }),
                    ...(env && { recurseHookEnvironment: env }),
                  }
                : details) as ToolExecutionResult["details"],
            }),
            ...(after.result && { isError: after.result.isError }),
          };
        },
      }),
    ],
  });
}

/** `session_before_compact`, installed ahead of Recurse's own summarizer so a
 * hook's cancel or summary wins. */
export function hooksCompactionExtension(
  rt: Durable,
  hooks: Hooks,
  cid: string,
  scope: HookScope,
) {
  return rt.defineExtension({
    name: "recurse-hooks-compaction",
    hooks: [
      rt.hook(rt.CompactionTask, {
        beforeCompact: (
          { reason, entries, messages, firstKept, instructions },
          _api,
          context,
        ) =>
          hooks.beforeCompact(
            cid,
            scope,
            {
              reason,
              preparation: { entries, messages, firstKept },
              customInstructions: instructions,
            },
            context.abortSignal,
          ),
      }),
    ],
  });
}
