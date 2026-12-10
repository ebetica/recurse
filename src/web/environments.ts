// Operator-only environment settings (API v1 since revision 12): list, add and
// remove the environments agents run on; a failed add says why in `code`.
// Agent-marked, loopback and backend-key requests are refused; agents use the
// safety-reviewed recurse_settings tool. The token is used once, never stored.
import { EnvironmentError, type ConfiguredEnvironments } from "../environments";
import { jsonDictBody } from "./request";
import { agentMarked, isOperator } from "./request_auth";
import type { ApiKey, ApiReply } from "../shared/api/index";
import {
  HttpError,
  jsonResponse,
  type ApiExchange,
  type ApiResult,
  type Exchange,
  type Router,
} from "./router";

function operatorOnly<K extends ApiKey>(
  handler: (ex: Exchange) => Promise<ApiReply<K>>,
): (ex: ApiExchange<K>) => Promise<ApiResult<K>> {
  return async (ex) => {
    if (agentMarked(ex) || !isOperator(ex))
      return jsonResponse(
        {
          detail: "only the operator can change environments",
          code: "forbidden",
        },
        403,
        { "cache-control": "no-store" },
      ) as ApiResult<K>;
    try {
      const response = jsonResponse(await handler(ex));
      response.headers.set("cache-control", "no-store");
      return response as ApiResult<K>;
    } catch (error) {
      if (!(error instanceof EnvironmentError || error instanceof HttpError))
        throw error;
      const status = error.status;
      return jsonResponse(
        {
          detail: error.message,
          code:
            (error instanceof EnvironmentError ? error.code : undefined) ??
            (status === 404
              ? "not_found"
              : status === 409
                ? "conflict"
                : "invalid_request"),
        },
        status,
        { "cache-control": "no-store" },
      ) as ApiResult<K>;
    }
  };
}

export function registerEnvironmentRoutes(
  router: Router,
  environments: ConfiguredEnvironments,
): void {
  router.api(
    "GET /api/v1/environments",
    operatorOnly(async () => ({ environments: environments.list() })),
  );
  router.api(
    "POST /api/v1/environments",
    operatorOnly(async (ex) => {
      const body = await jsonDictBody(ex);
      for (const name of ["label", "address", "token"])
        if (typeof body[name] !== "string" || !body[name])
          throw new HttpError(422, `${name} is required`);
      return environments.add(
        body.label as string,
        body.address as string,
        body.token as string,
      );
    }),
    { longRunning: true },
  );
  router.api(
    "DELETE /api/v1/environments/{label}",
    operatorOnly(async (ex) => environments.remove(ex.params.label!)),
    { longRunning: true },
  );
}
