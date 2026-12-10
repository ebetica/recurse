#!/usr/bin/env bun
/**
 * list [--agent <id>] | run <file> --event <name> --input <json file>
 *
 * A hook is a Pi extension file (`export default function (pi) { pi.on(...) }`)
 * that runs when a run starts (`before_agent_start`), on model requests
 * (`context`), tool calls (`tool_call`), results (`tool_result`), answers
 * (`agent_before_settle`, `agent_settled`) and compactions
 * (`session_before_compact`); see src/extensions/extra/hooks/README.md. An
 * agent's own ("agent") hooks are the .ts files in hooks/agents/<id>/ of the server's
 * data folder (on the server, even when you run on an environment; `list` shows
 * their paths); add, edit or remove them with your file tools there, for
 * yourself or another agent. They run before the operator's global hooks; a block ends the chain.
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
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { runHook } from "../src/extensions/extra/hooks";
import {
  agentTokenIn,
  agentTokenPath,
  findEnvironmentServer,
} from "../src/auth/agent_token";
import { localEnvironment } from "../src/agents/durable/host/local_environment";
import { toolHelp } from "./_help.ts";

const fail = (message: string): never => {
  console.error(message);
  process.exit(1);
};

/** The server's port and this caller's token: on an environment from the agent's
 * folder there, else from the data folder's server.json. */
async function server(): Promise<{ port: unknown; token: string }> {
  const agentId = process.env.RECURSE_AGENT_ID;
  const environment = agentId
    ? findEnvironmentServer(
        agentId,
        // Compatibility: environments set up before the rename set only the old name.
        process.env.RECURSE_ENVIRONMENT_AGENT_DIR ??
          process.env.RECURSE_MACHINE_AGENT_DIR,
        (path) => {
          try {
            return readFileSync(path, "utf8");
          } catch {
            return null;
          }
        },
      )
    : null;
  if (environment) return environment;
  const data = process.env.CHAT_DATA_DIR ?? fail("CHAT_DATA_DIR is not set.");
  const published = JSON.parse(
    await readFile(join(data, "server.json"), "utf8").catch(() =>
      fail("No running instance found (server.json is missing)."),
    ),
  ) as { port?: number; token?: string };
  return {
    port: published.port,
    token: agentId
      ? (agentTokenIn(
          await readFile(agentTokenPath(data, agentId), "utf8").catch(() => ""),
          agentId,
        ) ?? fail("This agent has no Recurse token yet."))
      : String(published.token),
  };
}

async function list(agent: string) {
  const { port, token } = await server();
  const response = await fetch(
    `http://127.0.0.1:${String(port)}/api/hooks-tool/list?agent=${encodeURIComponent(agent)}`,
    {
      headers: {
        "x-loopback-token": token,
        "x-recurse-bundled-tool": "hooks",
      },
      signal: AbortSignal.timeout(20_000),
    },
  ).catch((error: Error) =>
    fail(`Cannot reach the instance: ${error.message}`),
  );
  const body = (await response.json().catch(() => ({}))) as {
    detail?: string;
    enabled?: boolean;
    files?: {
      scope: string;
      path: string;
      events?: string[];
      unsupported?: string[];
      failure?: { at: number; error: string };
    }[];
  };
  if (!response.ok) fail(body.detail ?? `HTTP ${response.status}`);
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
