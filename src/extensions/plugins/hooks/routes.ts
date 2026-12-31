// Only Settings sees source. The tool lists metadata for a live agent in the caller's read reach.
import type { PluginServer } from "recurse/plugin";
import { HttpError, jsonResponse, type Address } from "recurse/requests";
import type { addresses, ApiRoutes } from "./addresses";
import type { HookFile } from "./contract";
import type { Hooks } from "./hooks";

type Routes = ApiRoutes & { "GET /api/hooks-tool/list": { reply: never } };
const reply = (files: Omit<HookFile, "source">[]) =>
  jsonResponse({ enabled: true, files }, 200, {
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
  });
export function registerHooksRoutes(plugin: PluginServer, hooks: Hooks) {
  const route: Address<Routes, keyof typeof addresses> = plugin.route;
  const list = async () => reply((await hooks.list()) satisfies HookFile[]);
  const change = async (work: () => Promise<void>) => {
    try {
      await plugin.mutate(work);
    } catch (error) {
      if (error instanceof Error && "status" in error) {
        if (error.status === 409) throw new HttpError(409, error.message);
        if (error.status === 422) throw new HttpError(400, error.message);
      }
      throw error;
    }
    return list();
  };
  route("GET /api/settings/hooks", list);
  route("POST /api/settings/hooks/file", async (ex) => {
    const { name, source } = await ex.body();
    return change(() => hooks.save(name, source));
  });
  route("POST /api/settings/hooks/delete", async (ex) => {
    const { name } = await ex.body();
    return change(() => hooks.remove(name));
  });
  route("GET /api/hooks-tool/list", async (ex) => {
    const agent = new URL(ex.request.url).searchParams.get("agent") ?? "";
    if (!ex.mayRead(agent)) throw new HttpError(404, "No such agent.");
    return reply(await hooks.listFor(agent));
  });
}
