#!/usr/bin/env bun
/**
 * list [--agent <id>] | run <file> --event <name> --input <json file>
 *
 * To change Recurse for every agent, read
 * $RECURSE_SRC/src/extensions/plugins/own/skills/recurse-plugins/SKILL.md instead.
 * A hook is a Pi extension file (`export default function (pi) { pi.on(...) }`)
 * that runs when a run starts (`before_agent_start`), on model requests
 * (`context`), tool calls (`tool_call`), results (`tool_result`), answers
 * (`agent_before_settle`, `agent_settled`) and compactions
 * (`session_before_compact`). An
 * agent's own ("agent") hooks are the .ts files in hooks/agents/<id>/ of the server's
 * data folder (on the server, even when you run on an environment; `list` shows
 * their paths); add, edit or remove them with your file tools there, for
 * yourself or another agent. They run before the user's global hooks; a block ends the chain.
 * Handlers get 30 seconds unless the file exports a positive timeout in milliseconds.
 * Stop ends a run even when agent_before_settle keeps asking it to continue.
 * before_agent_start and tool_result may return env: { NAME: "v" | null } to
 * set or remove variables for your later bash commands (not hooks, codemode
 * or MCP); your own `env set` wins; RECURSE_*, PI_*, CHAT_DATA_DIR, BUN_* and
 * NODE_* are refused; safety review sees the values.
 *   list: the files that run for an agent (default: you), in order, with
 *     their events (known once a file has run) and last failure.
 *   run: run one hook file once for an event and print its result; the input
 *     file holds the event's fields, e.g. {"toolName":"bash","input":{...}}.
 *     It runs with your environment, overrides included; real runs don't.
 */
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { localEnvironment } from "../src/agents/durable/host/local_environment";
import { toolHelp } from "./_help.ts";
import { callServer, fail } from "./_server.ts";

const runner = new URL(
  "../src/extensions/plugins/hooks/run.ts",
  import.meta.url,
);

async function list(agent: string) {
  const body = (await callServer(
    "hooks",
    `/api/hooks-tool/list?agent=${encodeURIComponent(agent)}`,
  )) as {
    enabled?: boolean;
    files?: {
      scope: string;
      path: string;
      events?: string[];
      unsupported?: string[];
      failure?: { at: number; error: string };
    }[];
  };
  if (!body.enabled) console.log('Hooks are off ("Run hooks" in Settings).');
  if (!body.files?.length) return console.log(`No hooks run for ${agent}.`);
  for (const file of body.files) {
    console.log(`${file.scope}  ${file.path}`);
    console.log(
      `  events: ${file.events ? file.events.join(", ") || "none" : "not loaded yet"}`,
    );
    if (file.unsupported?.length)
      console.log(`  not supported: ${file.unsupported.join(", ")}`);
    if (file.failure)
      console.log(
        `  last failure (${new Date(file.failure.at).toISOString()}): ${file.failure.error}`,
      );
  }
}

async function run(file: string, event: string, input: string) {
  const payload = JSON.parse(await readFile(input, "utf8")) as unknown;
  if (typeof payload !== "object" || payload === null || Array.isArray(payload))
    fail("The input file must hold a JSON object.");
  const { runHook } = await import(runner.href);
  const environment = localEnvironment(() => {});
  const outcome = await runHook({
    file: resolve(file),
    event,
    payload: payload as Record<string, unknown>,
    cwd: process.cwd(),
    env: Object.fromEntries(
      Object.entries(process.env).filter(
        (entry): entry is [string, string] => entry[1] !== undefined,
      ),
    ),
    agentId: process.env.RECURSE_AGENT_ID ?? "",
    environment: environment,
  })
    .catch((error: Error) => fail(`Hook failed: ${error.message}`))
    .finally(() => environment.close());
  console.log(JSON.stringify(outcome, null, 2));
}

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    agent: { type: "string" },
    event: { type: "string" },
    input: { type: "string" },
    help: { type: "boolean", short: "h" },
  },
});
const [command, file] = positionals;
if (values.help || !command) console.log(toolHelp(import.meta.url));
else if (!(await Bun.file(fileURLToPath(runner.href)).exists()))
  fail("Hooks isn't installed.");
else if (command === "list" && positionals.length === 1)
  await list(
    values.agent ??
      process.env.RECURSE_AGENT_ID ??
      fail("Pass --agent <id>; RECURSE_AGENT_ID is not set."),
  );
else if (command === "run" && file && positionals.length === 2)
  await run(
    file,
    values.event ?? fail("Pass --event <name>."),
    values.input ?? fail("Pass --input <json file>."),
  );
else fail(`Usage: ${toolHelp(import.meta.url).split("\n")[0]}`);
