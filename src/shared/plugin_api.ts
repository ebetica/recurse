// The same schema selects path, query and body for in-process and page calls.
import { encodePathValue } from "./api";
import type { Api, Calls, Contract } from "./plugin";
import { pluginRoutes } from "./plugin_routes";

export interface PagePlugin {
  name: string;
  build: string;
  installed?: boolean;
  composerStart?: boolean;
  contracts?: string[];
  settings?: Record<string, unknown>;
}
export const installedKey = (plugins: readonly PagePlugin[]) =>
  plugins.flatMap((p) => (p.installed ? p.build : [])).join("-");
export const pageScript = ({ name, build }: PagePlugin) =>
  `/static/plugins/${name}/${build}/web.js`;

export function pluginApi(
  name: string,
  send: (path: string, init: RequestInit) => Promise<Response>,
): Api {
  return (async (address: string, values: Record<string, unknown> = {}) => {
    const key = address.replace(" /", " /api/v1/");
    if (!Object.hasOwn(pluginRoutes, key))
      throw new Error(`Unknown API address: ${address}`);
    const route = pluginRoutes[key]!;
    const [method, template] = key.split(" ");
    const body = { ...values };
    const path = template!.replace(/\{([^}]+)\}/g, (_, field: string) => {
      const value = body[field];
      delete body[field];
      if (typeof value !== "string" || !value)
        throw new Error(`Missing ${field}`);
      return encodePathValue(value);
    });
    const query = new URLSearchParams();
    for (const field of route.query ?? []) {
      const value = body[field];
      delete body[field];
      if (value !== undefined)
        for (const entry of Array.isArray(value) ? value : [value])
          query.append(field, String(entry));
    }
    const headers = new Headers({ "x-recurse-plugin": name });
    let content: NonNullable<RequestInit["body"]> | undefined;
    if (route.body === "bytes")
      content = body.body as NonNullable<RequestInit["body"]>;
    else if (route.body === "json") {
      headers.set("content-type", "application/json");
      content = JSON.stringify(body);
    }
    const response = await send(path + (query.size ? `?${query}` : ""), {
      method,
      headers,
      body: content,
    });
    if (!response.ok) {
      const error = (await response.json().catch(() => null)) as {
        detail?: string;
      } | null;
      throw Object.assign(new Error(error?.detail ?? response.statusText), {
        status: response.status,
      });
    }
    return route.raw ? response : response.json();
  }) as Api;
}

export function useContract<Context = never>(
  active: (contract: Contract) => boolean,
  call: (
    name: string,
    method: string,
    values: unknown,
    context?: Context,
    signal?: AbortSignal,
  ) => Promise<unknown>,
) {
  return ((contract: Contract) =>
    active(contract)
      ? Object.fromEntries(
          Object.keys(contract.methods).map((method) => [
            method,
            (values: unknown, context?: Context, signal?: AbortSignal) =>
              call(contract.name, method, values, context, signal),
          ]),
        )
      : undefined) as <C extends Contract>(
    contract: C,
  ) => Calls<C, Context> | undefined;
}
