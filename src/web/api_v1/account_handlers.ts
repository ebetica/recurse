// Adapt the page's registered handlers without another HTTP request. Keep the
// original exchange for caller identity, session rotation and request limits.
import { Value } from "typebox/value";
import { accountRoutes } from "../../shared/api_v1_schema";
import {
  apiRoute,
  type ApiKey,
  type ApiResponse,
  type ApiReply,
  type ApiBody,
} from "../../shared/api";
import { jsonDictBody } from "../request";
import {
  HttpError,
  jsonResponse,
  type Router,
  type Exchange,
  type ApiResult,
} from "../router";
import { endpoint } from "./endpoint";

type Key = keyof typeof accountRoutes;
export type Register = ReturnType<typeof accountHandlers>["register"];
export type Read = <K extends ApiKey>(
  ex: Exchange,
  key: K,
) => Promise<ApiReply<K>>;

export function accountHandlers(router: Router) {
  const twin = async <K extends ApiKey>(ex: Exchange, key: K) => {
    const { method, path } = apiRoute(key);
    const found = router.match(method, path);
    if (!found?.full || found.route.path !== path)
      throw new Error(`Missing route ${key}`);
    if (found.route.longRunning) ex.disableTimeout();
    return (await found.route.handler(ex)) as ApiResponse<K>;
  };
  const read: Read = async (ex, key) => (await twin(ex, key)).json();
  const register = <K extends Key>(
    key: K,
    handler: (
      ex: Exchange,
      body: ApiBody<K>,
    ) => Promise<ApiReply<K> | Response>,
  ) => {
    const schema = accountRoutes[key];
    const serve = endpoint(async (ex) => {
      try {
        let body;
        if ("request" in schema) {
          const request = { ...ex, request: ex.request.clone() };
          body =
            key === "DELETE /api/v1/plugins/{name}"
              ? ((await jsonDictBody(request, false)) ?? {})
              : await jsonDictBody(request);
          if (!Value.Check(schema.request, body))
            throw new HttpError(422, "Invalid request fields");
        }
        const result = await handler(ex, body as ApiBody<K>);
        return result instanceof Response ? result : jsonResponse(result);
      } catch (error) {
        if (
          error instanceof HttpError &&
          error.status === 502 &&
          ex.path.startsWith("/api/v1/providers/")
        )
          throw new HttpError(502, "Provider sign-in failed");
        if (
          error instanceof HttpError &&
          (error.status === 400 || typeof error.detail !== "string")
        )
          throw new HttpError(
            error.status === 400 ? 422 : error.status,
            typeof error.detail === "string"
              ? error.detail
              : "Invalid request body",
          );
        throw error;
      }
    });
    router.api(key, (ex) => serve(ex) as Promise<ApiResult<K>>);
  };

  return { register, twin, read };
}
