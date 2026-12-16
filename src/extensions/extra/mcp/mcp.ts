// Settings-only MCP bridge. Pi owns connections, discovery, reconnects and
// OAuth tokens (mcp-auth.json beside mcp.json); Recurse owns env resolution and
// safe status. Stdio servers and `!command` values run via pi-env `openProcess`
// on the agent's environment. loadToolsOnDemand defers schemas, not codemode access.
import { defineTool } from "@earendil-works/pi-durable";
import {
  PipeTransport,
  StreamableHttpTransport,
  McpError,
  McpAbortError,
  toLlmContent,
  createMcpToolName,
  mcpNamespace,
} from "@earendil-works/pi-mcp";
import type {
  Connection,
  openProcess,
  RemoteProcess,
} from "@earendil-works/pi-env";
import { constants } from "node:os";
import { dirname, join, resolve } from "node:path";
import { slowSpan } from "../../../observability/slow-span";
import {
  McpOAuthCredentialStore,
  McpServerConnection,
} from "../../../../node_modules/@earendil-works/pi-coding-agent/dist/extensions/mcp/runtime.js";
import { FileAuthStorageBackend } from "../../../../node_modules/@earendil-works/pi-coding-agent/dist/core/auth-storage.js";
import type { McpServerEntry } from "../../../../node_modules/@earendil-works/pi-coding-agent/dist/extensions/mcp/config.js";
import { createMcpToolDefinition } from "../../../../node_modules/@earendil-works/pi-coding-agent/dist/extensions/mcp/tools.js";
import {
  getConfigValueEnvVarNames,
  isCommandConfigValue,
  resolveConfigValueUncached,
} from "../../../../node_modules/@earendil-works/pi-coding-agent/dist/core/resolve-config-value.js";
import { renderServersSection } from "../../../../node_modules/@earendil-works/pi-coding-agent/dist/extensions/mcp/index.js";
import {
  mcpConfig,
  mcpStatuses,
  mcpStatusVersion,
  recordMcpStatus,
} from "./status.ts";

type Env = Record<string, string>;
type Host = {
  configPath: string;
  checkServer?: string;
  scope(): Promise<{ cwd: string; env: Env }>;
  /** Where stdio servers and commands run; a remote one adds its own env. */
  environment(): Promise<{ connection: Connection; inheritEnv?: boolean }>;
  report(error: unknown): void;
  status?(server: string, state: string, reason?: string): void;
  /** A Settings provider login's token, for `"auth": { "provider" }`. */
  providerToken?(provider: string): Promise<string | undefined>;
};
type Slot = { connection?: McpServerConnection; ready: Promise<void> };
type Session = {
  procs: Set<RemoteProcess>;
  connections: Map<string, Slot>;
  abort: AbortController;
};
const MCP_AUTH_FILE_NAME = "mcp-auth.json";
/** Pi OAuth credentials for servers in `configPath`'s mcp.json. */
export const mcpCredentials = (configPath: string) =>
  new McpOAuthCredentialStore(
    new FileAuthStorageBackend(join(dirname(configPath), MCP_AUTH_FILE_NAME)),
    dirname(configPath),
  );
/** Pi OAuth: HTTP servers without `auth` or an Authorization header. */
export const signsIn = (
  config: McpServerEntry["config"],
): config is Extract<McpServerEntry["config"], { url: string }> =>
  "url" in config &&
  !config.auth &&
  !Object.keys(config.headers ?? {}).some(
    (header) => header.toLowerCase() === "authorization",
  );
const enabled = async (path: string) =>
  (await mcpConfig(path)).filter(({ config }) => config.enabled !== false);
const EXEC = 'exec "$@"';
/** A `!command` value printing more than this fails to resolve. */
const MAX_VALUE_BYTES = 64 * 1024;
const BASE_ENV = "HOME LOGNAME PATH SHELL TERM USER TMPDIR LANG".split(" ");

