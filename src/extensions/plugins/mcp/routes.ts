// Existing Settings addresses, including the redirect registered with OAuth providers.
import type { Calls } from "recurse/plugin";
import { HttpError, jsonResponse, type Address } from "recurse/requests";
import { MCP_CALLBACK_PATH, type ApiRoutes, type addresses } from "./addresses";
import type { mcp } from "./contract";

type Routes = ApiRoutes &
  Record<`GET ${typeof MCP_CALLBACK_PATH}`, { reply: never }>;
const PRIVATE = {
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
};
async function run<T>(work: Promise<T>) {
  try {
    return await work;
  } catch (error) {
    if (
      error instanceof Error &&
      "status" in error &&
      typeof error.status === "number" &&
      [404, 409, 422, 502].includes(error.status)
    )
      throw new HttpError(error.status === 409 ? 409 : 400, error.message);
    throw new HttpError(400, "MCP configuration unavailable");
  }
}
function required(value: unknown, key: string) {
  if (typeof value !== "string") throw new HttpError(400, `${key} required`);
  return value;
}
export function registerMcpServerRoutes(
  route: Address<Routes, keyof typeof addresses>,
  methods: Calls<typeof mcp>,
) {
  route("GET /api/settings/mcp-servers/status", () => run(methods.list({})));
  route("POST /api/settings/mcp-servers/sign-in", async (ex) => {
    const { name, host, agent } = await ex.body();
    return run(
      methods.signIn({
        name: required(name, "name"),
        host: typeof host === "string" ? host : undefined,
        agent: typeof agent === "string" ? agent : undefined,
        origin: ex.request.headers.get("origin") ?? "",
        requestHost: ex.request.headers.get("host") ?? "",
      }),
    );
  });
  route("POST /api/settings/mcp-servers/sign-out", async (ex) =>
    run(methods.signOut({ name: required((await ex.body()).name, "name") })),
  );
  route(`GET ${MCP_CALLBACK_PATH}`, async ({ request }) => {
    try {
      const { agent } = await run(
        methods.callback({
          query: new URL(request.url).search,
          host: request.headers.get("host") ?? "",
        }),
      );
      return new Response(null, {
        status: 303,
        headers: {
          ...PRIVATE,
          location: agent ? `/#agent=${encodeURIComponent(agent)}` : "/",
        },
      });
    } catch (error) {
      const detail =
        error instanceof HttpError ? String(error.detail) : "Sign-in failed";
      return new Response(
        `<!doctype html><meta name="viewport" content="width=device-width"><title>MCP sign-in failed</title><p>MCP sign-in failed: ${Bun.escapeHTML(detail)}.</p><p><a href="/">Back to Recurse</a></p>`,
        {
          status: 400,
          headers: { ...PRIVATE, "content-type": "text/html; charset=utf-8" },
        },
      );
    }
  });
  route("POST /api/settings/mcp-servers/finish-sign-in", async (ex) =>
    run(methods.finishSignIn({ url: required((await ex.body()).url, "url") })),
  );
  route("POST /api/settings/mcp-servers/check", async (ex) =>
    jsonResponse(
      await run(
        methods.check({ name: required((await ex.body()).name, "name") }),
      ),
      202,
    ),
  );
  route("GET /api/settings/mcp-servers", () => run(methods.read({})));
  route("PUT /api/settings/mcp-servers", async (ex) =>
    run(methods.change({ text: required((await ex.body()).text, "text") })),
  );
}
