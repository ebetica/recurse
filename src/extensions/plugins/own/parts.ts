// Keep the Pi extension responsible for every tool and section. A changed
// copy stays in the original extension, even when execution is wrapped.
import { AsyncLocalStorage } from "node:async_hooks";
import {
  createRegistry,
  type Registry,
  type AnyTask,
  type PhaseHandler,
  type Extension,
} from "@earendil-works/pi-durable";
import { withAbortSignal } from "@earendil-works/chord/context";
import { abortable, anyAbortSignal } from "../../../utils";
import { compile } from "@earendil-works/pi-schema";
import { runWrapper } from "../../../shared/extension_points";
import type { Agent, OpenAgent } from "../../../plugin";
import { Type as T } from "typebox";
import { Value } from "typebox/value";
import { park, result } from "./results";
import type { Loaded } from "./load";
import type { PluginGuard } from "./guard";

// A second host (e.g. a promotion target) must not replace the first host's request wrappers.
function layers(plugins: Map<string, Loaded>, name: string) {
  return [...plugins].flatMap(([plugin, { stop: build, wraps }]) =>
    wraps.flatMap((registration) =>
      registration[0] === name
        ? [{ plugin, wrapper: registration[1], build, registration }]
        : [],
    ),
  );
}

export function hostLayers(plugins: Map<string, Loaded>) {
  return new Map(
    [
      "model.request",
      "model.compact",
      "provider.status",
      "environments",
      "environment.exists",
      "environment.place",
    ].map((name) => [name, layers(plugins, name)]),
  );
}

const TYPE = {
  enum: ["array", "boolean", "integer", "null", "number", "object", "string"],
};
// Pi compiles unknown types and malformed property lists without throwing.
const SCHEMA = { $ref: "#" };
const FIELDS = { type: "object", additionalProperties: SCHEMA };
const LIST = { type: "array", items: SCHEMA };
const PARAMETERS = compile({
  type: ["object", "boolean"],
  properties: {
    type: { anyOf: [TYPE, { type: "array", minItems: 1, items: TYPE }] },
    properties: FIELDS,
    $defs: FIELDS,
    items: { anyOf: [SCHEMA, LIST] },
    additionalProperties: SCHEMA,
    anyOf: LIST,
    oneOf: LIST,
    allOf: LIST,
    required: { type: "array", items: { type: "string" } },
  },
});

const text = (error: unknown) =>
  error instanceof Error ? error.message : String(error);
/** What Pi needs of a tool or section. It takes one without, and fails later. */
const NEEDS = {
  execute: ["name", "description", "parameters", "execute"],
  render: ["key", "render"],
};

function checkPart(
  where: string | null,
  from: Record<string, unknown> | undefined,
  key: keyof typeof NEEDS,
) {
  const lacks = NEEDS[key].find(
    (field) =>
      !from?.[field] ||
      (field === "description" && typeof from[field] !== "string"),
  );
  if (lacks)
    throw new Error(
      `${where ?? "What it returned"} has no ${lacks}. It needs ${NEEDS[key].join(", ")}, and can't be a promise.`,
    );
  if (!from || typeof from[key] !== "function")
    throw new Error(`${where ?? "What it returned"} needs a ${key} function.`);
  if (key === "execute") {
    if (
      typeof from.name !== "string" ||
      !/^[a-zA-Z0-9_-]{1,64}$/.test(from.name)
    )
      throw new Error(
        `${where ?? "Tool"} needs a name of 1–64 letters, digits, underscores or dashes.`,
      );
    const schema = from.parameters as Record<string, unknown>;
    if (schema.type !== "object")
      throw new Error(
        `Tool ${from.name} needs an object schema for its parameters.`,
      );
    try {
      const issue = PARAMETERS.errors(schema)[0];
      if (issue) throw new Error(`${issue.path}: ${issue.message}`);
      compile(schema);
    } catch (error) {
      throw new Error(
        `Tool ${from.name} has invalid parameters: ${text(error)}`,
      );
    }
  }
}

type Run = (...args: unknown[]) => unknown;
type Item = {
  name?: unknown;
  key?: unknown;
  execute?: unknown;
  render?: unknown;
};
type Key = keyof typeof NEEDS;
const label = (item: Item, key: Key) =>
  key === "execute" ? `Tool ${item.name}` : `Prompt section ${item.key}`;
const id = (item: Item, key: Key) =>
  String(key === "execute" ? item.name : item.key);
