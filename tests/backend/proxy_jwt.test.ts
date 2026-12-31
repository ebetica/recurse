import { afterEach, expect, test } from "bun:test";
import { webcrypto } from "node:crypto";
import { rmSync } from "node:fs";
import { buildApp, WebLogSink } from "../../src/web/app";
import { appWorld, PASSWORD } from "./web_app_support";

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

const ISSUER = "https://idp.example/oauth2/default";
const AUDIENCE = "recurse-test-client";
const enc = (value: unknown) =>
  Buffer.from(JSON.stringify(value)).toString("base64url");

type Alg = "RS256" | "ES256";

async function keyPair(alg: Alg): Promise<webcrypto.CryptoKeyPair> {
  return (await webcrypto.subtle.generateKey(
    alg === "RS256"
      ? {
          name: "RSASSA-PKCS1-v1_5",
          modulusLength: 2048,
          publicExponent: new Uint8Array([1, 0, 1]),
          hash: "SHA-256",
        }
      : { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  )) as webcrypto.CryptoKeyPair;
}

async function publicJwk(pair: webcrypto.CryptoKeyPair, kid: string) {
  return { ...(await webcrypto.subtle.exportKey("jwk", pair.publicKey)), kid };
}

async function sign(
  key: webcrypto.CryptoKey,
  header: Record<string, unknown>,
  claims: Record<string, unknown>,
): Promise<string> {
  const input = `${enc(header)}.${enc(claims)}`;
  const params =
    header.alg === "HS256"
      ? { name: "HMAC" }
      : header.alg === "ES256"
        ? { name: "ECDSA", hash: "SHA-256" }
        : { name: "RSASSA-PKCS1-v1_5" };
  const signature = await webcrypto.subtle.sign(
    params,
    key,
    new TextEncoder().encode(input),
  );
  return `${input}.${Buffer.from(signature).toString("base64url")}`;
}

function keyServer(initial: object[]) {
  const state = { keys: initial, up: true, fetches: 0 };
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch() {
      state.fetches += 1;
      return state.up
        ? Response.json({ keys: state.keys })
        : new Response("down", { status: 503 });
    },
  });
  cleanup.push(() => server.stop(true));
  return { state, url: `http://127.0.0.1:${server.port}/keys` };
}

async function start(jwksUrl: string, clock: { now: number }) {
  const { root, env } = appWorld({ password: true });
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  Object.assign(env, {
    RECURSE_PROXY_JWT_HEADER: "X-ID-Token",
    RECURSE_PROXY_JWKS_URL: jwksUrl,
    RECURSE_PROXY_JWT_ISSUER: ISSUER,
    RECURSE_PROXY_JWT_AUDIENCE: AUDIENCE,
    RECURSE_OPERATOR_LOGINS: "Alice@Corp.example",
  });
  const app = await buildApp({
    env,
    sink: new WebLogSink(() => {}),
    ownerNow: () => clock.now,
  });
  cleanup.push(() => app.instance.shutdown());
  const running = await app.serve({ port: 0 });
  cleanup.push(() => running.close());
  while (!app.instance.lifecycle.readinessSnapshot().ready) await Bun.sleep(20);
  const call = async (path: string, headers: Record<string, string> = {}) => {
    const r = await fetch(`${running.url}${path}`, { headers });
    return { status: r.status, text: await r.text() };
  };
  return { call, url: running.url };
}