const scriptNeedsServer = (code: string, server: string) =>
  code.includes(mcpNamespace(server)) ||
  /\bapi\s*\(|searchTools|describeTool|describeNamespace|tools\s*\[/.test(code);
const home = (value: string, env: Env) =>
  env.HOME && (value === "~" || value.startsWith("~/"))
    ? join(env.HOME, value.slice(1))
    : value;

/** Starts a program on `host`'s environment for the session; `procs` holds it
 * until it ends. */
async function start(
  host: Host,
  procs: Set<RemoteProcess>,
  signal: AbortSignal,
  options: Omit<Parameters<typeof openProcess>[1], "inheritEnv">,
) {
  const { connection, inheritEnv = false } = await host.environment();
  signal.throwIfAborted();
  // Loaded on first use, keeping it off the server's import path.
  const pi = await import("@earendil-works/pi-env");
  const proc = await pi.openProcess(connection, { ...options, inheritEnv });
  procs.add(proc);
  const forget = () => void procs.delete(proc);
  proc.exited.then(forget, forget);
  if (signal.aborted) proc.close();
  signal.throwIfAborted();
  return proc;
}

/** MCP stdio to a server on the agent's environment; `exitCode` is how it ended. */
class EnvironmentStdio extends PipeTransport {
  exitCode?: number;
  constructor(
    options: { command: string; args?: string[]; cwd: string; env: Env },
    host: Host,
    procs: Set<RemoteProcess>,
    signal: AbortSignal,
    previous?: EnvironmentStdio,
  ) {
    super({
      open: async (handlers) => {
        await previous?.close();
        const proc = await slowSpan("mcp_stdio_spawn", undefined, () =>
          start(host, procs, signal, {
            cwd: options.cwd,
            argv: [
              "/bin/sh",
              "-c",
              EXEC,
              "sh",
              options.command,
              ...(options.args ?? []),
            ],
            env: options.env,
            ...handlers,
          }),
        );
        proc.exited.then(
          (code) => void (this.exitCode = code),
          () => {},
        );
        return proc;
      },
    });
  }
}

export class McpServers {
  private session = this.fresh();
  private transports = new WeakMap<McpServerConnection, EnvironmentStdio>();
  private rejectedTokens = new WeakMap<
    McpServerConnection,
    string | undefined
  >();
  private credentials: McpOAuthCredentialStore;
  private closing: Promise<unknown> = Promise.resolve();
  private version?: string;
  constructor(private host: Host) {
    this.credentials = mcpCredentials(host.configPath);
  }
  private fresh(): Session {
    return {
      procs: new Set(),
      connections: new Map(),
      abort: new AbortController(),
    };
  }

  async section() {
    try {
      return [
        renderServersSection(
          (await enabled(this.host.configPath)).map((entry) => ({ entry })),
        ),
        await this.unavailable(),
      ]
        .filter(Boolean)
        .join("\n");
    } catch {
      return "MCP configuration unavailable";
    }
  }
  async unavailable() {
    try {
      return (await mcpStatuses(this.host.configPath))
        .filter(
          (status) =>
            status.state === "failed" || status.state === "needs-sign-in",
        )
        .map((status) =>
          status.state === "failed"
            ? `MCP server ${status.name} unavailable: ${status.reason}.`
            : `MCP server ${status.name} needs sign-in; the operator signs in under Settings > Agents > MCP servers.`,
        )
        .join("\n");
    } catch {
      return "MCP configuration unavailable";
    }
  }
  /** `value` resolved like a header value: Pi's references, and commands as
   * owned processes in the host's scope. */
  async resolve(value: string) {
    const { cwd, env } = await this.host.scope();
    const { procs, abort } = this.session;
    return (await this.values({ value }, cwd, env, procs, abort.signal)).value!;
  }
  private async values(
    record: Env | undefined,
    cwd: string,
    env: Env,
    procs: Set<RemoteProcess>,
    signal: AbortSignal,
  ) {
    const out: Env = {};
    for (const [key, raw] of Object.entries(record ?? {})) {
      let value: string | undefined;
      if (isCommandConfigValue(raw)) {
        const chunks: Uint8Array[] = [];
        let size = 0;
        let proc: RemoteProcess | undefined;
        const decoder = new TextDecoder();
        const started = await slowSpan("mcp_command_spawn", undefined, () =>
          start(this.host, procs, signal, {
            cwd,
            argv: ["/bin/sh", "-c", raw.slice(1)],
            env,
            onStdout: (bytes) => {
              size += bytes.length;
              if (size > MAX_VALUE_BYTES) proc?.close();
              else chunks.push(bytes);
            },
          }),
        );
        proc = started;
        if (size > MAX_VALUE_BYTES) started.close();
        started.closeStdin();
        const stop = () => started.close();
        signal.addEventListener("abort", stop, { once: true });
        const timer = setTimeout(stop, 10_000);
        try {
          const code = await started.exited.catch(() => undefined);
          const text =
            chunks
              .map((chunk) => decoder.decode(chunk, { stream: true }))
              .join("") + decoder.decode();
          if (code === 0 && size <= MAX_VALUE_BYTES)
            value = text.trim() || undefined;
        } finally {
          clearTimeout(timer);
          signal.removeEventListener("abort", stop);
        }
      } else if (getConfigValueEnvVarNames(raw).every((name) => env[name])) {
        value = resolveConfigValueUncached(raw, env);
      }
      if (value === undefined)
        throw new Error("configuration value could not be resolved");
      out[key] = value;
    }
    return out;
  }
  private async connect(
    entry: McpServerEntry,
    session: Session,
    slot: Slot,
    version: string | undefined,
  ) {
    const { name, config } = entry;
    const { procs, abort } = session;
    let connection: McpServerConnection;
    try {
      const { cwd, env } = await this.host.scope();
      const values = await this.values(
        "url" in config ? config.headers : config.env,
        cwd,
        env,
        procs,
        abort.signal,
      );
      const oauth = "url" in config ? config.oauth : undefined;
      let clientSecret: string | undefined;
      abort.signal.throwIfAborted();
      connection = new McpServerConnection({
        // Invariant: Pass configured OAuth settings, not loopback callbacks;
        // refreshes use the redirect URI stored at sign-in.
        entry:
          "url" in config
            ? ({
                ...entry,
                config: {
                  ...config,
                  oauth: oauth
                    ? {
                        ...oauth,
                        callbackPort: undefined,
                        callbackUrl: undefined,
                        // Spec: Pi reads this when refreshing; the value set
                        // below, quoted so Pi never resolves it again.
                        get clientSecret() {
                          return clientSecret
                            ?.replaceAll("$", () => "$$")
                            .replace(/^!/, () => "$!");
                        },
                      }
                    : undefined,
                },
              } as McpServerEntry)
            : entry,
        cwd,
        credentials: this.credentials,
        providerToken: async (provider) => this.host.providerToken?.(provider),
        onTools: () => {},
        createTransport: (_entry, _cwd, authProvider) => {
          if ("url" in config)
            return new StreamableHttpTransport({
              url: config.url,
              headers: values,
              authProvider:
                oauth && signsIn(config) && authProvider
                  ? {
                      // Invariant: Refresh only on 401; never follow redirects.
                      token: async () =>
                        this.credentials.tokens(name, config.url)?.access_token,
                      onUnauthorized: async (context) => {
                        // Invariant: Resolve the secret only to refresh, as Pi
                        // does, with commands as owned processes.
                        if (oauth.clientSecret !== undefined)
                          ({ clientSecret } = await this.values(
                            { clientSecret: oauth.clientSecret },
                            cwd,
                            env,
                            procs,
                            abort.signal,
                          ));
                        return authProvider.onUnauthorized?.({
                          ...context,
                          fetch: (input, init) =>
                            context.fetch(input, {
                              ...init,
                              redirect: "error",
                            }),
                        });
                      },
                    }
                  : authProvider,
            });
          const transport = new EnvironmentStdio(
            {
              command: home(config.command, env),
              args: config.args?.map((arg) => home(arg, env)),
              cwd: resolve(cwd, home(config.cwd ?? ".", env)),
              env: {
                ...Object.fromEntries(
                  BASE_ENV.filter(
                    (key) =>
                      env[key] !== undefined && !env[key].startsWith("()"),
                  ).map((key) => [key, env[key]]),
                ),
                ...values,
              },
            },
            this.host,
            procs,
            abort.signal,
            this.transports.get(connection),
          );
          this.transports.set(connection, transport);
          return transport;
        },
      });
      slot.connection = connection;
      try {
        await connection.getClient();
      } catch {}
      if (!abort.signal.aborted)
        await this.record(connection, version).catch(this.host.report);
    } catch (error) {
      if (abort.signal.aborted) return;
      await recordMcpStatus(
        this.host.configPath,
        name,
        { reason: mcpFailure(error, config.timeout ?? 60) },
        this.host.status ?? (() => {}),
        version,
      ).catch(this.host.report);
      return undefined;
    }
  }
  private async storedToken(connection: McpServerConnection) {
    const { config } = connection.entry;
    if (!("url" in config)) return undefined;
    return config.auth
      ? this.host.providerToken?.(config.auth.provider)
      : this.credentials.tokens(connection.name, config.url)?.access_token;
  }
  private async record(
    connection: McpServerConnection,
    version = this.version,
  ) {
    if (connection.state === "connecting") return;
    const { config } = connection.entry;
    const provider = "url" in config ? config.auth?.provider : undefined;
    if (connection.state === "needs-auth")
      this.rejectedTokens.set(connection, await this.storedToken(connection));
    return recordMcpStatus(
      this.host.configPath,
      connection.name,
      connection.state === "connected"
        ? { toolCount: connection.tools.length }
        : connection.state === "needs-auth"
          ? provider
            ? { reason: `needs a ${provider} sign-in in Settings` }
            : { needsSignIn: true }
          : {
              reason: mcpFailure(
                connection.error,
                connection.timeoutMs / 1000,
                this.transports.get(connection)?.exitCode,
              ),
            },
      this.host.status ?? (() => {}),
      version,
    );
  }
  async tools(code?: string) {
    let session = this.session;
    const configured = await enabled(this.host.configPath);
    session.abort.signal.throwIfAborted();
    const version = mcpStatusVersion(this.host.configPath);
    this.version ??= version;
    if (version !== this.version) {
      const closing = this.close();
      session = this.session;
      await closing;
      session.abort.signal.throwIfAborted();
      this.version = version;
    }
    const selected = configured.filter(
      (entry) =>
        (!this.host.checkServer || entry.name === this.host.checkServer) &&
        (code === undefined || scriptNeedsServer(code, entry.name)),
    );
    for (const entry of selected) {
      const stale = session.connections.get(entry.name)?.connection;
      // Invariant: Reconnect signed-out connections after storing tokens.
      const token =
        stale?.state === "needs-auth"
          ? await this.storedToken(stale)
          : undefined;
      if (
        stale &&
        token !== undefined &&
        token !== this.rejectedTokens.get(stale)
      ) {
        session.connections.delete(entry.name);
        await stale.close();
      }
      if (session.connections.has(entry.name)) continue;
      const slot: Slot = { ready: Promise.resolve() };
      slot.ready = this.connect(entry, session, slot, version);
      session.connections.set(entry.name, slot);
    }
    await Promise.all(
      selected.map((entry) => session.connections.get(entry.name)!.ready),
    );
    const connections = [...session.connections.values()].map(
      (slot) => slot.connection,
    );
    const deferredServers = new Set(
      configured
        .filter(
          ({ config }) =>
            "loadToolsOnDemand" in config && config.loadToolsOnDemand === true,
        )
        .map(({ name }) => name),
    );
    const taken = new Set<string>();
    return connections.flatMap((connection) =>
      !connection || connection.state === "failed"
        ? []
        : connection.tools.map((tool) => {
            const name = createMcpToolName(connection.name, tool.name, (name) =>
              taken.has(name),
            );
            taken.add(name);
            const namespace = {
              name: mcpNamespace(connection.name),
              description: `MCP server ${connection.name}`,
              ...(connection.instructions
                ? { instructions: connection.instructions }
                : {}),
            };
            const definition = createMcpToolDefinition({
              server: connection.name,
              tool,
              name,
              exposure: "codemode",
              namespace,
              timeoutMs: connection.timeoutMs,
              getClient: async () => connection,
            });
            return {
              ...defineTool({
                name,
                description: definition.description,
                parameters: definition.parameters,
                callers: ["tools"],
                ...(deferredServers.has(connection.name)
                  ? { deferred: true }
                  : {}),
                structuredOutputSchema: definition.outputSchema,
                execute: async (args, _api, context) => {
                  const reconnecting = connection.state !== "connected";
                  try {
                    if (connection.state === "failed") throw connection.error;
                    const result = await connection.callTool(
                      tool.name,
                      args as Record<string, unknown>,
                      { signal: context.abortSignal },
                    );
                    if (reconnecting && !session.abort.signal.aborted)
                      await this.record(connection, version);
                    const { _meta, ...structured } = result;
                    return {
                      output: toLlmContent(result),
                      isError: result.isError,
                      structuredOutput: structured as never,
                    };
                  } catch (error) {
                    if (
                      !session.abort.signal.aborted &&
                      connection.state !== "connected"
                    )
                      await this.record(connection, version).catch(
                        this.host.report,
                      );
                    if (
                      context.abortSignal?.aborted ||
                      error instanceof McpAbortError
                    )
                      throw new Error("MCP request cancelled");
                    if (error instanceof McpError)
                      throw new Error("MCP request failed");
                    throw new Error(
                      `MCP server ${connection.name} unavailable: ${mcpFailure(error, connection.timeoutMs / 1000, this.transports.get(connection)?.exitCode)}`,
                    );
                  }
                },
              }),
              server: connection.name,
              namespace,
            };
          }),
    );
  }
  /** Close the session's servers; resolves once their programs ended. */
  close(): Promise<void> {
    const session = this.session;
    this.session = this.fresh();
    session.abort.abort();
    const closing = [...session.connections.values()].map((slot) =>
      slot.connection?.close(),
    );
    const pass = this.closing.then(async () => {
      await Promise.allSettled(closing);
      await Promise.all(
        [...session.connections.values()].map((slot) =>
          slot.ready.catch(this.host.report),
        ),
      );
      for (const proc of session.procs) proc.close();
      await Promise.allSettled([...session.procs].map((proc) => proc.exited));
    });
    this.closing = pass.catch(() => {});
    return pass;
  }
}

/** Hide raw diagnostics, stderr, URLs and resolved config values. */
export function mcpFailure(
  error: unknown,
  timeout: number,
  exitCode?: number,
): string {
  const text = String(error instanceof Error ? error.message : error).split(
    "\n",
  )[0]!;
  if (/timed? ?out|timeout/i.test(text)) return `timed out after ${timeout} s`;
  // pi-env reports a program a signal killed as 128 + the signal.
  const signal = Object.entries(constants.signals).find(
    ([, number]) => exitCode === 128 + number,
  )?.[0];
  if (signal) return `terminated by ${signal}`;
  if (exitCode !== undefined) return `exited with code ${exitCode}`;
  if (/ECONNREFUSED|connection refused|Unable to connect/i.test(text))
    return "connection refused";
  if (/requires sign-in/.test(text)) return "needs sign-in in Settings";
  if (/MCP server requires authentication/.test(text)) return "HTTP 401";
  const status = /\bHTTP request failed with status (\d{3})\b/i.exec(text)?.[1];
  if (status) return `HTTP ${status}`;
  if (/resolve/i.test(text)) return "configuration value unavailable";
  return "invalid response";
}
