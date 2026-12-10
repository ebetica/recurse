import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, createHmac } from "node:crypto";
import { request } from "node:http";
import { mkdtemp, readFile, rm, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  exchange,
  normalise,
  requestBytes,
  type CaseRequest,
} from "./http_corpus";
import { buildAuthApp, PASSWORD, type AuthApp } from "./http_auth_app";
import { parseTrustedProxies } from "../../src/trusted_proxies";
import fixture from "./fixtures/http_auth/cases.json";
import { exerciseTwoFactorSignIn } from "./http_two_factor";

interface AuthCase {
  readonly name: string;
  readonly setup?: { auth?: "env" | "none"; save_cookie?: boolean };
  readonly request: CaseRequest;
  readonly current: {
    readonly status: number;
    readonly calls: number;
    readonly body?: unknown;
    readonly validation?: string;
    readonly cookie?: "issue" | "clear" | "none";
    readonly password_value?: string;
  };
}
const CASES = fixture.cases as unknown as AuthCase[];
const REFUSED_COOKIES = new Set([
  "page without cookie",
  "api without cookie",
  "tampered cookie",
  "expired cookie",
  "garbage cookie",
  "duplicate cookie last wins",
  "saved cookie voided by rotation",
  "loopback wrong token",
  "loopback token via proxy",
  "loopback token off api",
]);

let app: AuthApp;
let dir: string;
let now: number;

beforeAll(async () => {
  now = Date.now() / 1000;
  dir = await mkdtemp(join(tmpdir(), "http-auth-"));
  app = await buildAuthApp(dir, {
    sleep: async () => {},
    now: () => now,
    port: 0,
  });
});
afterAll(async () => {
  await app.running.close();
  await rm(dir, { recursive: true, force: true });
});

async function sign(exp: number): Promise<string> {
  const creds = (await app.operator.currentCreds())!;
  const key = createHash("sha256")
    .update(new Uint8Array(Buffer.from(creds[1], "hex")))
    .update(":cookie-signing")
    .digest();
  return `${exp}.${createHmac("sha256", new Uint8Array(key)).update(String(exp)).digest("hex")}`;
}

