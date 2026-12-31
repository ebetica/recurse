// With more than one environment, tools take an optional `environment` argument and
// `copy` moves files between environments; the host installs this only then. Each
// agent has a current environment (chdir changes it) and a cwd per environment; the
// first use of a remote environment starts in the agent's folder there.
import { Type } from "typebox";
import { basename, dirname } from "node:path";
import { type Context, withAbortSignal } from "@earendil-works/chord/context";
import {
  defineDoc,
  defineExtension,
  defineTool,
  wrapTool,
  type ConversationId,
  type ToolExecutionResult,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import { getOrThrow, type ExecutionEnv } from "@earendil-works/pi-durable/env";

import { LOCAL_ENVIRONMENT } from "../../../shared/environment_label";

/** The agent's working directory on each remote environment it has used. */
export const EnvironmentsDoc = defineDoc<{ cwds: Record<string, string> }>({
  kind: "recurse.machines",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "current",
  initial: () => ({ cwds: {} }),
  checkpointWhen: () => false,
});

interface EnvironmentAccess {
  /** Every environment label, the local environment first. */
  labels(): string[];
  /** The conversation's current environment. */
  current(conversationId: ConversationId): string;
  /** An environment on `label`, in the conversation's directory there. */
  env(
    label: string,
    conversationId: ConversationId,
    context: Context,
  ): Promise<ExecutionEnv>;
  /** Make `label` the conversation's current environment. */
  select(conversationId: ConversationId, label: string): Promise<void>;
  /** Whether a local path holds the server's credentials (never copied). */
  credential(path: string): Promise<boolean>;
}

const ENVIRONMENT = Type.Optional(
  Type.String({
    description: "Environment label; default: your current environment.",
  }),
);
const CHUNK = 1024 * 1024;
const COPY_LIMIT = 1024 * CHUNK;
const GREP_LIMIT = 20;
const FIND_LIMIT = 30;
const MAX_LIMIT = 500;
const OUTPUT_BYTES = 50_000;
const LINE_CHARS = 500;
const ERROR_CHARS = 1_000;
const LISTED_ENTRIES = 20_000;

/** A whole number in [min, max], else `fallback`; NaN-safe. */
const clamp = (value: unknown, fallback: number, min: number, max: number) => {
  const n = Math.trunc(Number(value ?? fallback));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
};

type Args = Record<string, unknown>;
type Api = Parameters<ToolRegistration["execute"]>[1];

const text = (value: string): ToolExecutionResult => ({
  output: [{ type: "text", text: value }],
});

function withEnvironment(
  tool: ToolRegistration,
): ToolRegistration["parameters"] {
  const schema = tool.parameters as { properties?: Record<string, unknown> };
  return {
    ...schema,
    properties: { ...schema.properties, environment: ENVIRONMENT },
  } as ToolRegistration["parameters"];
}

const shellQuote = (value: string) => `'${value.replaceAll("'", `'"'"'`)}'`;

/** The system grep on `env`: smart-case, first matches; stops after `timeout` seconds. */
export async function plainGrep(
  env: ExecutionEnv,
  args: Args,
  context: Context,
  timeout?: number,
): Promise<ToolExecutionResult> {
  const pattern = String(args.pattern ?? "");
  const limit = clamp(args.limit, GREP_LIMIT, 1, MAX_LIMIT);
  const lower = pattern === pattern.toLowerCase();
  const flags = [
    "-rnIE",
    "--line-buffered",
    ...(args.caseSensitive === false ||
    (args.caseSensitive === undefined && lower)
      ? ["-i"]
      : []),
    ...(args.context === undefined
      ? []
      : [`-C${clamp(args.context, 0, 0, 20)}`]),
    "--exclude-dir=.git",
    "--exclude-dir=node_modules",
  ];
  let output = "";
  let errors = "";
  const full = new AbortController();
  const path = typeof args.path === "string" ? args.path : ".";
  const searched = await env.exec(
    `grep ${flags.join(" ")} -e ${shellQuote(pattern)} -- ${shellQuote(path)}`,
    {
      timeout,
      onOutput: (chunk, _context, info) => {
        if (info.stream === "stderr")
          errors = (errors + chunk).slice(0, ERROR_CHARS);
        else if (!full.signal.aborted) {
          output += chunk;
          if (
            output.length >= OUTPUT_BYTES ||
            output.split("\n").length > limit + 1
          )
            full.abort();
        }
      },
    },
    withAbortSignal(full.signal, context),
  );
  const stopped =
    !searched.ok && searched.error.code === "timeout"
      ? `Search stopped after ${timeout}s. Narrow the path, or use rg in bash.`
      : undefined;
  if (!stopped && (!full.signal.aborted || context.abortSignal?.aborted))
    getOrThrow(searched);
  const lines = output
    .slice(0, OUTPUT_BYTES)
    .split("\n")
    .filter(Boolean)
    .map((line) =>
      line.length > LINE_CHARS
        ? `${line.slice(0, LINE_CHARS)}… [line truncated]`
        : line,
    );
  if (!lines.length) {
    if (stopped) throw new Error(stopped);
    if (searched.ok && searched.value.exitCode > 1)
      throw new Error(errors.trim() || "grep failed");
    return text("No matches.");
  }
  const more =
    lines.length > limit || output.length >= OUTPUT_BYTES
      ? "\n(more matches; narrow the search)"
      : stopped
        ? `\n${stopped}`
        : "";
  return text(lines.slice(0, limit).join("\n") + more);
}

/** find on `env`: a glob (of file names if it has no `/`), or unordered terms, over listed paths. */
export async function plainFind(
  env: ExecutionEnv,
  args: Args,
  context: Context,
): Promise<ToolExecutionResult> {
  const pattern = String(args.pattern ?? "");
  const limit = clamp(args.limit, FIND_LIMIT, 1, MAX_LIMIT);
  const root = getOrThrow(
    await env.absolutePath(
      typeof args.path === "string" ? args.path : ".",
      context,
    ),
  );
  if (env.listFiles === undefined)
    throw new Error("This environment cannot list files; update it.");
  const listing = getOrThrow(
    await env.listFiles(
      root,
      { exclude: ["node_modules"], maxEntries: LISTED_ENTRIES },
      context,
    ),
  );
  const glob = /[*?[{]/u.test(pattern) ? new Bun.Glob(pattern) : null;
  const whole = pattern.includes("/");
  const terms = pattern.toLowerCase().split(/\s+/u).filter(Boolean);
  const found: string[] = [];
  for (const { path } of listing.entries) {
    if (
      glob
        ? glob.match(whole ? path : basename(path))
        : terms.every((term) => path.toLowerCase().includes(term))
    )
      found.push(path);
    if (found.length > limit) break;
  }
  const cut = listing.truncated
    ? "\n(listing stopped early; narrow the path)"
    : "";
  if (!found.length) return text(`No files found.${cut}`);
  return text(
    found.slice(0, limit).join("\n") +
      (found.length > limit ? "\n(more files; narrow the search)" : cut),
  );
}

export function environmentTools(access: EnvironmentAccess) {
  const label = (api: Api, value: unknown): string => {
    const known = access.labels();
    const current = access.current(api.conversationId);
    // A removed current environment still names itself, so the call fails there.
    if (value === undefined || value === current) return current;
    if (typeof value !== "string" || !known.includes(value))
      throw new Error(
        `Unknown environment ${String(value)}; environments: ${known.join(", ")}.`,
      );
    return value;
  };
  /** Run `inner` with the chosen environment's environment. */
  const onEnvironment =
    (
      inner: ToolRegistration,
      remote?: (
        env: ExecutionEnv,
        args: Args,
        context: Context,
      ) => Promise<ToolExecutionResult>,
    ): ToolRegistration["execute"] =>
    async (args, api, context) => {
      const { environment, ...rest } = args as Args;
      const target = label(api, environment);
      const search = target === LOCAL_ENVIRONMENT ? undefined : remote;
      if (target === access.current(api.conversationId) && !search)
        return inner.execute(rest, api, context);
      const env = await access.env(target, api.conversationId, context);
      return search
        ? search(env, rest, context)
        : inner.execute(rest, { ...api, env }, context);
    };
  const wrap = (name: string, remote?: Parameters<typeof onEnvironment>[1]) =>
    wrapTool({ name } as ToolRegistration, (inner) => ({
      ...inner,
      parameters: withEnvironment(inner),
      execute: onEnvironment(inner, remote),
    }));
  // The shells extension resolves where the command runs (its environmentFor).
  const bash = wrapTool({ name: "bash" } as ToolRegistration, (inner) => ({
    ...inner,
    parameters: withEnvironment(inner),
    execute: (args, api, context) => {
      const { environment, ...rest } = args as Args;
      // Resolve once, so the command runs where it was resolved.
      return inner.execute(
        { ...rest, environment: label(api, environment) },
        api,
        context,
      );
    },
  }));
  const chdir = wrapTool({ name: "chdir" } as ToolRegistration, (inner) => ({
    ...inner,
    description:
      "Change cwd for subsequent tools and turns; with environment, also the current environment.",
    parameters: withEnvironment(inner),
    async execute(args, api, context) {
      const { environment, ...rest } = args as Args;
      const target = label(api, environment);
      const env = await access.env(target, api.conversationId, context);
      if (target === LOCAL_ENVIRONMENT) {
        const result = await inner.execute(rest, { ...api, env }, context);
        await access.select(api.conversationId, target);
        return result;
      }
      const cwd = getOrThrow(
        await env.absolutePath(String(rest.directory), context),
      );
      if (getOrThrow(await env.fileInfo(cwd, context)).kind !== "directory")
        throw new Error("Not a directory");
      await api.commit(async (tx) => {
        (await tx.doc(EnvironmentsDoc, api.conversationId)).cwds[target] = cwd;
      }, context);
      await access.select(api.conversationId, target);
      return text(`Working directory on ${target} is now ${cwd}.`);
    },
  }));
  const copy = defineTool({
    name: "copy",
    description:
      "Copy a file, also between environments; creates parent directories and overwrites the target.",
    parameters: Type.Object({
      from: Type.String({ description: "Source path." }),
      to: Type.String({ description: "Target path." }),
      fromEnvironment: ENVIRONMENT,
      toEnvironment: ENVIRONMENT,
    }),
    executionMode: "sequential",
    async execute(args, api, context) {
      const source = label(api, args.fromEnvironment);
      const target = label(api, args.toEnvironment);
      const from = await access.env(source, api.conversationId, context);
      const to = await access.env(target, api.conversationId, context);
      const fromPath = getOrThrow(await from.absolutePath(args.from, context));
      const toPath = getOrThrow(await to.absolutePath(args.to, context));
      if (source === LOCAL_ENVIRONMENT && (await access.credential(fromPath)))
        throw new Error(
          `copy is refused: ${fromPath} holds the server's credentials.`,
        );
      const info = getOrThrow(await from.fileInfo(fromPath, context));
      if (info.kind !== "file")
        throw new Error(`copy is refused: ${fromPath} is not a regular file.`);
      if (info.size > COPY_LIMIT)
        throw new Error(
          `copy is refused: ${fromPath} is ${info.size} bytes; the limit is 1 GiB.`,
        );
      const reader = getOrThrow(
        await from.openBinaryReader(fromPath, undefined, context),
      );
      let size = 0;
      try {
        getOrThrow(
          await to.createDir(dirname(toPath), { recursive: true }, context),
        );
        getOrThrow(await to.writeFile(toPath, new Uint8Array(0), context));
        for (;;) {
          const bytes = getOrThrow(await reader.read(size, CHUNK, context));
          if (bytes.length === 0) break;
          getOrThrow(await to.appendFile(toPath, bytes, context));
          size += bytes.length;
          if (size > COPY_LIMIT)
            throw new Error(`copy stopped: ${fromPath} grew past 1 GiB.`);
        }
      } finally {
        await reader.close(context);
      }
      return text(
        `Copied ${size} bytes from ${source}:${fromPath} to ${target}:${toPath}.`,
      );
    },
  });
  return defineExtension({
    name: "recurse-places",
    tools: [copy],
    wraps: [
      wrap("read"),
      wrap("write"),
      wrap("edit"),
      wrap("grep", plainGrep),
      wrap("find", plainFind),
      bash,
      chdir,
    ],
  });
}
