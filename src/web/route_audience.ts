// Loopback callers use v1 or explicitly bundled-tool routes; default to web.
// Tool markers are compatibility guidance, not same-user isolation.

import { isDeepStrictEqual } from "node:util";
import { pluginAddresses } from "../extensions/plugins";
import type { Config } from "../config";
import { readThemeSettings, type ThemePalette, themeDefaults } from "../themes";
import {
  actions,
  actionNames,
  allowsEnvironment,
  allowsTool,
  settingsActions,
  type PermissionSet,
} from "../permissions";
import { authMethod, jsonDictBody } from "./request";
import { HttpError, jsonResponse, type Exchange, type Handler } from "./router";

export function isV1Command(ex: Exchange): boolean {
  return authMethod(ex) === "loopback" && ex.path.startsWith("/api/v1/");
}

export function requirePluginAccess(
  name: string,
  set: PermissionSet | undefined,
  home: string,
  launcher: string | undefined,
) {
  if (
    (set?.tools || set?.environments) &&
    !set.tools?.includes(`plugin:${name}`)
  )
    throw new HttpError(
      403,
      `This agent's permission set does not include the ${name} plugin.`,
    );
  if (set && !allowsEnvironment(set, home, launcher))
    throw new HttpError(
      403,
      `This agent's permission set does not include the home environment, ${home}.`,
    );
}

// Named sets are templates copied at creation, not live agent grants.
export function settingsAccess(
  ex: Exchange,
  set: PermissionSet | undefined,
  config: Config,
) {
  const command =
    isV1Command(ex) ||
    ex.request.headers.has("x-recurse-agent") ||
    ex.request.headers.has("x-loopback-token");
  if (!command) return { read: () => true, change: () => true };
  if (
    config.pluginSwitches().settings === false ||
    !allowsTool(set ?? {}, "recurse_settings")
  )
    throw new HttpError(
      403,
      "The settings tool is not available to this agent.",
    );
  const allowed = settingsActions(set ?? {});
  const grants = actionNames
    .filter((action) => allowed.has(action))
    .map((action) => actions[action]);
  const can = (name: string, key?: string, reset = false) =>
    grants.some(
      ([permission, group, field, operation]) =>
        group === name &&
        (key === undefined
          ? permission === "read"
          : field === key && (operation === "reset") === reset),
    );
  const theme = async (fields: Record<string, unknown>) => {
    const select = can("theme", "theme");
    const add = can("theme", "custom");
    const remove = can("theme", "custom", true);
    if (!Array.isArray(fields.custom)) return select;
    if (!select && !add && !remove) return false;
    const before = await readThemeSettings(config.paths.THEMES_FILE);
    const remaining = new Map(before.custom.map((item) => [item.name, item]));
    for (const item of fields.custom as ThemePalette[]) {
      const old = remaining.get(item.name);
      remaining.delete(item.name);
      if (add) continue;
      if (
        !old ||
        !(
          isDeepStrictEqual(old, item) ||
          (select && isDeepStrictEqual({ ...old, css: item.css }, item))
        )
      )
        return false;
    }
    if (remaining.size && !remove) return false;
    if (select) return true;
    for (const key of ["theme", "light", "dark"] as const) {
      if (
        key in fields &&
        !(remaining.has(before[key]) && fields[key] === themeDefaults[key])
      )
        return false;
    }
    return !("appearance" in fields);
  };
  const read = (name: string) => can(name === "branding" ? "theme" : name);
  const change = (name: string, fields: Record<string, unknown>) => {
    if (!Object.keys(fields).length) return read(name);
    if (name === "theme") return theme(fields);
    return Object.entries(fields).every(([key, value]) => {
      if (key === "sets") {
        const edits = Object.values(value as Record<string, unknown>);
        return (
          (edits.length > 0 || "default" in fields) &&
          edits.every((set) => can(name, key, set === null))
        );
      }
      if (key === "undo" && !value) return "script" in fields;
      return can(name, key, value === null);
    });
  };
  return { read, change };
}

const agentCommand = ({ request }: Exchange) =>
  request.headers.has("x-loopback-token") ||
  request.headers.has("x-recurse-agent") ||
  request.headers.has("x-recurse-agent-caller");

const forbiddenPlugin = (name: unknown) =>
  name === "sandbox" ? "Agents cannot change Sandbox." : undefined;

