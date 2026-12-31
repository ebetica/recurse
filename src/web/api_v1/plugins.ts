// Dispatch a plugin's calls through the same router and query parser as HTTP.
import type { OwnPlugins } from "../../extensions/plugins/own";
import { jsonDictBody, pluginState } from "../request";
import {
  type Router,
  type Exchange,
  HttpError,
  jsonResponse,
  unquote,
} from "../router";
import { v1 } from "./agents";

export function inProcess(router: Router) {
  return (path: string, init: RequestInit) => {
    const url = new URL(path, "http://localhost");
    const request = new Request(url, init);
    return router.handle({
      request,
      url,
      path: unquote(url.pathname),
      peer: null,
      client: null,
      scheme: url.protocol.slice(0, -1),
      route: null,
      params: {},
      query: {},
      bodyLimit: null,
      state: pluginState(),
      disableTimeout: () => {},
    });
  };
}
export function registerContracts(
  router: Router,
  plugins: OwnPlugins,
  access: (ex: Exchange, name: string) => { owner: boolean },
) {
  router.api(
    "POST /api/v1/plugins/{name}/{function}",
    v1(async (ex) => {
      const values = await jsonDictBody(ex);
      const name = ex.params.name!;
      const options = access(ex, name);
      try {
        return jsonResponse(
          await plugins.calls.call(name, ex.params.function!, values, {
            ...options,
            signal: ex.request.signal,
          }),
        );
      } catch (error) {
        if (
          error instanceof Error &&
          "status" in error &&
          (error.status === 403 ||
            error.status === 404 ||
            error.status === 409 ||
            error.status === 413 ||
            error.status === 422 ||
            error.status === 502 ||
            error.status === 503)
        )
          throw new HttpError(error.status, error.message);
        throw new HttpError(500, "Plugin function failed");
      }
    }),
  );
}
