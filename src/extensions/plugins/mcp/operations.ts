// The Settings routes and plugin callers use the same masked editor and sign-in operations.
import { join } from "node:path";
import { mcpConfig, mcpStatusVersion, recordMcpStatus } from "./status.ts";
import { signsIn } from "./mcp.ts";
import {
  callbackUrl,
  finishMcpSignIn,
  MCP_PASTE_REDIRECT,
  countsAsSignedIn,
  mcpSignInStatuses,
  McpSignInError,
  pastedAnswer,
  signInEntry,
  signOutMcp,
  startMcpSignIn,
} from "./mcp_sign_in";
import {
  McpConfigError,
  MCP_FILE_NAME,
  readMaskedMcpConfig,
  saveMcpConfig,
} from "./mcp_config";
import { McpCheckBusy, type McpChecks } from "./mcp_checks";
import type { Calls, ToolCall } from "recurse/plugin";
import { mcp } from "./contract";
import { MCP_CALLBACK_PATH } from "./addresses";
const failure = (status: number, message: string) =>
  Object.assign(new Error(message), { status });

export function operations({
  agentDir,
  checks,
  mutate,
  notice,
}: {
  agentDir: string;
  checks: McpChecks;
  mutate<T>(work: () => Promise<T>): Promise<T>;
  notice(name: string): void;
}): Calls<typeof mcp, ToolCall> {
  const path = join(agentDir, MCP_FILE_NAME);
  const resolve = (value: string) => checks.resolve(value);
  const signIn = async <T>(work: () => Promise<T>) => {
    try {
      return await mutate(work);
    } catch (error) {
      if (error instanceof McpSignInError) throw error;
      throw failure(422, "MCP configuration unavailable");
    }
  };
  const signedIn = (name: string) => {
    notice(name);
    return checks.start(name).catch(() => {});
  };
  return {
    list: async () => {
      try {
        const servers = await checks.statuses();
        const accounts = await mcpSignInStatuses(path, await mcpConfig(path));
        return {
          servers: servers.map((server) => ({
            ...server,
            ...accounts.get(server.name),
          })),
        };
      } catch {
        throw failure(422, "MCP configuration unavailable");
      }
    },
    signIn: async ({ name, host, agent, origin, requestHost }) => {
      const started = await signIn(async () => {
        const entry = signInEntry(await mcpConfig(path), name);
        const redirect =
          origin === undefined
            ? MCP_PASTE_REDIRECT
            : callbackUrl(new Headers({ origin, host: requestHost ?? "" }));
        let rejected = false;
        if (typeof host === "string") {
          if (new URL(entry.config.url).host !== host)
            throw new McpSignInError(
              "The MCP server changed. Reload the chat.",
            );
          if (await countsAsSignedIn(path, entry)) return null;
          const accounts = await mcpSignInStatuses(path, [entry]);
          rejected = !!accounts.get(name)?.signedIn;
        }
        return startMcpSignIn(
          path,
          entry,
          redirect,
          resolve,
          typeof host === "string" &&
            typeof agent === "string" &&
            /^[\w-]{1,64}$/.test(agent)
            ? agent
            : undefined,
          rejected,
        );
      });
      return started ?? { signedIn: true };
    },
    signOut: async ({ name }) => {
      await signIn(async () => {
        const entry = (await mcpConfig(path)).find(
          (each) => each.name === name,
        );
        if (!entry || !signsIn(entry.config))
          throw new McpSignInError("Unknown MCP server", 404);
        await signOutMcp(path, name, entry.config.url);
        await recordMcpStatus(
          path,
          name,
          { needsSignIn: true },
          () => {},
          mcpStatusVersion(path),
        );
      });
      return { signedIn: false };
    },
    callback: async ({ query, host }) => {
      let agent: string | undefined;
      try {
        const name = await signIn(async () =>
          finishMcpSignIn(
            path,
            await mcpConfig(path),
            new URLSearchParams(query),
            (redirect) =>
              new URL(redirect).pathname === MCP_CALLBACK_PATH &&
              new URL(redirect).host === host,
            resolve,
            (id) => {
              agent = id;
            },
          ),
        );
        await signedIn(name);
      } catch (error) {
        if (!agent) throw error;
      }
      return { agent };
    },
    finishSignIn: async ({ url }) => {
      const name = await signIn(async () => {
        const { query, accepts } = pastedAnswer(url);
        return finishMcpSignIn(
          path,
          await mcpConfig(path),
          query,
          accepts,
          resolve,
        );
      });
      await signedIn(name);
      return { signedIn: true };
    },
    check: async ({ name }) => {
      try {
        await checks.start(name);
      } catch (error) {
        if (error instanceof McpCheckBusy)
          throw failure(409, "An MCP check is already running");
        if (error instanceof McpConfigError) throw error;
        throw failure(422, "MCP configuration unavailable");
      }
      return { checking: true };
    },
    read: async () => ({ text: await readMaskedMcpConfig(agentDir) }),
    change: async ({ text }) =>
      mutate(async () => {
        const before = await mcpConfig(path).catch(() => []);
        const saved = await saveMcpConfig(agentDir, text);
        const after = await mcpConfig(path).catch(() => []);
        // Invariant: Remove sign-in when a server, URL or OAuth app changes.
        for (const { name, config } of before)
          if (
            signsIn(config) &&
            !after.some(
              (next) =>
                next.name === name &&
                signsIn(next.config) &&
                next.config.url === config.url &&
                JSON.stringify(next.config.oauth) ===
                  JSON.stringify(config.oauth),
            )
          )
            await signOutMcp(path, name, config.url);
        return { text: saved };
      }),
  };
}