function normalize(value: unknown) {
  if (typeof value === "string")
    return { output: [{ type: "text", text: value }] };
  if (value && typeof value === "object") {
    if (Value.Check(park, value)) return value;
    if (
      ("output" in value && Array.isArray(value.output)) ||
      (!Array.isArray(value) &&
        Object.keys(value).every((key) =>
          Object.hasOwn(result.properties, key),
        ))
    ) {
      if (!Value.Check(result, value))
        throw new Error("Expected text or images in tool output.");
      return value;
    }
    return { output: [{ type: "text", text: JSON.stringify(value) }] };
  }
  throw new Error("Expected text or a tool result.");
}
export async function openParts(
  plugins: Map<string, Loaded>,
  agent: OpenAgent,
) {
  let open = async (_agent: unknown): Promise<void> => {};
  for (const plugin of plugins.values()) {
    for (const [part, wrapper] of plugin.wraps) {
      if (part !== "agent.open") continue;
      const next = open;
      open = async (input) => {
        await runWrapper(
          plugin.stop,
          part,
          (below) => wrapper(below)(input),
          ([given]) => next(given),
          [input],
          { promise: true, schema: T.Undefined() },
        );
      };
    }
  }
  await open(agent);
}

export function agentParts(
  name: string,
  loaded: Loaded,
  values: Agent,
  extensions: Extension[],
  guard: PluginGuard,
  trial = false,
) {
  const extension = loaded.source ? `recurse-${name}` : `plugin-${name}`;
  let placed: Extension = { name: extension };
  for (const [part, wrapper] of loaded.wraps) {
    if (part !== "agent.tools" && part !== "agent.prompt") continue;
    const tools = part === "agent.tools";
    const field = tools ? "tools" : "sections";
    const key = tools ? "execute" : "render";
    const originals = new Map<string, Item>();
    for (const ext of [...extensions, placed])
      if (ext.name !== "recurse-side-conversation")
        for (const entry of ext[field] ?? [])
          originals.set(id(entry, key), entry);
    const current = new AsyncLocalStorage<{ item: Item; next: Run }>();
    const copies = new Map<Item, Item>();
    const below = [...originals.values()].map((item) => {
      const copy = {
        ...item,
        [key]: (...args: unknown[]) => {
          const call = current.getStore();
          return call?.item === item
            ? call.next(...args)
            : (item[key] as Run).apply(item, args);
        },
      };
      copies.set(copy, item);
      return copy;
    });
    try {
      let output: unknown;
      try {
        output = guard.during(name, () => wrapper(() => below)(values));
      } catch (error) {
        if (trial) continue;
        throw error;
      }
      if (output instanceof Promise) void output.catch(() => {});
      if (!Array.isArray(output))
        throw new Error("It must return a list, not a promise.");
      const replacements = new Map<string, Item>();
      const additions: Item[] = [];

      for (const item of output as Item[]) {
        if (!item) throw new Error("What it returned has no name");
        const target = id(item, key);

        const original = originals.get(target);
        if (copies.has(item)) {
          replacements.set(target, copies.get(item)!);
          continue;
        }
        const where = label(item, key);
        checkPart(where, item, key);
        const run = item[key] as Run;
        const invoke = (...args: unknown[]) => {
          const result = run.apply(item, args);
          return !tools ? result : Promise.resolve(result).then(normalize);
        };
        const execute = (...args: unknown[]) => {
          if (
            original &&
            !output.some((entry) => copies.get(entry) === original)
          )
            return runWrapper(
              loaded.stop,
              where,
              (next) =>
                current.run({ item: original, next }, () => invoke(...args)),
              (given) => (original[key] as Run).apply(original, given),
              args,
              tools
                ? undefined
                : { schema: T.Union([T.Undefined(), T.String()]) },
            );
          loaded.stop.signal.throwIfAborted();
          const result = guard.during(name, () => invoke(...args));
          return result instanceof Promise ? loaded.stop.wait(result) : result;
        };
        const changed = { ...item, [key]: execute };
        if (original && output.some((entry) => copies.get(entry) === original))
          additions.push(changed);
        else replacements.set(target, changed);
      }
      const changed = extensions.map((ext) => {
        if (!ext[field]?.length || ext.name === "recurse-side-conversation")
          return ext;
        const entries = ext[field]!.flatMap((item) => {
          const name = id(item, key);
          if (originals.get(name) !== item)
            return replacements.has(name) ? [item] : [];
          const replacement = replacements.get(name);
          replacements.delete(name);
          return replacement ? [replacement] : [];
        });
        return { ...ext, [field]: entries };
      });
      const next = {
        ...placed,
        [field]: [...replacements.values(), ...additions],
      };
      createRegistry().install(next);
      extensions.splice(0, extensions.length, ...changed);
      placed = next;
    } catch (error) {
      if (trial) throw new Error(`server.ts: ${text(error)}`);
      loaded.stop.fail(part, error);
    }
  }
  return placed;
}

/** Pi would otherwise apply the core's description, environment and execution wrappers last. */
function composeTools(extensions: Extension[]) {
  const wraps = extensions.flatMap(
    (ext) => ext.wraps?.filter((w) => w.kind === "tool") ?? [],
  );
  const compose = (ext: Extension): Extension => ({
    ...ext,
    wraps: ext.wraps?.filter((w) => w.kind !== "tool"),
    tools: ext.tools?.map((tool) =>
      wraps.reduce(
        (current, w) => (w.tool === current.name ? w.wrap(current) : current),
        tool,
      ),
    ),
  });
  // Forks and promotion identify the side extension by object identity.
  for (const [i, ext] of extensions.entries())
    if (ext.name !== "recurse-side-conversation") extensions[i] = compose(ext);
  return compose;
}