test("verified proxy tokens name the owner and forged ones are refused", async () => {
  const rsa = await keyPair("RS256");
  const ec = await keyPair("ES256");
  const attacker = await keyPair("RS256");
  const evil = keyServer([await publicJwk(attacker, "evil")]);
  const idp = keyServer([
    await publicJwk(rsa, "rsa"),
    await publicJwk(ec, "ec"),
  ]);
  const clock = { now: Math.floor(Date.now() / 1000) };
  const { call } = await start(idp.url, clock);
  const claims = (extra: Record<string, unknown> = {}) => ({
    iss: ISSUER,
    aud: AUDIENCE,
    email: "alice@corp.example",
    iat: clock.now,
    exp: clock.now + 600,
    ...extra,
  });
  const as = (token: string) => call("/api/tree", { "x-id-token": token });
  for (const [alg, pair, kid] of [
    ["RS256", rsa, "rsa"],
    ["ES256", ec, "ec"],
  ] as const) {
    const token = await sign(pair.privateKey, { alg, kid }, claims());
    expect((await as(token)).status).toBe(200);
    expect(
      (await call("/api/v1/search?q=hello&all=true", { "x-id-token": token }))
        .status,
    ).toBe(200);
    expect(
      JSON.parse(
        (await call("/api/settings/sign-in", { "x-id-token": token })).text,
      ),
    ).toEqual({ proxy_login: "alice@corp.example" });
    const bob = await as(
      await sign(
        pair.privateKey,
        { alg, kid },
        claims({ email: "bob@corp.example" }),
      ),
    );
    expect(bob.status).toBe(403);
    expect(bob.text).toContain("Signed in as bob@corp.example");
  }
  const hmac = await webcrypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(JSON.stringify(await publicJwk(rsa, "rsa"))),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  for (const forged of [
    await sign(attacker.privateKey, { alg: "RS256", kid: "rsa" }, claims()),
    `${enc({ alg: "none", kid: "rsa" })}.${enc(claims())}.`,
    `${enc({ alg: "none", kid: "rsa" })}.${enc(claims())}`,
    await sign(hmac, { alg: "HS256", kid: "rsa" }, claims()),
    await sign(
      attacker.privateKey,
      { alg: "RS256", kid: "evil", jku: evil.url },
      claims(),
    ),
    await sign(
      attacker.privateKey,
      { alg: "RS256", jwk: await publicJwk(attacker, "evil") },
      claims(),
    ),
    await sign(
      rsa.privateKey,
      { alg: "RS256", kid: "rsa", crit: ["x"] },
      claims(),
    ),
    await sign(rsa.privateKey, { alg: "RS256", kid: "ec" }, claims()),
    await sign(
      rsa.privateKey,
      { alg: "RS256", kid: "rsa" },
      claims({ exp: clock.now - 61 }),
    ),
    await sign(
      rsa.privateKey,
      { alg: "RS256", kid: "rsa" },
      claims({ exp: undefined }),
    ),
    await sign(
      rsa.privateKey,
      { alg: "RS256", kid: "rsa" },
      claims({ nbf: clock.now + 120 }),
    ),
    await sign(
      rsa.privateKey,
      { alg: "RS256", kid: "rsa" },
      claims({ iss: "https://other.example" }),
    ),
    await sign(
      rsa.privateKey,
      { alg: "RS256", kid: "rsa" },
      claims({ aud: "other-client" }),
    ),
    await sign(
      rsa.privateKey,
      { alg: "RS256", kid: "rsa" },
      claims({ email_verified: false }),
    ),
  ])
    expect((await as(forged)).status).toBe(401);
  expect(evil.state.fetches).toBe(0);
  for (const extra of [
    { exp: clock.now - 30 },
    { aud: ["other-client", AUDIENCE] },
  ])
    expect(
      (
        await as(
          await sign(ec.privateKey, { alg: "ES256", kid: "ec" }, claims(extra)),
        )
      ).status,
    ).toBe(200);
  const valid = await sign(
    rsa.privateKey,
    { alg: "RS256", kid: "rsa" },
    claims(),
  );
  expect(
    (await call("/api/tree", { "x-id-token": valid, "x-recurse-agent": "a1" }))
      .status,
  ).toBe(403);
  expect((await call("/api/tree")).status).toBe(401);
});

test("proxy token keys fail closed, recover and rotate with bounded fetches", async () => {
  const first = await keyPair("RS256");
  const next = await keyPair("ES256");
  const idp = keyServer([await publicJwk(first, "k1")]);
  idp.state.up = false;
  const clock = { now: Math.floor(Date.now() / 1000) };
  const { call, url } = await start(idp.url, clock);
  const token = (pair: webcrypto.CryptoKeyPair, alg: Alg, kid: string) =>
    sign(
      pair.privateKey,
      { alg, kid },
      {
        iss: ISSUER,
        aud: AUDIENCE,
        email: "alice@corp.example",
        exp: clock.now + 600,
      },
    );
  const as = async (pair: webcrypto.CryptoKeyPair, alg: Alg, kid: string) =>
    call("/api/tree", { "x-id-token": await token(pair, alg, kid) });
  const loading = await as(first, "RS256", "k1");
  expect(loading.status).toBe(503);
  expect(loading.text).toContain("sign-in keys are loading");
  const login = await fetch(`${url}/login`, {
    method: "POST",
    redirect: "manual",
    body: new URLSearchParams({ password: PASSWORD }),
  });
  const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
  expect((await call("/api/tree", { cookie })).status).toBe(200);
  idp.state.up = true;
  clock.now += 31;
  expect((await as(first, "RS256", "k1")).status).toBe(200);
  idp.state.keys = [await publicJwk(first, "k1"), await publicJwk(next, "k2")];
  clock.now += 31;
  const fetched = idp.state.fetches;
  expect((await as(next, "ES256", "k2")).status).toBe(200);
  expect(idp.state.fetches).toBe(fetched + 1);
  clock.now += 31;
  const beforeFlood = idp.state.fetches;
  for (let i = 0; i < 100; i++)
    expect((await as(next, "ES256", `unknown-${i}`)).status).toBe(401);
  expect(idp.state.fetches).toBeLessThanOrEqual(beforeFlood + 1);
  idp.state.up = false;
  clock.now += 3600;
  const beforeOutage = idp.state.fetches;
  for (let i = 0; i < 20; i++)
    expect((await as(first, "RS256", "k1")).status).toBe(200);
  expect(idp.state.fetches).toBeLessThanOrEqual(beforeOutage + 1);
  clock.now += 24 * 3600 + 1;
  const stale = await as(first, "RS256", "k1");
  expect(stale.status).toBe(503);
  expect(stale.text).toContain("sign-in keys unavailable");
  expect((await call("/api/tree", { cookie })).status).toBe(200);
});
