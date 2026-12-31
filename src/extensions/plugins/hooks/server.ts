// A wrapper for each event. Look up files at the event, not at installation.
import { join } from "node:path";
import type {
  JsonObject,
  ToolExecutionResult,
} from "@earendil-works/pi-durable";
import type { Message } from "@earendil-works/pi-ai";
import type { PluginServer, AgentEvent } from "recurse/plugin";
import { shownEnvironment } from "recurse/plugin";
import { escapeOriginMarkers, escapeReminderMarkers } from "recurse/utils";
import { registerHooksRoutes } from "./routes";
import { Hooks } from "./hooks";
import { hooks as contract } from "./contract";

const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const MAX_PENDING = 1024;
export default function (plugin: PluginServer) {
  const {
    wrap,
    provide,
    on,
    connection,
    mutate,
    agentDir,
    instanceDir,
    activity,
    log,
    environmentSources,
  } = plugin;
  const hooks = new Hooks({
    dir: join(agentDir, "hooks"),
    agentsDir: join(instanceDir, "hooks", "agents"),
    signal: plugin.signal,
    environment: async () => (await connection("local"))!.connection,
    activity,
    log,
    quote: escapeOriginMarkers,
  });
  registerHooksRoutes(plugin, hooks);
  provide(contract, {
    list: async () => ({ files: await hooks.list() }),
    listFor: async ({ agent }) => ({ files: await hooks.listFor(agent) }),
    read: async ({ name }) => {
      const file = (await hooks.list()).find((file) => file.name === name);
      if (!file)
        throw Object.assign(new Error("No such hook."), { status: 404 });
      return file;
    },
    write: async ({ name, source }) => {
      await mutate(() => hooks.save(name, source));
      return {};
    },
    delete: async ({ name }) => {
      await mutate(() => hooks.remove(name));
      return {};
    },
  });
  environmentSources(async (id) =>
    (await hooks.files(id)).map((file) => file.path),
  );
  on("agent.finished", (end, { root, scope, waitUntil }) =>
    hooks.settled(root, scope, end, waitUntil),
  );

  const sections = new WeakMap<object, Promise<string>>();
  wrap(
    "agent.prompt",
    (next) => (agent) =>
      next(agent).map((section) =>
        section.key !== "recurse_hooks"
          ? section
          : {
              ...section,
              render: async () => {
                let files = sections.get(agent);
                if (!files)
                  sections.set(agent, (files = hooks.section(agent.id)));
                return escapeReminderMarkers(await files) || undefined;
              },
            },
      ),
  );
  const files = new WeakMap<AgentEvent["key"], ReturnType<Hooks["files"]>>();
  wrap("agent.start", (next) => async (agent) => {
    const found = hooks.files(agent.root);
    files.set(agent.key, found);
    const list = await found;
    if (!list.length) return next(agent);
    const input = runInput(agent.messages);
    if (!input) return next(agent);
    const start = await hooks.beforeAgentStart(
      agent.root,
      agent.scope,
      list,
      input,
      { ...(await agent.key()), signal: agent.signal },
    );
    const below = await next(agent);
    return {
      ...below,
      text: [start.text, below.text].filter(Boolean).join("\n"),
      sources: [...start.hooks, ...(below.sources ?? [])],
      changes: [...start.env, ...(below.changes ?? [])],
    };
  });
  wrap("agent.request", (next) => async (input, agent) => {
    const below = await next(input, agent);
    const list = await (files.get(agent.key) ?? hooks.files(agent.root));
    if (!list.length) return below;
    const changed = await hooks.context(
      agent.root,
      agent.scope,
      list,
      below?.messages ?? input.messages,
      { ...(await agent.key()), signal: agent.signal },
    );
    return changed ? { ...below, messages: changed as Message[] } : below;
  });
  wrap("agent.finish", (next) => async (answer, agent) => {
    const below = await next(answer, agent);
    if (below) return below;
    const text = await hooks.beforeSettle(agent.root, agent.scope, {
      ...(await agent.key()),
      signal: agent.signal,
      answer: (Array.isArray(answer.content) ? answer.content : [])
        .flatMap((part) => (part.type === "text" ? [part.text] : []))
        .join("\n"),
    });
    return text === undefined
      ? undefined
      : {
          kind: "continue",
          continue: [{ type: "text", text, origin: "hook" } as const],
        };
  });
  wrap("agent.compact", (next) => async (input, agent) => {
    const below = await next(input, agent);
    if (below) return below;
    const { reason, entries, messages, firstKept, instructions } = input;
    return hooks.beforeCompact(
      agent.root,
      agent.scope,
      {
        reason,
        preparation: { entries, messages, firstKept },
        customInstructions: instructions,
      },
      agent.signal,
    );
  });
  const pending = new Map<
    string,
    { notes: string[]; input?: JsonObject; original: Record<string, unknown> }
  >();
  wrap("tool.call", (next) => async (call, agent) => {
    const below = await next(call, agent);
    const { root: cid, key, signal } = agent;
    const id = cid + "\0" + agent.task;
    const { scope } = agent;
    if (!call.result) {
      if (below?.block || below?.result) return below;
      const original = below?.arguments ?? call.arguments;
      const { input, block, notes } = await hooks.toolCall(
        cid,
        scope,
        { ...call, arguments: original },
        key,
        signal,
      );
      const ran = block === undefined ? (input as JsonObject) : undefined;
      if (pending.size >= MAX_PENDING)
        pending.delete(pending.keys().next().value!);
      pending.set(id, { notes, input: ran, original });
      if (block !== undefined) return { block };
      return ran ? { arguments: ran } : below;
    }
    const { notes: before = [], input, original } = pending.get(id) ?? {};
    pending.delete(id);
    const result = below?.result ?? call.result;
    const after = await hooks.toolResult(
      cid,
      scope,
      original ? { ...call, arguments: original } : call,
      {
        content: result.output ?? [],
        details: result.details,
        isError: result.isError === true,
      },
      key,
      signal,
    );
    const env = after.env.length ? shownEnvironment(after.env) : undefined;
    const notes = [...before, ...after.notes];
    if (!after.result && !notes.length && !input) return below;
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
      changes: [...(below?.changes ?? []), ...after.env],
      result: {
        ...result,
        output,
        ...((after.result || input) && {
          details: ((input || env) && (details === undefined || object(details))
            ? {
                ...details,
                ...(input && { recurseHookArguments: input }),
                ...(env && { recurseHookEnvironment: env }),
              }
            : details) as ToolExecutionResult["details"],
        }),
        ...(after.result && { isError: after.result.isError }),
      },
    };
  });
}
/** The input that started a run: the user messages at the end of its first
 * request, as text and images; undefined when it ends otherwise. */
function runInput(messages: readonly unknown[]) {
  const users = messages.filter(object).filter((m) => m.role === "user");
  if (!users.length) return undefined;
  const parts = users.flatMap((message) =>
    typeof message.content === "string"
      ? [{ type: "text", text: message.content }]
      : Array.isArray(message.content)
        ? message.content.filter(object)
        : [],
  );
  return {
    prompt: parts
      .filter((part) => part.type === "text")
      .map((part) => String(part.text))
      .join("\n\n"),
    images: parts.filter((part) => part.type === "image"),
  };
}
