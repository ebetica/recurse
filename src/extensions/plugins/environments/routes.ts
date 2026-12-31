// Preserve the status and refusal codes consumed by the pairing command.
import { HttpError, jsonResponse, type Address } from "recurse/requests";
import { EnvironmentError, type ConfiguredEnvironments } from "./configured";
import type { ApiRoutes, addresses } from "./addresses";

async function reply(work: () => Promise<unknown>) {
  try {
    const response = jsonResponse(await work());
    response.headers.set("cache-control", "no-store");
    return response;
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
    );
  }
}

export function registerEnvironmentRoutes(
  route: Address<ApiRoutes, keyof typeof addresses>,
  environments: ConfiguredEnvironments,
) {
  route("GET /api/v1/environments", (ex) =>
    reply(() =>
      environments.overview(
        new URL(ex.request.url).searchParams.get("viewer") ?? undefined,
      ),
    ),
  );
  route("POST /api/v1/environments", (ex) =>
    reply(async () => {
      const body = await ex.body();
      function field(name: keyof typeof body) {
        const value = body[name];
        if (typeof value !== "string" || !value)
          throw new HttpError(422, `${name} is required`);
        return value;
      }
      return environments.add(field("label"), field("address"), field("token"));
    }),
  );
  route("DELETE /api/v1/environments/{label}", (ex) =>
    reply(() => environments.remove(ex.params.label!)),
  );
}
