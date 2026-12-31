// A sign-in continues at the same address. OpenAI subscription and platform
// credentials have independent status and sign-out, just as on the page.
import type { ApiKey, ApiReply, ProviderStatus } from "../../shared/api";
import { HttpError, type Exchange } from "../router";
import type { Register, Read } from "./account_handlers";

const providers = {
  claude: {
    status: "GET /api/pi/auth",
    start: "POST /api/pi/auth/login-url",
    code: "POST /api/pi/auth/code",
    token: "POST /api/pi/auth/token-json",
    key: "POST /api/pi/auth/api-key",
    logout: "POST /api/pi/auth/logout",
  },
  chatgpt: {
    status: "GET /api/pi/codex-auth",
    start: "POST /api/pi/codex-auth/login-url",
    code: "POST /api/pi/codex-auth/code",
    token: "POST /api/pi/codex-auth/token-json",
    logout: "POST /api/pi/codex-auth/logout",
  },
  openai: {
    status: "GET /api/pi/codex-auth",
    key: "POST /api/pi/codex-auth/api-key",
    logout: "POST /api/pi/codex-auth/api-key/remove",
  },
  muse: {
    status: "GET /api/pi/muse-auth",
    start: "POST /api/pi/muse-auth/start",
    poll: "POST /api/pi/muse-auth/poll",
    logout: "POST /api/pi/muse-auth/logout",
  },
  gemini: {
    status: "GET /api/pi/gemini-auth",
    key: "POST /api/pi/gemini-auth/api-key",
    logout: "POST /api/pi/gemini-auth/logout",
  },
  openrouter: {
    status: "GET /api/pi/openrouter-auth",
    key: "POST /api/pi/openrouter-auth/api-key",
    logout: "POST /api/pi/openrouter-auth/logout",
  },
} as const satisfies Record<string, Record<string, ApiKey>>;
const custom = {
  key: "POST /api/pi/custom-provider-auth/{name}/api-key",
  logout: "POST /api/pi/custom-provider-auth/{name}/logout",
} as const;

type Provider = ApiReply<"GET /api/v1/providers">["providers"][number];
function status(
  name: string,
  routes: object,
  value: ProviderStatus & { link?: boolean; plugin?: string },
): Provider {
  return {
    name,
    signed_in: value.configured,
    plugin: value.plugin,
    methods: value.link
      ? ["link", "device"]
      : [
          ...("start" in routes ? ["poll" in routes ? "device" : "link"] : []),
          ...("key" in routes ? ["key"] : []),
        ],
    usage_limits: value.usage_limits,
  };
}

export function registerProviders(
  register: Register,
  read: Read,
  customProviders?: () => Record<string, import("../../models").ProviderSpec>,
) {
  register("GET /api/v1/providers", async (ex) => {
    const rows: Provider[] = [];
    for (const [name, routes] of Object.entries(providers)) {
      if (name === "openai") continue;
      const value = await read(ex, routes.status);
      if ("subscription" in value) {
        rows.push(
          status("chatgpt", routes, {
            configured: !!value.subscription,
            usage_limits: value.usage_limits,
          }),
          status("openai", providers.openai, { configured: !!value.api_key }),
        );
      } else rows.push(status(name, routes, value));
    }
    const configured = await read(ex, "GET /api/pi/custom-provider-auth");
    for (const [name, value] of Object.entries(configured))
      rows.push(status(`custom:${name}`, custom, value));
    return { providers: rows };
  });
  async function change(
    ex: Exchange,
    action: string,
    code?: string,
  ): Promise<ApiReply<"POST /api/v1/providers/{name}/sign-in">> {
    const name = ex.params.name!;
    const isCustom = name.startsWith("custom:");
    if (!isCustom && !Object.hasOwn(providers, name))
      throw new HttpError(404, "Provider not found");
    if (
      isCustom &&
      (action === "start" ||
        action === "code" ||
        action === "poll" ||
        action === "cancel")
    ) {
      const plugin = customProviders?.()[name.slice(7)]?.plugin;
      const owner = ex.url.searchParams.get("plugin");
      if (owner !== null && owner !== plugin?.owner)
        throw new HttpError(409, "Provider changed");
      if (!plugin?.link) throw new HttpError(422, "Unsupported sign-in method");
      ex.disableTimeout();
      const result = await plugin
        .change(
          action,
          code,
          ex.request.signal,
          ex.url.searchParams.get("attempt") ?? undefined,
        )
        .catch(() => {
          throw new HttpError(502, "Provider sign-in failed");
        });
      return (
        result ??
        status(name, custom, {
          configured: plugin.configured(),
          link: true,
          plugin: plugin.owner,
        })
      );
    }
    const routes: Record<string, ApiKey> = isCustom
      ? custom
      : providers[name as keyof typeof providers];
    if (!Object.hasOwn(routes, action) || action === "status")
      throw new HttpError(422, "Unsupported sign-in method");
    const target = isCustom ? { ...ex, params: { name: name.slice(7) } } : ex;
    const value = (await read(target, routes[action]!)) as Record<
      string,
      unknown
    >;
    if (isCustom)
      return status(name, routes, value[target.params.name!] as ProviderStatus);
    if ("fallback" in value)
      throw new HttpError(
        429,
        "Provider rate limited sign-in. Try again later.",
      );
    if (typeof value.url === "string")
      return {
        url: value.url,
        redirect_url:
          typeof value.redirectUrl === "string" ? value.redirectUrl : undefined,
        user_code:
          typeof value.user_code === "string" ? value.user_code : undefined,
        interval:
          typeof value.interval === "number" ? value.interval : undefined,
        expires_in:
          typeof value.expires_in === "number" ? value.expires_in : undefined,
      };
    if (
      typeof value.status === "string" &&
      typeof value.interval === "number" &&
      typeof value.expires_in === "number"
    )
      return {
        status: value.status,
        interval: value.interval,
        expires_in: value.expires_in,
      };
    if ("subscription" in value)
      return status(name, routes, {
        configured: !!(name === "openai" ? value.api_key : value.subscription),
      });
    return status(name, routes, { configured: value.configured === true });
  }
  register("POST /api/v1/providers/{name}/sign-in", (ex, body) =>
    change(ex, Object.keys(body)[0] ?? "start", body.code ?? body.cancel),
  );
  register("DELETE /api/v1/providers/{name}/sign-in", async (ex) => {
    const result = await change(ex, "logout");
    if (!("signed_in" in result))
      throw new HttpError(502, "Expected sign-out status");
    return result;
  });
}
