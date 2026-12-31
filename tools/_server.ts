// How a Recurse command calls the running server as this agent or the user.
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  agentTokenIn,
  agentTokenPath,
  findEnvironmentServer,
} from "../src/auth/agent_token";

export const fail = (message: string): never => {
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

/** The JSON answer to `path`; an error answer ends the command with its reason. */
export async function callServer(
  tool: string,
  path: string,
  { method = "GET", seconds = 20 } = {},
): Promise<unknown> {
  const { port, token } = await server();
  const response = await fetch(`http://127.0.0.1:${String(port)}${path}`, {
    method,
    headers: { "x-loopback-token": token, "x-recurse-bundled-tool": tool },
    signal: AbortSignal.timeout(seconds * 1000),
  }).catch((error: Error) =>
    fail(`Cannot reach the instance: ${error.message}`),
  );
  const body = (await response.json().catch(() => ({}))) as {
    detail?: string;
  };
  if (!response.ok) fail(body.detail ?? `HTTP ${response.status}`);
  return body;
}