const questions = new WeakMap<
  AnyTask,
  NonNullable<Loaded["tasks"][number][1]>
>();
export function taskQuestions(task?: AnyTask) {
  return task && questions.get(task);
}

type Phase = PhaseHandler<unknown, unknown, unknown, unknown, object>;
/** A registry change does not interrupt a running Pi phase. Throwing would fault
 * the stored task, so sleep at its latest checkpoint instead. */
function boundTask({ definition }: AnyTask, stop: AbortSignal): AnyTask {
  const phases: Record<string, Phase> = {};
  for (const [name, run] of Object.entries(definition.phases)) {
    phases[name] = async (task, runtime, context) => {
      const signal = anyAbortSignal([stop, runtime.signal]);
      const scoped: typeof runtime = Object.create(runtime, {
        signal: { value: signal },
      });
      scoped.commit = (change, ctx, options) =>
        runtime.commit(
          async (tx, current) => {
            signal.throwIfAborted();
            return abortable(Promise.resolve(change(tx, current)), signal);
          },
          ctx,
          options,
        );
      scoped.memo = new Proxy(runtime.memo, {
        async apply(memo, owner, args) {
          signal.throwIfAborted();
          args[args.length - 1] = withAbortSignal(signal, args.at(-1));
          return Reflect.apply(memo, owner, args);
        },
      });
      scoped.sleepUntil = (until, checkpoint, ctx) =>
        scoped.commit(() => ({ status: "sleeping", until, checkpoint }), ctx);
      try {
        signal.throwIfAborted();
        await abortable(
          (run as Phase)(task, scoped, withAbortSignal(signal, context)),
          signal,
        );
      } catch (error) {
        if (!stop.aborted || runtime.signal.aborted) throw error;
        await runtime.commit(
          (_tx, current) => ({
            status: "sleeping",
            until: runtime.now(),
            checkpoint: current.state.checkpoint,
          }),
          context,
        );
      }
    };
  }
  return { definition: { ...definition, phases } };
}

export function wrappedSnapshot(
  snapshot: ReturnType<Registry["snapshot"]>,
  order: string[],
  loaded: Map<string, Loaded>,
  values: Agent,
  guard: PluginGuard,
  enabled: (extension: string) => boolean,
  permitted: (ext: Extension) => Extension,
) {
  const registry = createRegistry();
  const all = [...snapshot.installed()];
  const inventory = createRegistry();
  for (const ext of all) inventory.install(ext);
  const extensions = all.filter((ext) => enabled(ext.name)).map(permitted);
  const compose = composeTools(extensions);
  // Keep plain grep and find just before Fast search, even when it is off.
  let at = extensions.findIndex((ext) => ext.name === "recurse-basic-search");
  if (at < 0) at = extensions.length;
  const place = (parts: Extension) => {
    inventory.install(parts);
    const added = permitted(parts);
    extensions.splice(at++, 0, added);
    if (!added.tools?.length) return;
    const names = new Set(added.tools.map((tool) => tool.name));
    for (let i = at; i < extensions.length; i++) {
      const ext = extensions[i]!;
      if (ext.name === "recurse-side-conversation") continue;
      const tools = ext.tools?.filter((tool) => !names.has(tool.name));
      if (tools?.length !== ext.tools?.length)
        extensions[i] = { ...ext, tools };
    }
  };
  for (const name of order) {
    if (name === "search" && at < extensions.length) at++;
    const plugin = loaded.get(name);
    if (
      !plugin ||
      plugin.stop.skipped ||
      !plugin.wraps.some(
        ([part]) => part === "agent.tools" || part === "agent.prompt",
      )
    )
      continue;
    place(compose(agentParts(name, plugin, values, extensions, guard)));
  }
  for (const ext of extensions) registry.install(ext);
  for (const [name, plugin] of loaded) {
    if (!plugin.tasks.length) continue;
    try {
      registry.install({
        name: `tasks-${name}`,
        tasks: guard.during(name, () =>
          plugin.tasks.map(([make, asks]) => {
            const task = boundTask(make(values.id), plugin.stop.signal);
            if (asks)
              questions.set(task, {
                open(record) {
                  try {
                    return guard.during(name, () => asks.open(record));
                  } catch (error) {
                    plugin.stop.fail("task.open", error);
                    return undefined;
                  }
                },
                answer: (...args) => plugin.stop.invoke(asks.answer, ...args),
              });
            return task;
          }),
        ),
      });
    } catch (error) {
      plugin.stop.fail("task", error);
    }
  }
  return { visible: registry.snapshot(), inventory: inventory.snapshot() };
}
