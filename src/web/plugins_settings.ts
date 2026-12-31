// Owner-only plugin management, plugin routes and a script-free recovery page.
import type { OwnerAuth } from "../auth";
import type { OwnPlugins } from "../extensions/plugins/own";
import { requireOwner } from "./backend_keys";
import { registerPluginManagement, changePlugin } from "./api_v1";
import { apiBody, guestOf, jsonDictBody } from "./request";
import { htmlResponse } from "./request_auth";
import { IMMUTABLE_YEAR } from "../http_caching";
import { fileResponse } from "./static";
import { type Exchange, HttpError, jsonResponse, type Router } from "./router";

/** Paths that never go through a plugin, so that one can always be turned off. */
const PLUGIN_FREE =
  /^\/(?:plugins\/off|api\/settings\/plugins(?:\/own(?:\/error)?|\/install)?|api\/v1\/plugins(?:\/[^/]+)?|api\/plugins-tool\/.*|login|logout|api\/status)\/?$/;

/** Whether a request never reaches a plugin: a guest's, and those paths. */
export const pluginFree = (ex: Pick<Exchange, "path">): boolean =>
  Boolean(guestOf(ex as Exchange)) || PLUGIN_FREE.test(ex.path);

export function registerPluginsRoutes(
  router: Router,
  deps: {
    own: OwnPlugins;
    owner: Pick<OwnerAuth, "formPage" | "enabled">;
  },
) {
  const { own } = deps;
  const list = () => changePlugin(() => own.list());
  const browser = async (ex: Exchange) => {
    requireOwner(ex);
    const rows = await list();
    const signIn = own.access.hasSignIn()
      ? (await deps.owner.enabled())
        ? "password"
        : "none"
      : undefined;
    return {
      signIn,
      plugins: rows.filter((p) => !p.installed),
      own: rows.filter((p) => p.installed),
    } as const;
  };
  router.api("GET /api/settings/plugins", browser);
  registerPluginManagement(router, own, list);
  const long = { longRunning: true };
  const change = async (ex: Exchange) => {
    requireOwner(ex);
    const { name, action, on, discard } = await jsonDictBody(ex);
    if (typeof name !== "string") throw new HttpError(400, "Choose a plugin.");
    const result = await changePlugin(async () => {
      if (action === "update")
        return own.update(
          name,
          discard === undefined ? undefined : discard === true,
        );
      if (action === "remove") return own.remove(name, discard === true);
      if (action === "on" || action === "off")
        return own.turn(name, action === "on");
      if (action === undefined && typeof on === "boolean")
        return own.turn(name, on);
      throw new HttpError(400, "Choose what to do with the plugin.");
    });
    return { ...(await browser(ex)), ...result };
  };
  router.api("POST /api/settings/plugins", change, long);
  const legacy = async (ex: Exchange) => jsonResponse(await change(ex));
  router.post("/api/settings/plugins/own", legacy, long);
  router.api(
    "POST /api/settings/plugins/install",
    async (ex) => {
      requireOwner(ex);
      const { from } = await apiBody(ex);
      await changePlugin(() => own.install(String(from).trim()));
      return browser(ex);
    },
    long,
  );
  router.api("POST /api/settings/plugins/own/error", async (ex) => {
    requireOwner(ex);
    const { name, build, error, stack } = await apiBody(ex);
    own.failedOnPage(String(name), String(build), String(error), stack);
    return null;
  });
  router.get("/api/plugins-tool/errors", async (ex) =>
    jsonResponse(
      await changePlugin(() => own.errors(ex.url.searchParams.get("name"))),
    ),
  );
  router.get("/api/plugins-tool/list", async () => {
    const plugins = await list();
    return jsonResponse(
      plugins.map(({ name, on, error }) => ({ name, on, error })),
    );
  });
  router.post(
    "/api/plugins-tool/{name}/apply",
    async (ex) => {
      const name = ex.params.name!;
      return jsonResponse(
        await changePlugin(() =>
          own.apply(name, ex.url.searchParams.has("on") ? "on" : "if new"),
        ),
      );
    },
    long,
  );
  const page = async (form: string) =>
    htmlResponse(await deps.owner.formPage(() => form), 200, {
      "cache-control": "no-store",
    });
  router.get("/plugins/off", async (ex) => {
    requireOwner(ex);
    return page(
      `<form method="post"><h1>Turn off your plugins?</h1><p class="hint">Nothing is deleted. You can turn each one on again in Settings.</p><button>Turn all off</button></form>`,
    );
  });
  router.post("/plugins/off", async (ex) => {
    requireOwner(ex);
    await own.allOff();
    return page(
      `<form action="/"><h1>Your plugins are off</h1><button>Open Recurse</button></form>`,
    );
  });
  router.get("/plugins/_page/{id}/{file}", async (ex) => {
    requireOwner(ex);
    const script = own.page.script(ex.params.id!, ex.params.file!);
    if (!script || !(await Bun.file(script).exists())) throw new HttpError(404);
    return fileResponse(ex.request, script, "text/javascript", {
      "cache-control": IMMUTABLE_YEAR,
    });
  });
  router.add(
    ["GET", "POST", "PUT", "DELETE"],
    "/plugins/{name}/{path:path}",
    async (ex) => {
      requireOwner(ex);
      const { name, path } = ex.params as { name: string; path: string };
      const reply = await own.calls.handle(name, `/${path}`, ex.request);
      if (!reply) throw new HttpError(404);
      return reply;
    },
  );
}
