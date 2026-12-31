// Browser Settings and the redirect URI registered with MCP servers.
import type { McpServerStatus } from "./contract";
export const MCP_CALLBACK_PATH = "/api/settings/mcp-servers/oauth-callback";

interface McpSignIn {
  signedIn?: boolean;
  url?: string;
  redirectUrl?: string;
}

export interface ApiRoutes {
  "GET /api/settings/mcp-servers": { reply: { text: string } };
  "PUT /api/settings/mcp-servers": {
    body: { text: string };
    reply: { text: string };
  };
  "GET /api/settings/mcp-servers/status": {
    reply: { servers: McpServerStatus[] };
  };
  "POST /api/settings/mcp-servers/sign-in": {
    body: { name: string; host?: string; agent?: string };
    reply: McpSignIn;
  };
  "POST /api/settings/mcp-servers/sign-out": {
    body: { name: string };
    reply: { signedIn: boolean };
  };
  "POST /api/settings/mcp-servers/finish-sign-in": {
    body: { name: string; url: string };
    reply: { signedIn: boolean };
  };
  "POST /api/settings/mcp-servers/check": {
    body: { name: string };
    reply: { checking: boolean };
  };
}
const owner = "instance owner session required";
const pending = { owner, longRunning: true };
export const addresses = {
  "GET /api/settings/mcp-servers": { owner },
  "PUT /api/settings/mcp-servers": { owner },
  "GET /api/settings/mcp-servers/status": { owner },
  "POST /api/settings/mcp-servers/sign-in": pending,
  "POST /api/settings/mcp-servers/sign-out": { owner },
  "POST /api/settings/mcp-servers/finish-sign-in": pending,
  "POST /api/settings/mcp-servers/check": { owner },
  [`GET ${MCP_CALLBACK_PATH}`]: { ...pending, unlisted: true },
} as const satisfies Record<
  keyof ApiRoutes | `GET ${typeof MCP_CALLBACK_PATH}`,
  object
>;
