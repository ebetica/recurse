import { join } from "node:path";
import { McpChecks } from "../../../src/extensions/plugins/mcp/mcp_checks";
import { operations } from "../../../src/extensions/plugins/mcp/operations";
import { registerMcpServerRoutes } from "../../../src/extensions/plugins/mcp/routes";
import type { AddressHandler } from "../../../src/shared/browser_request";
import type { OwnPlugins } from "../../../src/extensions/plugins/own";
import { TaskSet } from "../../../src/utils";

export function mcpSettings(
  agentDir: string,
  checks = new McpChecks({
    configPath: join(agentDir, "mcp.json"),
    temporaryRoot: agentDir,
    trashDir: join(agentDir, "trash"),
    env: {},
    tasks: new TaskSet(),
    signal: AbortSignal.abort(),
  }),
  mutate: Parameters<typeof operations>[0]["mutate"] = (work) => work(),
): Pick<OwnPlugins, "address"> {
  const handlers = new Map<string, AddressHandler>();
  registerMcpServerRoutes(
    (key, handle) => handlers.set(key, handle as AddressHandler),
    operations({ agentDir, checks, mutate, notice: () => {} }),
  );
  return {
    address: async (key, request) =>
      handlers.get(key)!(request(new AbortController().signal)),
  };
}