// Run after decompression so PATCH sees the same fields as the handler.
export function guardAgentCommands(
  next: (ex: Exchange) => Response | Promise<Response>,
  permissions: (ex: Exchange) => PermissionSet | undefined,
): Handler {
  return async (ex) => {
    const { path, request } = ex;
    if (!agentCommand(ex) && authMethod(ex) !== "guest") return next(ex);
    const refuse = (detail: string) =>
      jsonResponse({ detail, code: "forbidden" }, 403);
    if (
      !["GET", "HEAD"].includes(request.method) &&
      (/^\/api\/v1\/plugins(?:\/[^/]+)?\/?$/.test(path) ||
        /^\/api\/settings\/plugins(?:\/|$)/.test(path) ||
        /^\/api\/plugins-tool\/[^/]+\/apply\/?$/.test(path) ||
        /^\/plugins\/off\/?$/.test(path))
    ) {
      if (Object.keys(permissions(ex) ?? {}).length)
        return refuse("Agents with permission limits cannot change plugins.");
      const name = /^\/api\/settings\/plugins(?:\/own(?:\/error)?)?\/?$/.test(
        path,
      )
        ? (await jsonDictBody({ ...ex, request: request.clone() })).name
        : /^\/api\/v1\/plugins\/([^/]+)/.exec(path)?.[1];
      const reason = forbiddenPlugin(name);
      if (reason) return refuse(reason);
      if (/^\/plugins\/off\/?$/.test(path))
        return refuse("Only the owner can turn all plugins off.");
    }
    if (
      request.method === "POST" &&
      /^\/api\/(?:v1\/agents\/[^/]+\/side-conversations|conversations\/[^/]+\/side)\/?$/.test(
        path,
      )
    )
      return refuse("Agents cannot start side conversations.");
    if (!path.startsWith("/api/v1/")) return next(ex);
    if (
      request.method === "PATCH" &&
      /^\/api\/v1\/settings\/safety-review-model\/?$/.test(path)
    )
      return refuse("Agents cannot change safety review.");
    if (/^\/api\/v1\/access(?:\/|$)/.test(path))
      return refuse("Agents cannot manage access.");
    if (/^\/api\/v1\/providers\/[^/]+\/sign-in\/?$/.test(path))
      return refuse("Agents cannot change provider sign-ins.");
    if (/^\/api\/v1\/remotes\/[^/]+\/sign-in\/?$/.test(path))
      return refuse("Agents cannot sign in to remotes.");
    if (
      request.method === "POST" &&
      /^\/api\/v1\/agents\/[^/]+\/promote\/?$/.test(path)
    )
      return refuse("Only the owner can promote a side conversation.");
    if (
      request.method === "PATCH" &&
      /^\/api\/v1\/agents\/[^/]+\/?$/.test(path)
    ) {
      let fields;
      try {
        fields = await jsonDictBody({ ...ex, request: request.clone() });
      } catch (error) {
        if (!(error instanceof HttpError)) throw error;
        return jsonResponse(
          { detail: "Invalid request body", code: "invalid_request" },
          422,
        );
      }
      if (
        Object.keys(fields).some((field) =>
          /^(safety|permission|remove_permission|taken_over)/.test(field),
        )
      )
        return refuse(
          "Agents cannot change safety review, permissions or takeover.",
        );
    }
    return next(ex);
  };
}

type LoopbackAudience = "public" | "v1" | "tool" | "web";

/** Classify a decoded request path and method at the loopback boundary. */
export function loopbackAudience(
  method: string,
  path: string,
): LoopbackAudience {
  if (method === "GET" && ["/api/status", "/api/version"].includes(path))
    return "public";
  if (path.startsWith("/api/v1/")) return "v1";
  if (/^\/api\/backends\/[^/]+\/(?:settings-sync|sign-in)$/.test(path))
    return "web";
  if (
    (method === "GET" &&
      (/^\/api\/subagent-tool\/conversations(?:\/[^/]+\/transcript)?$/.test(
        path,
      ) ||
        /^\/api\/conversations\/[^/]+(?:\/spawn-outcome)?$/.test(path) ||
        path === "/api/backends" ||
        path === "/api/subagent-tool/search" ||
        path === "/api/subagent-tool/read" ||
        pluginAddresses.get(`${method} ${path}`)?.tool ||
        path === "/api/plugins-tool/list" ||
        path === "/api/plugins-tool/errors" ||
        /^\/api\/relay\/messages\/[^/]+$/.test(path) ||
        /^\/api\/relay\/transcript\/[^/]+\/[^/]+$/.test(path))) ||
    (method === "POST" &&
      (path === "/api/conversations/spawn" ||
        /^\/api\/conversations\/[^/]+\/(?:spawn-outcome\/observe|deliver|reparent|tags)$/.test(
          path,
        ) ||
        path === "/api/agent-archive/revive" ||
        /^\/api\/plugins-tool\/[^/]+\/apply$/.test(path) ||
        path === "/api/backends" ||
        path === "/api/relay/messages")) ||
    (method === "DELETE" && /^\/api\/conversations\/[^/]+$/.test(path)) ||
    (["GET", "HEAD", "POST", "PUT", "DELETE"].includes(method) &&
      /^\/api\/backends\/[^/]+\/.+/.test(path))
  )
    return "tool";
  return "web";
}