describe("http_auth corpus", () => {
  test("requests enforce current authentication and login policy", async () => {
    let last = "";
    let saved = "";
    for (const item of CASES) {
      const callsBefore = app.calls.count;
      if (item.setup?.auth) {
        await unlink(join(dir, "auth.json")).catch(() => {});
        for (const key of Object.keys(app.envCreds)) delete app.env[key];
        if (item.setup.auth === "env") Object.assign(app.env, app.envCreds);
      }
      if (item.setup?.save_cookie) saved = await app.operator.makeToken();
      const headers: [string, string][] = [];
      for (const [name, raw] of item.request.headers ?? []) {
        let value = raw;
        if (value.includes("<cookie:valid>"))
          value = value.replace(
            "<cookie:valid>",
            await app.operator.makeToken(),
          );
        if (value.includes("<cookie:tampered>")) {
          const token = await app.operator.makeToken();
          value = value.replaceAll(
            "<cookie:tampered>",
            token.slice(0, -1) + (token.at(-1) !== "0" ? "0" : "1"),
          );
        }
        if (value.includes("<cookie:expired>"))
          value = value.replaceAll(
            "<cookie:expired>",
            await sign(Math.floor(now) - 10),
          );
        value = value
          .replaceAll("<cookie:last>", last)
          .replaceAll("<cookie:saved>", saved);
        if (value.includes("<loopback>")) {
          const published = JSON.parse(
            await readFile(join(dir, "server.json"), "utf8"),
          );
          value = value.replaceAll("<loopback>", published.token);
        }
        headers.push([name, value]);
      }
      const raw = await exchange(
        app.running.port,
        requestBytes({ ...item.request, headers }),
      );
      const match = /set-cookie: chat_auth=(\d+\.[0-9a-f]{64})/i.exec(
        Buffer.from(raw).toString("latin1"),
      );
      if (match) last = match[1]!;
      const response = normalise(raw, item.request.method);
      if (REFUSED_COOKIES.has(item.name))
        expect(response.status, item.name).toBe(401);
      if (
        (item.name.startsWith("cross-site") &&
          item.name !== "cross-site get passes") ||
        [
          "sec-fetch-site cross-site",
          "duplicate sec-fetch-site cross-site first",
          "open mode csrf still applies",
          "loopback token",
        ].includes(item.name)
      )
        expect(response.status, item.name).toBe(403);
      if (
        [
          "api with valid cookie",
          "issued cookie authenticates",
          "reissued cookie works",
        ].includes(item.name)
      )
        expect(response.status, item.name).toBe(200);
      const current = item.current;
      expect(response.status, item.name).toBe(current.status);
      expect(app.calls.count - callsBefore, item.name).toBe(current.calls);
      if (current.body) expect(response.body, item.name).toEqual(current.body);
      if (current.validation) {
        const detail = (
          response.body as { json: { detail: { type: string }[] } }
        ).json.detail;
        expect(detail[0]?.type, item.name).toBe(current.validation);
      }
      if (
        [
          "service foreign cid",
          "service missing cid",
          "service read foreign",
        ].includes(item.name)
      )
        expect(response.body, item.name).toEqual({
          json: { detail: "conversation not found" },
        });
      if (response.status === 405)
        expect(response.headers.allow, item.name).toBe("POST");
      if (response.status === 429 && item.request.path === "/login")
        expect(response.headers["retry-after"], item.name).toMatch(
          /^[1-9]\d*$/,
        );
      if (response.status === 303)
        expect(response.headers.location, item.name).toBe("/");
      if (current.cookie === "issue" || current.cookie === "clear") {
        const cookie = response.headers["set-cookie"] ?? "";
        for (const flag of ["HttpOnly", "Secure", "SameSite=lax", "Path=/"])
          expect(cookie, item.name).toContain("; " + flag);
        if (current.cookie === "issue") {
          expect(cookie, item.name).toMatch(/^chat_auth=\d+\.[0-9a-f]{64};/);
          expect(cookie, item.name).toContain("; Max-Age=2592000;");
          expect(await app.operator.checkToken(match?.[1]), item.name).toBe(
            true,
          );
        } else {
          expect(cookie, item.name).toContain('chat_auth="";');
          expect(cookie, item.name).toContain("; Max-Age=0;");
        }
      }
      if (current.cookie === "none")
        expect(response.headers["set-cookie"], item.name).toBeUndefined();
      if (item.request.path === "/api/password" && current.status === 200) {
        const stored = JSON.parse(
          await readFile(join(dir, "auth.json"), "utf8"),
        );
        expect(Object.keys(stored).sort(), item.name).toEqual(["hash", "salt"]);
        expect(stored.salt, item.name).toMatch(/^[0-9a-f]{32}$/);
        expect(stored.hash, item.name).toMatch(/^[0-9a-f]{64}$/);
      }
      if (current.password_value !== undefined) {
        const value = /name="password"\s+value="([^"]*)"/.exec(
          Buffer.from(raw).toString("utf8"),
        )?.[1];
        expect(value, item.name).toBe(current.password_value);
      }
    }
    await exerciseTwoFactorSignIn();
    expect(CASES).toHaveLength(114);
    expect(CASES.filter((c) => c.current.body)).toHaveLength(82);
    expect(CASES.filter((c) => c.current.cookie)).toHaveLength(8);
    expect(CASES.filter((c) => c.current.calls === 1)).toHaveLength(20);
    expect(CASES.filter((c) => c.current.cookie === "issue")).toHaveLength(6);
    expect(CASES.filter((c) => c.current.validation)).toHaveLength(5);
    expect(
      CASES.filter((c) => c.current.password_value !== undefined),
    ).toHaveLength(4);
  }, 120_000);

  // Regression: #3020 HTTP login cookies must work without weakening HTTPS cookies.
  test("login, password rotation and logout omit Secure only for explicit HTTP", async () => {
    const isolated = await buildAuthApp(join(dir, "cookie-schemes"), {
      sleep: async () => {},
      port: 0,
    });
    const untrusted = await buildAuthApp(join(dir, "untrusted-proxy"), {
      sleep: async () => {},
      port: 0,
      trustedProxies: parseTrustedProxies("10.0.0.0/8"),
    });
    const cases: {
      app: AuthApp;
      secure: boolean;
      origin?: "http" | "https";
      forwardedProto?: string;
      forwarded?: Record<string, string>;
    }[] = [
      { app: isolated, secure: false, origin: "http" },
      {
        app: isolated,
        secure: true,
        origin: "http",
        forwardedProto: "https",
      },
      {
        app: untrusted,
        secure: true,
        origin: "https",
        forwardedProto: "http",
      },
      { app: untrusted, secure: true, forwardedProto: "http" },
      {
        app: untrusted,
        secure: true,
        origin: "http",
        forwardedProto: "https",
      },
      {
        app: untrusted,
        secure: true,
        origin: "http",
        forwardedProto: "http",
      },
      {
        app: untrusted,
        secure: true,
        origin: "http",
        forwardedProto: "http, https",
      },
      {
        app: untrusted,
        secure: true,
        origin: "http",
        forwarded: { forwarded: "for=203.0.113.1;proto=https" },
      },
      {
        app: untrusted,
        secure: true,
        origin: "http",
        forwarded: { forwarded: 'for=203.0.113.1;proto="http"' },
      },
      {
        app: untrusted,
        secure: true,
        origin: "http",
        forwarded: { forwarded: "for=203.0.113.1" },
      },
      {
        app: untrusted,
        secure: true,
        origin: "http",
        forwarded: { forwarded: 'for=203.0.113.1;ext="x;proto=http;y"' },
      },
      {
        app: untrusted,
        secure: true,
        origin: "http",
        forwarded: { "x-forwarded-ssl": "on" },
      },
    ];
    try {
      for (const {
        app: current,
        secure,
        origin,
        forwardedProto,
        forwarded,
      } of cases) {
        await current.operator.setPassword(PASSWORD);
        const base = `http://127.0.0.1:${current.running.port}`;
        const headers: Record<string, string> = { ...forwarded };
        if (origin)
          headers.origin = `${origin}://127.0.0.1:${current.running.port}`;
        if (forwardedProto) headers["x-forwarded-proto"] = forwardedProto;
        const login = await fetch(base + "/login", {
          method: "POST",
          redirect: "manual",
          headers,
          body: new URLSearchParams({ password: PASSWORD }),
        });
        expect(login.status).toBe(303);
        const issued = login.headers.get("set-cookie")!;
        expect(issued.includes("; Secure")).toBe(secure);
        for (const flag of ["HttpOnly", "SameSite=lax", "Path=/"])
          expect(issued).toContain("; " + flag);
        const changed = await fetch(base + "/api/password", {
          method: "POST",
          headers: {
            ...headers,
            cookie: issued.split(";")[0]!,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            current: PASSWORD,
            new: PASSWORD + "-changed",
          }),
        });
        expect(changed.status).toBe(200);
        const rotated = changed.headers.get("set-cookie")!;
        expect(rotated.includes("; Secure")).toBe(secure);
        const logout = await fetch(base + "/logout", {
          method: "POST",
          headers: { ...headers, cookie: rotated.split(";")[0]! },
        });
        expect(logout.status).toBe(200);
        const cleared = logout.headers.get("set-cookie")!;
        expect(cleared.includes("; Secure")).toBe(secure);
        expect(cleared).toContain("; Max-Age=0;");
      }
    } finally {
      await Promise.all([isolated.running.close(), untrusted.running.close()]);
    }
  }, 30_000);

  // Regression: #4050 trusted proxies were one fixed address, never a configurable range
  test("forwarding headers count only from configured trusted proxy ranges", async () => {
    const remote = await buildAuthApp(join(dir, "remote-proxies"), {
      port: 0,
      trustedProxies: parseTrustedProxies("10.0.0.0/8, fd00::/8"),
    });
    const ranged = await buildAuthApp(join(dir, "ranged-proxies"), {
      port: 0,
      host: "::",
      trustedProxies: parseTrustedProxies("127.0.0.0/8, fd00::/8"),
    });
    const neighbour = await buildAuthApp(join(dir, "neighbour-proxy"), {
      port: 0,
      host: "127.0.0.2",
      trustedProxies: parseTrustedProxies("127.0.0.2"),
    });
    const loopbackOnly = await buildAuthApp(join(dir, "loopback-proxies"), {
      port: 0,
      host: "::",
    });
    try {
      const send = async (
        app: AuthApp,
        root: string,
        method: string,
        headers: Record<string, string>,
        address = "127.0.0.1",
      ) => {
        const published = JSON.parse(
          await readFile(join(dir, root, "server.json"), "utf8"),
        );
        const [status, body] = await new Promise<[number, string]>(
          (resolve, reject) =>
            request(
              {
                host: address,
                localAddress: address,
                port: app.running.port,
                path: "/api/tree",
                method,
                headers: { "x-loopback-token": published.token, ...headers },
              },
              (response) => {
                let text = "";
                response.on("data", (chunk) => (text += chunk));
                response.on("end", () => resolve([response.statusCode!, text]));
              },
            )
              .on("error", reject)
              .end(),
        );
        return [status, body.includes("web_only")];
      };
      const loopback = [403, true];
      const refused = [401, false];
      const xff = (value: string) => ({ "x-forwarded-for": value });
      expect(
        await send(remote, "remote-proxies", "GET", xff("203.0.113.9")),
      ).toEqual(loopback);
      expect(
        await send(ranged, "ranged-proxies", "GET", xff("203.0.113.9")),
      ).toEqual(refused);
      expect(
        await send(ranged, "ranged-proxies", "GET", xff("127.0.0.1, fd00::7")),
      ).toEqual(loopback);
      expect(
        await send(
          loopbackOnly,
          "loopback-proxies",
          "GET",
          xff("127.0.0.1, fd00::7"),
        ),
      ).toEqual(refused);
      expect(
        await send(loopbackOnly, "loopback-proxies", "GET", xff("203.0.113.9")),
      ).toEqual(refused);
      expect(
        await send(
          neighbour,
          "neighbour-proxy",
          "GET",
          xff("127.0.0.1"),
          "127.0.0.2",
        ),
      ).toEqual(refused);
      const proxied = {
        origin: "https://recurse.example",
        "x-forwarded-host": "recurse.example",
      };
      expect(await send(ranged, "ranged-proxies", "POST", proxied)).toEqual(
        loopback,
      );
      expect(await send(remote, "remote-proxies", "POST", proxied)).toEqual([
        403,
        false,
      ]);
      expect(
        await send(ranged, "ranged-proxies", "POST", {
          origin: "https://recurse.example",
        }),
      ).toEqual([403, false]);
    } finally {
      await Promise.all(
        [remote, ranged, neighbour, loopbackOnly].map((app) =>
          app.running.close(),
        ),
      );
    }
  });
});
