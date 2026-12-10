import { expect, test } from "bun:test";
import {
  anthropicOAuth,
  refreshAnthropicToken,
} from "../../src/auth/anthropic_oauth.ts";

test("Anthropic OAuth errors redact response bodies", async () => {
  const secret = "response-secret-should-not-escape";
  const fetcher: typeof fetch = async () =>
    new Response(secret, { status: 401 });
  await expect(
    refreshAnthropicToken("refresh", new AbortController().signal, fetcher),
  ).rejects.toThrow(new RegExp(`^(?!.*${secret}).*api\\.anthropic\\.com`));
});

test("Anthropic OAuth invalid JSON errors redact response bodies", async () => {
  const secret = "invalid-json-response-secret";
  const fetcher: typeof fetch = async () =>
    new Response(secret, { status: 200 });
  await expect(
    refreshAnthropicToken("refresh", new AbortController().signal, fetcher),
  ).rejects.toThrow(new RegExp(`^(?!.*${secret}).*api\\.anthropic\\.com`));
});

test("Anthropic OAuth rejects incomplete token responses", async () => {
  const fetcher: typeof fetch = async () =>
    new Response(JSON.stringify({}), { status: 200 });
  await expect(
    refreshAnthropicToken("refresh", new AbortController().signal, fetcher),
  ).rejects.toThrow("invalid token response");
});

test("Anthropic OAuth getApiKey returns the existing access credential", () => {
  expect(
    anthropicOAuth.getApiKey({
      refresh: "refresh",
      access: "access-token",
      expires: Date.now() + 60_000,
    }),
  ).toBe("access-token");
});

async function refreshFailure(fetcher: typeof fetch): Promise<string> {
  const error = await refreshAnthropicToken(
    "refresh",
    new AbortController().signal,
    fetcher,
  ).catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(Error);
  return (error as Error).message;
}

test("Anthropic OAuth refresh failures report status and OAuth error code only", async () => {
  const rejected = await refreshFailure(
    async () =>
      new Response(
        JSON.stringify({ error: "invalid_grant", error_description: "SECRET" }),
        { status: 400 },
      ),
  );
  expect(rejected).toContain("status=400; error=invalid_grant");
  expect(rejected).not.toContain("SECRET");

  const outage = await refreshFailure(
    async () =>
      new Response("<html>Service Unavailable</html>", { status: 503 }),
  );
  expect(outage).toEndWith("details=TokenHttpError; status=503");

  const invalidCode = await refreshFailure(
    async () =>
      new Response(JSON.stringify({ error: "Bearer sk-ant-SECRET" }), {
        status: 401,
      }),
  );
  expect(invalidCode).toEndWith("details=TokenHttpError; status=401");

  const rateLimited = await refreshFailure(
    async () =>
      new Response(
        JSON.stringify({
          type: "error",
          error: { type: "rate_limit_error", message: "SECRET" },
        }),
        { status: 429 },
      ),
  );
  expect(rateLimited).toContain("status=429; error=rate_limit_error");
  expect(rateLimited).not.toContain("SECRET");

  const timedOut = await refreshFailure(async () => {
    throw new DOMException("The operation timed out.", "TimeoutError");
  });
  expect(timedOut).toEndWith("details=TimeoutError");
});
