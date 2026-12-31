import { repositories } from "./fixtures/instance/world";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { ApiKeys, apiKeyAllowed } from "../../src/auth";
import { buildApp, WebLogSink, type App } from "../../src/web/app";
import { startServer, type RunningServer } from "../../src/http_server";
import { jsonResponse } from "../../src/web/router";
import { loopbackAudience } from "../../src/web/route_audience";
import * as artifacts from "../../src/extensions/plugins/artifacts";
import { appWorld, PASSWORD } from "./web_app_support";
import { until } from "./fixtures/durable_host/host";
import audiences from "./fixtures/loopback_routes.json";

const PUBLIC = new Map([
  ["POST /login", 401],
  ["GET /app-icon", 404],
  ["HEAD /app-icon", 404],
  ["GET /manifest.webmanifest", 200],
  ["GET /shared/{link}", 200],
  ["POST /shared/{link}/session", 403],
  ["HEAD /manifest.webmanifest", 200],
  ...[
    "app-icon-192.png",
    "app-icon-512.png",
    "app-icon-maskable-192.png",
    "app-icon-maskable-512.png",
    "app-icon.svg",
    "apple-touch-icon.png",
    "favicon-32.png",
    "favicon-dark-32.png",
    "favicon.svg",
  ].map((name) => [`HEAD /static/brand/${name}`, 200] as const),
]);
const MUTATING = new Set(["POST", "PUT", "DELETE", "PATCH"]);

let root = "";
let app: App;
let running: RunningServer;
let reached = 0;

beforeAll(async () => {
  const world = appWorld({ password: true });
  root = world.root;
  app = await buildApp({
    env: world.env,
    sink: new WebLogSink(() => {}),
  });
  app.router.post("/api/late-route", async () => {
    reached++;
    return jsonResponse({ ok: true });
  });
  running = startServer({
    handler: app.handler,
    logger: app.instance.log.agents,
  });
});
afterAll(async () => {
  await running?.server.stop(true);
  await app?.instance.shutdown();
  if (root) rmSync(root, { recursive: true, force: true });
});

const concrete = (template: string) =>
  template.replace(/\{(\w+):path\}/g, "a/b").replace(/\{(\w+)\}/g, "abc123");

function routeKeys(): string[] {
  const keys: string[] = [];
  for (const route of app.router.routes())
    for (const method of route.methods) keys.push(`${method} ${route.path}`);
  return keys;
}

// Feature: #2926 Loopback scripts use v1; bundled tools retain their internal routes.
test("loopback audiences classify every registered route and restrict scripts", async () => {
  const token = JSON.parse(
    readFileSync(join(root, "data", "server.json"), "utf8"),
  ).token as string;
  const baseHeaders = {
    "x-loopback-token": token,
    cookie: "recurse_name=Owner",
  };
  const routes = app.router
    .routes()
    .filter((route) => route.path !== "/api/late-route");
  const inventory = routes
    .flatMap((route) =>
      route.methods.map(
        (method) =>
          `${method} ${route.path} ${loopbackAudience(method, concrete(route.path))}`,
      ),
    )
    .sort();
  expect(inventory).toEqual(audiences);
  for (const route of routes) {
    if (!route.path.startsWith("/api/")) continue;
    for (const method of route.methods) {
      const path = concrete(route.path);
      const audience = loopbackAudience(method, path);
      if (audience === "public" || audience === "v1") continue;
      const response = await fetch(`${running.url}${path}`, {
        method,
        redirect: "manual",
        headers: { ...baseHeaders, "content-type": "application/json" },
        body: method === "GET" || method === "HEAD" ? undefined : "{}",
      });
      expect([method, route.path, response.status]).toEqual([
        method,
        route.path,
        403,
      ]);
    }
  }
  for (const path of [
    "/api/status",
    "/api/version",
    "/api/v1/version",
    "/api/v1/schema",
  ])
    expect(
      (await fetch(`${running.url}${path}`, { headers: baseHeaders })).status,
    ).toBe(200);
  const index = "/api/subagent-tool/conversations";
  for (const marker of ["", "unknown", "subagent, worktree"]) {
    const response = await fetch(`${running.url}${index}`, {
      headers: { ...baseHeaders, "x-recurse-bundled-tool": marker },
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: "web_only" });
  }
  const duplicate = new Headers([
    ["x-loopback-token", token],
    ["x-recurse-bundled-tool", "subagent"],
    ["x-recurse-bundled-tool", "worktree"],
  ]);
  expect(
    (await fetch(`${running.url}${index}`, { headers: duplicate })).status,
  ).toBe(403);
  expect(
    (
      await fetch(`${running.url}${index}/`, {
        headers: baseHeaders,
        redirect: "manual",
      })
    ).status,
  ).toBe(403);
  expect(
    (await fetch(`${running.url}/api/v1/../tree`, { headers: baseHeaders }))
      .status,
  ).toBe(403);
  const bundled = await fetch(`${running.url}${index}`, {
    headers: { ...baseHeaders, "x-recurse-bundled-tool": "worktree" },
  });
  expect(bundled.status).not.toBe(403);
  const web = await fetch(`${running.url}/api/tree`, { headers: baseHeaders });
  expect(await web.json()).toEqual({
    detail: "web app only: use /api/v1 or tools/subagent.ts",
    code: "web_only",
  });
  const login = await fetch(`${running.url}/login`, {
    method: "POST",
    redirect: "manual",
    body: new URLSearchParams({ password: PASSWORD }),
  });
  expect(login.status).toBe(303);
  const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
  expect(
    (
      await fetch(`${running.url}/api/tree`, {
        headers: { ...baseHeaders, cookie },
      })
    ).status,
  ).not.toBe(403);
  expect(
    (
      await fetch(`${running.url}/api/conversations/abc123/unread`, {
        method: "POST",
        headers: { cookie, "x-recurse-agent": "abc123" },
      })
    ).status,
  ).toBe(403);
  expect(
    (
      await fetch(`${running.url}/api/late-route`, {
        method: "POST",
        headers: { ...baseHeaders, "x-recurse-bundled-tool": "subagent" },
      })
    ).status,
  ).toBe(403);
  expect(reached).toBe(0);
  const openWorld = appWorld();
  const openApp = await buildApp({
    env: openWorld.env,
    sink: new WebLogSink(() => {}),
  });
  const openServer = startServer({
    handler: openApp.handler,
    logger: openApp.instance.log.agents,
  });
  try {
    const openToken = JSON.parse(
      readFileSync(join(openWorld.root, "data", "server.json"), "utf8"),
    ).token as string;
    expect((await fetch(`${openServer.url}/api/tree`)).status).not.toBe(403);
    expect(
      (
        await fetch(`${openServer.url}/api/tree`, {
          headers: { "x-loopback-token": openToken },
        })
      ).status,
    ).toBe(403);
  } finally {
    await openServer.server.stop(true);
    await openApp.instance.shutdown();
    rmSync(openWorld.root, { recursive: true, force: true });
  }
});

test("every route without a credential is refused, except PUBLIC", async () => {
  const keys = routeKeys();
  expect(keys).toContain("POST /api/late-route");
  const claims: Record<string, string>[] = [
    {},
    { cookie: "recurse_name=Owner", "x-recurse-person-name": "Owner" },
  ];
  for (const route of app.router.routes())
    for (const [method, claim] of route.methods.flatMap((method) =>
      claims.map((claim) => [method, claim] as const),
    )) {
      const key = `${method} ${route.path}`;
      const response = await fetch(`${running.url}${concrete(route.path)}`, {
        method,
        redirect: "manual",
        headers: { "content-type": "application/json", ...claim },
        body: method === "GET" || method === "HEAD" ? undefined : "{}",
      });
      const text = await response.text();
      if (PUBLIC.has(key)) {
        expect([key, response.status]).toEqual([key, PUBLIC.get(key)!]);
        if (key === "POST /login") expect(text).toContain("Wrong password");
        continue;
      }
      expect(text).not.toContain("Wrong password");
      expect([key, response.status]).toEqual([key, 401]);
    }
  expect(reached).toBe(0);
});

test("every mutating route refuses a cross-site request before auth", async () => {
  for (const route of app.router.routes())
    for (const method of route.methods) {
      if (!MUTATING.has(method)) continue;
      const key = `${method} ${route.path}`;
      const response = await fetch(`${running.url}${concrete(route.path)}`, {
        method,
        redirect: "manual",
        headers: {
          origin: "https://evil.example",
          "content-type": "application/json",
        },
        body: "{}",
      });
      const text = await response.text();
      expect([key, response.status]).toEqual([key, 403]);
      expect(text).toContain("cross-site request blocked");
    }
  expect(reached).toBe(0);
});

test("an API key passes the auth layer only on its allowlisted v1 routes", async () => {
  const { key } = await new ApiKeys(join(root, "data")).mint("boundary", {
    agents: "abc123",
    root_created: 1,
  });
  const allowed: string[] = [];
  for (const route of app.router.routes())
    for (const method of route.methods) {
      const key_ = `${method} ${route.path}`;
      const path = concrete(route.path);
      const response = await fetch(`${running.url}${path}`, {
        method,
        redirect: "manual",
        headers: {
          authorization: `Bearer ${key}`,
          cookie: "recurse_name=Owner",
          "content-type": "application/json",
        },
        body: method === "GET" || method === "HEAD" ? undefined : "{}",
      });
      const text = await response.text();
      if (apiKeyAllowed(method, path)) {
        allowed.push(key_);
        expect([key_, text]).not.toEqual([
          key_,
          JSON.stringify({
            detail: "API key not allowed here",
            code: "forbidden",
          }),
        ]);
        continue;
      }
      expect([key_, response.status]).toEqual([key_, 403]);
      if (method !== "HEAD")
        expect([key_, JSON.parse(text)]).toEqual([
          key_,
          { detail: "API key not allowed here", code: "forbidden" },
        ]);
    }
  expect(allowed.sort()).toEqual([
    "GET /api/v1/agents",
    "GET /api/v1/agents/{id}",
    "GET /api/v1/agents/{id}/idle",
    "GET /api/v1/agents/{id}/messages",
    "GET /api/v1/schema",
    "GET /api/v1/version",
    "POST /api/v1/agents",
    "POST /api/v1/agents/tags",
    "POST /api/v1/agents/{id}/compact",
    "POST /api/v1/agents/{id}/messages",
  ]);
  expect(reached).toBe(0);
});

let guestRoot = "";
let guestApp: App;
let served: RunningServer;

beforeAll(async () => {
  const world = appWorld({ password: true });
  guestRoot = world.root;
  guestApp = await buildApp({ env: world.env, sink: new WebLogSink(() => {}) });
  guestApp.router.post("/api/late-route", async () => {
    reached++;
    return jsonResponse({ ok: true });
  });
  served = await guestApp.serve({ port: 0 });
  await until(() => guestApp.instance.lifecycle.readinessSnapshot().ready);
});
afterAll(async () => {
  await served?.close();
  if (guestRoot) rmSync(guestRoot, { recursive: true, force: true });
});

const GUEST_READS = [
  "",
  "/attachments/{attachment_id}",
  "/attachments/{attachment_id}/preview",
  "/attachments/{attachment_id}/thumbnail",
  "/context-usage",
  "/diff",
  "/diff/candidates",
  "/diff/files",
  "/events",
  "/files",
  "/files/{storage}/{attachment_id}/preview",
  "/path-image",
  "/prompt",
  "/prs",
  "/skills",
  "/thinking",
  "/token-usage",
  "/tool-details/{artifact_id}",
  "/tool-details/{artifact_id}/raw",
  "/tree",
  "/tree/file",
  "/tree/raw",
  "/tree/search",
  "/turn-prompt",
  "/view",
]
  .map((tail) => `GET /api/conversations/{cid}${tail}`)
  .concat(
    "GET /api/v1/agents/{id}/events",
    "GET /api/v1/agents/{id}/prompt",
    "GET /api/v1/agents/{id}/tool-calls/{call}",
    "GET /api/v1/agents/{id}/usage",
  );
const GUEST_WRITES = [
  "PUT /api/v1/agents/{id}/files/{path:path}",
  "DELETE /api/artifacts/{artifact_id}/comments/{comment_id}",
  "DELETE /api/attachments/{name}",
  "DELETE /api/conversations/{cid}/attachment-crops/{key}",
  "GET /api/conversations/{cid}/attachment-crops",
  "GET /name",
  "PATCH /api/conversations/{cid}/diff/base",
  "POST /api/artifacts/{artifact_id}/comments",
  "POST /api/artifacts/{artifact_id}/comments/send",
  "POST /api/attachments",
  "POST /api/conversations/{cid}/deliver",
  "POST /name",
  "PUT /api/artifacts/{artifact_id}/comments/{comment_id}",
  "PUT /api/attachments/{name}",
  "PUT /api/conversations/{cid}/tree/file",
];
const GUEST_ALLOWED = [
  "GET /api/v1/agents/{id}/files",
  "GET /api/v1/agents/{id}/files/{path:path}",
  "HEAD /api/v1/agents/{id}/files/{path:path}",
  "GET /",
  "GET /api/access",
  "GET /api/artifacts",
  "GET /api/artifacts/revision",
  "GET /api/artifacts/{artifact_id}/comments",
  "GET /api/artifacts/{artifact_id}/file",
  "GET /api/artifacts/{artifact_id}/page",
  "GET /api/artifacts/{artifact_id}/versions",
  "GET /api/status",
  "GET /api/tree",
  "GET /api/tree/events",
  "GET /api/version",
  "GET /c/{cid}",
  "GET /static/{path:path}",
  ...GUEST_READS,
  ...[
    "/attachments/{attachment_id}",
    "/attachments/{attachment_id}/preview",
    "/attachments/{attachment_id}/thumbnail",
    "/path-image",
    "/tree/raw",
  ].map((tail) => `HEAD /api/conversations/{cid}${tail}`),
].sort();

async function ownerCookie(url: string): Promise<string> {
  const login = await fetch(`${url}/login`, {
    method: "POST",
    redirect: "manual",
    body: new URLSearchParams({ password: PASSWORD }),
  });
  return login.headers.get("set-cookie")!.split(";")[0]!;
}

async function shareLink(
  url: string,
  cookie: string,
  body: Record<string, unknown>,
): Promise<Response> {
  return fetch(`${url}/api/settings/share-links`, {
    method: "POST",
    headers: { cookie, origin: url, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function exchange(
  url: string,
  path: string,
  headers: Record<string, string> = {},
  body = "",
): Promise<Response> {
  const [linkPath, secret] = path.split("#");
  return fetch(`${url}${linkPath}/session`, {
    method: "POST",
    headers: { origin: url, "content-type": "application/json", ...headers },
    body: body || JSON.stringify({ secret }),
  });
}

const guestCookieOf = (response: Response) =>
  response.headers.get("set-cookie")!.split(";")[0]!;

async function guestAgent(
  title: string,
  permissions?: unknown,
  place: { parent?: string; side?: boolean } = {},
) {
  return String(
    (
      await guestApp.instance.create.create({
        title,
        ...place,
        ...(permissions ? { permissions } : {}),
      } as Parameters<typeof guestApp.instance.create.create>[0])
    ).id,
  );
}

function addLegacyDrafts(
  path: string,
  drafts: (stored: Record<string, unknown>[]) => Record<string, unknown>[],
) {
  const saved = JSON.parse(readFileSync(path, "utf8"));
  saved.comments.push(
    ...drafts(saved.comments).map((item) => ({
      ...item,
      status: "draft",
      rev: 1,
    })),
  );
  writeFileSync(path, JSON.stringify(saved));
}

// Feature: #4053 a share-link guest reaches only reads of its subtree, and writes only on messaging links.
test("a guest cookie passes the auth layer only on subtree reads, and writes on messaging links", async () => {
  const cookie = await ownerCookie(served.url);
  const agent = await guestAgent("Shared");
  const created = await shareLink(served.url, cookie, {
    label: "demo",
    agent,
  });
  expect(created.status).toBe(200);
  const link = (await created.json()) as { id: string; path: string };
  expect(link.path).toMatch(/^\/shared\/[a-f0-9]{16}#[a-f0-9]{64}$/);
  const swapped = await exchange(served.url, link.path);
  expect(swapped.status).toBe(200);
  expect(await swapped.json()).toEqual({
    role: "guest",
    open: `/#agent=${agent}`,
  });
  const setCookie = swapped.headers.get("set-cookie")!;
  expect(setCookie).toContain("recurse_guest=g1.");
  expect(setCookie).toContain("HttpOnly");
  expect(setCookie).toContain("Path=/;");
  expect(setCookie).toContain("SameSite=lax");
  expect(Number(/Max-Age=(\d+)/.exec(setCookie)![1])).toBeLessThanOrEqual(
    7 * 86400,
  );
  const guest = guestCookieOf(swapped);
  const again = await exchange(served.url, link.path, { cookie: guest });
  expect(guestCookieOf(again).split(".")[2]).toBe(guest.split(".")[2]);

  const sweep = async (cookie: string) => {
    const allowed: string[] = [];
    for (const route of guestApp.router.routes())
      for (const method of route.methods) {
        const key = `${method} ${route.path}`;
        if (PUBLIC.has(key) || route.path.startsWith("/shared/")) continue;
        const response = await fetch(`${served.url}${concrete(route.path)}`, {
          method,
          redirect: "manual",
          headers: {
            cookie,
            origin: served.url,
            "content-type": "application/json",
          },
          body: method === "GET" || method === "HEAD" ? undefined : "{}",
        });
        if (response.headers.get("content-type")?.includes("event-stream")) {
          await response.body?.cancel();
          allowed.push(key);
          continue;
        }
        const text = await response.text();
        if (response.status !== 403) {
          allowed.push(key);
          continue;
        }
        if (method !== "HEAD")
          expect([key, JSON.parse(text).code]).toEqual([key, "guest_refused"]);
      }
    return allowed.sort();
  };
  for (const named of [guest, `${guest}; recurse_name=Owner`])
    expect(await sweep(named)).toEqual(GUEST_ALLOWED);
  const talker = await guestAgent("Talk", {
    name: "guest-safe",
    set: { tools: ["artifact"], messages: "tree", subagents: "none" },
  });
  const talk = (await (
    await shareLink(served.url, cookie, {
      label: "talk",
      agent: talker,
      can_message: true,
    })
  ).json()) as { path: string };
  const messaging = guestCookieOf(await exchange(served.url, talk.path));
  for (const named of [messaging, `${messaging}; recurse_name=Owner`])
    expect(await sweep(named)).toEqual(
      [...GUEST_ALLOWED, ...GUEST_WRITES].sort(),
    );
  expect(reached).toBe(0);

  writeFileSync(join(guestRoot, "talk.md"), "# Notes\n\nhi\n");
  const doc = await artifacts.create(repositories(guestApp.instance), {
    owner: talker,
    title: "Notes",
    source: join(guestRoot, "talk.md"),
  });
  const talkGuest = guestCookieOf(await exchange(served.url, talk.path));
  const comments = (who: string, method = "GET", body?: unknown, tail = "") =>
    fetch(
      `${served.url}/api/artifacts/${doc.id}/comments${tail}agent=${talker}`,
      {
        method,
        headers: {
          cookie: who,
          origin: served.url,
          "content-type": "application/json",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      },
    );
  const listed = async (who: string) =>
    (
      (await (await comments(who, "GET", undefined, "?")).json()) as {
        comments: unknown[];
      }
    ).comments;
  const made = (await (
    await comments(
      talkGuest,
      "POST",
      { version: doc.version, quote: "hi", text: "Why?" },
      "?",
    )
  ).json()) as { id: string; rev: number; mine: boolean };
  expect(made).toMatchObject({ rev: 1, mine: true });
  const reader = `guest.${talkGuest.split(".")[2]}`;
  const note = { version: doc.version, quote: "hi", text: "Another guest's" };
  for (const [as, method, body, status] of [
    [reader, "GET", undefined, 200],
    ["guest.0123456789abcdef", "GET", undefined, 412],
    ["guest.0123456789abcdef", "POST", note, 412],
    ["operator", "POST", note, 412],
  ] as const)
    expect(
      (await comments(talkGuest, method, body, `?reader=${as}&`)).status,
    ).toBe(status);
  const delivered = await fetch(
    `${served.url}/api/conversations/${talker}/deliver`,
    {
      method: "POST",
      headers: {
        cookie: talkGuest,
        origin: served.url,
        "content-type": "application/json",
      },
      body: JSON.stringify({ content: "Another reader's", reader: "operator" }),
    },
  );
  expect(delivered.status).toBe(412);
  const change = (who: string, body: unknown) =>
    comments(who, "PUT", body, `/${made.id}?`);
  expect(await listed(cookie)).toMatchObject([
    {
      text: "Why?",
      status: "sent",
      mine: false,
      author: { kind: "guest", name: expect.stringMatching(/^anonymous /) },
    },
  ]);
  expect((await change(talkGuest, { rev: 1, status: "resolved" })).status).toBe(
    403,
  );
  expect((await change(cookie, { rev: 1, status: "resolved" })).status).toBe(
    200,
  );
  expect(
    (await comments(talkGuest, "DELETE", undefined, `/${made.id}?rev=2&`))
      .status,
  ).toBe(403);
  const ownerComment = (await (
    await comments(
      cookie,
      "POST",
      { version: doc.version, quote: "hi", text: "Mine" },
      "?",
    )
  ).json()) as { id: string };
  const claimed = await comments(
    talkGuest,
    "POST",
    { version: doc.version, quote: "", text: "x", id: ownerComment.id },
    "?",
  );
  expect(claimed.status).toBe(409);
  expect(await claimed.text()).not.toContain("Mine");
  expect(
    (
      await comments(
        cookie,
        "POST",
        { version: doc.version, quote: "", text: "x", id: made.id },
        "?",
      )
    ).status,
  ).toBe(409);
  expect(
    (await comments(talkGuest, "PUT", { rev: 1 }, `/${ownerComment.id}?`))
      .status,
  ).toBe(403);
  expect(await listed(cookie)).toMatchObject([{ rev: 2 }, { rev: 1 }]);
  const talkComments = join(doc.repo_path, ".git", "recurse-comments.json");
  addLegacyDrafts(talkComments, (stored) => [
    { ...stored[0], id: "1111111111111111", text: "Guest draft" },
    { ...stored[1], id: "2222222222222222", text: "Owner draft" },
  ]);
  const texts = async (who: string) =>
    ((await listed(who)) as { text: string }[]).map((item) => item.text);
  expect(await texts(cookie)).toEqual(["Why?", "Mine", "Owner draft"]);
  expect(await texts(talkGuest)).toEqual(["Why?", "Mine", "Guest draft"]);
  expect(
    (
      await comments(
        talkGuest,
        "POST",
        {
          batch: "aaaaaaaaaaaaaaaa",
          comments: [{ id: "2222222222222222", rev: 1 }],
        },
        "/send?",
      )
    ).status,
  ).toBe(404);
  expect(
    (await comments(talkGuest, "DELETE", undefined, "/1111111111111111?rev=1&"))
      .status,
  ).toBe(204);
  expect(await texts(talkGuest)).toEqual(["Why?", "Mine"]);

  const large = { version: doc.version, quote: "", text: "あ".repeat(10_000) };
  const posts: number[] = [];
  for (let n = 0; n < 40 && posts.at(-1) !== 413; n++)
    posts.push((await comments(talkGuest, "POST", large, "?")).status);
  expect(posts.at(-1)).toBe(413);
  expect(posts.slice(0, -1).every((code) => code === 200)).toBe(true);
  type Listed = {
    id: string;
    rev: number;
    text: string;
    reply_to?: string;
    status: string;
    author: { kind: string };
  };
  const guestThreads = async () =>
    ((await listed(cookie)) as Listed[]).filter(
      (item) => item.author.kind === "guest" && !item.reply_to,
    );
  const open = await guestThreads();
  expect(open.map((item) => item.status)).toEqual([
    "resolved",
    ...Array(posts.length - 1).fill("sent"),
  ]);
  open.shift();
  expect(
    (
      await comments(
        talkGuest,
        "POST",
        { reply_to: ownerComment.id, text: large.text },
        "?",
      )
    ).status,
  ).toBe(413);
  const [oldest] = open;
  expect(
    (
      await comments(
        cookie,
        "PUT",
        { rev: oldest!.rev, status: "resolved" },
        `/${oldest!.id}?`,
      )
    ).status,
  ).toBe(200);
  expect((await comments(talkGuest, "POST", large, "?")).status).toBe(200);
  expect((await guestThreads()).map((item) => item.id)).toEqual([
    ...open.slice(1).map((item) => item.id),
    expect.any(String),
  ]);
  expect((await comments(cookie, "POST", large, "?")).status).toBe(200);
  const kept = await listed(cookie);
  expect(kept).toContainEqual(expect.objectContaining({ text: "Mine" }));
  expect(kept.at(-1)).toMatchObject({ text: large.text, mine: true });

  const access = await fetch(`${served.url}/api/access`, {
    headers: { cookie: guest },
  });
  expect(await access.json()).toMatchObject({
    role: "guest",
    id: guest.split(".")[2],
    name: expect.stringMatching(/^anonymous [a-z]+$/),
    link: { label: "demo", kind: "tree", root: agent, can_message: false },
  });
  const status = await fetch(`${served.url}/api/status`, {
    headers: { cookie: guest },
  });
  expect(
    ((await status.json()) as { active_agents: unknown }).active_agents,
  ).toBe(null);
  expect(
    await (
      await fetch(`${served.url}/api/access`, { headers: { cookie } })
    ).json(),
  ).toEqual({ role: "operator" });
});

test("guest cookies never cross with owner cookies and lose to every other credential", async () => {
  const cookie = await ownerCookie(served.url);
  const agent = await guestAgent("Precedence");
  const mint = async () =>
    (await (
      await shareLink(served.url, cookie, { label: "p", agent })
    ).json()) as { id: string; path: string };
  const first = await mint();
  const second = await mint();
  const guest = guestCookieOf(await exchange(served.url, first.path));
  const value = guest.slice("recurse_guest=".length);
  const settings = (headers: Record<string, string>) =>
    fetch(`${served.url}/api/settings/share-links`, { headers });

  expect((await settings({ cookie: `chat_auth=${value}` })).status).toBe(401);
  const swappedIn = await settings({
    cookie: `recurse_guest=${cookie.slice("chat_auth=".length)}`,
  });
  expect(swappedIn.status).toBe(401);
  expect(await swappedIn.json()).toMatchObject({ code: "guest_link_invalid" });
  const parts = value.split(".");
  for (const forged of [
    [...parts.slice(0, 4), "0".repeat(64)].join("."),
    [parts[0], second.id, ...parts.slice(2)].join("."),
    [...parts.slice(0, 3), String(Number(parts[3]) + 1), parts[4]].join("."),
  ]) {
    const response = await fetch(`${served.url}/api/status`, {
      headers: { cookie: `recurse_guest=${forged}` },
    });
    expect(response.status).toBe(401);
    expect(response.headers.get("set-cookie")).toContain(
      'recurse_guest=""; expires=',
    );
  }

  expect((await settings({ cookie: `${guest}; ${cookie}` })).status).toBe(200);
  expect(
    (
      await fetch(`${served.url}/api/access`, {
        headers: { cookie: guest, "x-loopback-token": "not-a-token" },
      })
    ).status,
  ).toBe(403);
  expect(
    (
      await fetch(`${served.url}/api/access`, {
        headers: { cookie: guest, authorization: "Bearer something" },
      })
    ).status,
  ).toBe(403);
  const ownerSwap = await exchange(served.url, first.path, {
    cookie: `${guest}; ${cookie}`,
  });
  expect(await ownerSwap.json()).toEqual({
    role: "operator",
    open: `/#agent=${agent}`,
  });
  expect(ownerSwap.headers.get("set-cookie")).toContain('recurse_guest=""');

  const token = JSON.parse(
    readFileSync(join(guestRoot, "data", "server.json"), "utf8"),
  ).token as string;
  const agentMint = await fetch(`${served.url}/api/settings/share-links`, {
    method: "POST",
    headers: {
      "x-loopback-token": token,
      "x-recurse-agent": agent,
      "content-type": "application/json",
    },
    body: JSON.stringify({ label: "backdoor", agent }),
  });
  expect(agentMint.status).toBe(403);

  const page = await fetch(`${served.url}/shared/${first.id}`);
  const unknown = await fetch(`${served.url}/shared/0123456789abcdef`);
  expect(page.headers.get("referrer-policy")).toBe("no-referrer");
  expect(page.headers.get("content-security-policy")).toContain(
    "frame-ancestors 'none'",
  );
  const strip = (html: string) => html.replace(/nonce="[^"]+"/, "");
  expect(strip(await page.text())).toBe(strip(await unknown.text()));

  const noOrigin = await fetch(`${served.url}/shared/${first.id}/session`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ secret: first.path.split("#")[1] }),
  });
  expect(noOrigin.status).toBe(403);
  expect(
    (
      await exchange(served.url, first.path, {
        origin: "https://evil.example",
      })
    ).status,
  ).toBe(403);
  expect(
    (await exchange(served.url, first.path, { "content-type": "text/plain" }))
      .status,
  ).toBe(415);
});

test("a revoked or expired link answers 401 and clears the guest cookie", async () => {
  const cookie = await ownerCookie(served.url);
  const agent = await guestAgent("Revoked");
  const mint = async () =>
    (await (
      await shareLink(served.url, cookie, { label: "r", agent })
    ).json()) as { id: string; path: string };
  const revoked = await mint();
  const expired = await mint();
  const guestA = guestCookieOf(await exchange(served.url, revoked.path));
  const guestB = guestCookieOf(await exchange(served.url, expired.path));
  expect(
    (await fetch(`${served.url}/api/status`, { headers: { cookie: guestA } }))
      .status,
  ).toBe(200);
  expect(
    (
      await fetch(`${served.url}/api/settings/share-links/${revoked.id}`, {
        method: "DELETE",
        headers: { cookie, origin: served.url },
      })
    ).status,
  ).toBe(200);
  const file = join(guestRoot, "data", "share-links.json");
  await until(
    () =>
      JSON.parse(readFileSync(file, "utf8")).links.find(
        (l: { id: string }) => l.id === expired.id,
      ).last_used !== null,
  );
  const stored = JSON.parse(readFileSync(file, "utf8"));
  stored.links.find((l: { id: string }) => l.id === expired.id).expires = 1;
  writeFileSync(file, JSON.stringify(stored));
  for (const guest of [guestA, guestB]) {
    const api = await fetch(`${served.url}/api/status`, {
      headers: { cookie: guest },
    });
    expect(api.status).toBe(401);
    expect(await api.json()).toMatchObject({ code: "guest_link_invalid" });
    expect(api.headers.get("set-cookie")).toContain("Max-Age=0");
    const shell = await fetch(`${served.url}/`, {
      headers: { cookie: guest },
    });
    expect(shell.status).toBe(401);
    expect(await shell.text()).toBe("This link has expired or was revoked.");
  }
});

test("only guest-safe agents with safety review on get messaging links", async () => {
  const cookie = await ownerCookie(served.url);
  const unrestricted = await guestAgent("Permissive");
  const safe = await guestAgent("Safe", {
    name: "guest-safe",
    set: { tools: ["artifact"], messages: "tree", subagents: "none" },
  });
  expect(
    (
      await shareLink(served.url, cookie, {
        label: "m",
        agent: unrestricted,
        can_message: true,
      })
    ).status,
  ).toBe(422);
  expect(
    (
      await shareLink(served.url, cookie, {
        label: "v",
        agent: unrestricted,
        expires_days: null,
      })
    ).status,
  ).toBe(200);
  await fetch(`${served.url}/api/conversations/${safe}/safety`, {
    method: "POST",
    headers: {
      cookie,
      origin: served.url,
      "content-type": "application/json",
    },
    body: JSON.stringify({ off: true }),
  });
  const off = await shareLink(served.url, cookie, {
    label: "m",
    agent: safe,
    can_message: true,
  });
  expect(off.status).toBe(422);
  expect(JSON.stringify(await off.json())).toContain("safety review is off");
  await fetch(`${served.url}/api/conversations/${safe}/safety`, {
    method: "POST",
    headers: {
      cookie,
      origin: served.url,
      "content-type": "application/json",
    },
    body: JSON.stringify({ off: false }),
  });
  expect(
    await (
      await shareLink(served.url, cookie, {
        label: "m",
        agent: safe,
        can_message: true,
        expires_days: 30,
      })
    ).json(),
  ).toMatchObject({ can_message: true, live: true });
});

test("in open mode a share link is a deep link for the owner", async () => {
  const world = appWorld();
  const open = await buildApp({
    env: world.env,
    sink: new WebLogSink(() => {}),
  });
  const server = await open.serve({ port: 0 });
  try {
    await until(() => open.instance.lifecycle.readinessSnapshot().ready);
    const agent = String(
      (await open.instance.create.create({ title: "Open" })).id,
    );
    const created = await shareLink(server.url, "", { label: "o", agent });
    expect(created.status).toBe(200);
    const swapped = await exchange(
      server.url,
      ((await created.json()) as { path: string }).path,
    );
    expect(await swapped.json()).toEqual({
      role: "operator",
      open: `/#agent=${agent}`,
    });
    expect(swapped.headers.get("set-cookie")).toContain("Max-Age=0");
  } finally {
    await server.close();
    rmSync(world.root, { recursive: true, force: true });
  }
});

async function subtreeWorld() {
  const cookie = await ownerCookie(served.url);
  const top = await guestAgent("Top");
  const root = await guestAgent("Root", undefined, { parent: top });
  const child = await guestAgent("Child", undefined, { parent: root });
  const side = await guestAgent("Side", undefined, {
    parent: child,
    side: true,
  });
  const sibling = await guestAgent("Sibling");
  const created = (await (
    await shareLink(served.url, cookie, { label: "subtree", agent: root })
  ).json()) as { id: string; path: string };
  const guest = guestCookieOf(await exchange(served.url, created.path));
  return { cookie, top, root, child, side, sibling, guest, link: created };
}

async function nextFrame(reader: {
  read(): Promise<{ done: boolean; value?: Uint8Array }>;
}): Promise<string | null> {
  let text = "";
  while (!text.includes("\n\n")) {
    const chunk = await reader.read().catch(() => ({ done: true as const }));
    if (chunk.done) return null;
    text += new TextDecoder().decode(chunk.value);
  }
  return text;
}

test("a guest reads only agents in its link's subtree", async () => {
  const { cookie, top, root, child, side, sibling, guest } =
    await subtreeWorld();
  const get = (path: string, method = "GET", extra = {}) =>
    fetch(`${served.url}${path}`, {
      method,
      redirect: "manual",
      headers: { cookie: guest, ...extra },
    });
  for (const key of GUEST_READS.concat("GET /c/{cid}")) {
    const template = key.slice(4);
    for (const method of ["GET", "HEAD"]) {
      if (method === "HEAD" && !GUEST_ALLOWED.includes(`HEAD ${template}`))
        continue;
      const replies = [];
      for (const outside of [sibling, top, side, "0123456789ab"]) {
        const response = await get(
          concrete(template).replace("abc123", outside),
          method,
        );
        replies.push([key, method, response.status, await response.text()]);
      }
      expect(new Set(replies.map((r) => JSON.stringify(r))).size).toBe(1);
      expect(replies[0]![2]).toBe(404);
    }
  }
  for (const path of [
    `/api/conversations/${child}`,
    `/api/conversations/${root}/view`,
    `/api/conversations/${child}/tree`,
    `/api/conversations/${root}/prompt`,
    `/api/artifacts?agent=${child}`,
  ])
    expect([path, (await get(path)).status]).toEqual([path, 200]);
  expect(
    "safety_review" in
      ((await (await get(`/api/conversations/${root}/prompt`)).json()) as {}),
  ).toBe(false);
  for (const path of [
    `/api/artifacts?agent=${sibling}`,
    `/api/artifacts/revision?agent=${top}`,
    `/api/artifacts/x/file?agent=${sibling}&path=a`,
    `/api/artifacts?agent=${child}&agent=${sibling}`,
  ])
    expect([path, (await get(path)).status]).toEqual([path, 404]);

  const rows = (await (await get("/api/tree")).json()) as {
    id: string;
    parent: string | null;
    agent: { parent: string | null };
  }[];
  expect(rows.map((row) => row.id).sort()).toEqual([root, child].sort());
  const top_ = rows.find((row) => row.id === root)!;
  expect([top_.parent, top_.agent.parent]).toEqual([null, null]);
  const ownerTree = await fetch(`${served.url}/api/tree`, {
    headers: { cookie },
  });
  await ownerTree.arrayBuffer();
  const based = await get("/api/tree", "GET", {
    "x-recurse-tree-base": ownerTree.headers.get("etag")!,
  });
  const body = await based.json();
  expect(Array.isArray(body)).toBe(true);
  expect(JSON.stringify(body)).not.toContain(sibling);

  const shell = await (await get("/")).text();
  expect(shell).toContain(
    `<script type="application/json" id="access">{"role":"guest"`,
  );
  expect(
    await (await fetch(`${served.url}/`, { headers: { cookie } })).text(),
  ).toContain(
    `<script type="application/json" id="access">{"role":"operator"}</script>`,
  );

  writeFileSync(join(guestRoot, "index.html"), "<html><body>hi</body></html>");
  const item = await artifacts.create(repositories(guestApp.instance), {
    owner: child,
    title: "Page",
    source: join(guestRoot, "index.html"),
  });
  const file = await get(
    `/api/artifacts/${item.id}/file?agent=${child}&path=index.html`,
  );
  expect(file.headers.get("content-security-policy")).toBe(
    artifacts.ARTIFACT_ACTIVE_CSP,
  );
  expect(
    (
      await get(`/api/artifacts/${item.id}/edit`, "PUT", {
        origin: served.url,
        "content-type": "application/json",
      })
    ).status,
  ).toBe(403);
  const page = await get(`/api/artifacts/${item.id}/page?agent=${child}`);
  expect(page.headers.get("content-security-policy")).toBe(
    artifacts.ARTIFACT_APP_PAGE_CSP,
  );

  const other = await artifacts.create(repositories(guestApp.instance), {
    owner: child,
    title: "Private",
    source: join(guestRoot, "index.html"),
  });
  const foreign = await artifacts.create(repositories(guestApp.instance), {
    owner: sibling,
    title: "Outside",
    source: join(guestRoot, "index.html"),
  });
  const ownerGet = (path: string) =>
    fetch(`${served.url}${path}`, { headers: { cookie } });
  for (const path of [
    `/api/artifacts/${foreign.id}/file?agent=${child}&path=index.html`,
    `/api/artifacts/${foreign.id}/page?agent=${child}`,
    `/api/artifacts/${foreign.id}/comments?agent=${child}`,
    `/api/artifacts/${foreign.id}/versions?agent=${child}`,
  ]) {
    expect([path, (await ownerGet(path)).status]).toEqual([path, 200]);
    expect([path, (await get(path)).status]).toEqual([path, 404]);
  }
  const selecting = `/api/artifacts?agent=${child}&selected=${foreign.id}`;
  const listedIds = async (response: Response) =>
    ((await response.json()) as { artifacts: { id: string }[] }).artifacts.map(
      ({ id }) => id,
    );
  expect(await listedIds(await ownerGet(selecting))).toContain(foreign.id);
  expect(await listedIds(await get(selecting))).not.toContain(foreign.id);
  const scope = {
    label: "Page",
    agent: child,
    artifact: item.id,
    version: item.version,
  };
  expect(
    (await shareLink(served.url, cookie, { ...scope, can_message: true }))
      .status,
  ).toBe(422);
  expect(
    (await shareLink(served.url, cookie, { ...scope, agent: root })).status,
  ).toBe(404);
  const link = (await (await shareLink(served.url, cookie, scope)).json()) as {
    path: string;
  };
  const reader = guestCookieOf(await exchange(served.url, link.path));
  const read = (path: string) =>
    fetch(`${served.url}/api/${path}`, { headers: { cookie: reader } });
  await artifacts.rename(
    repositories(guestApp.instance),
    child,
    item.id,
    "Updated title",
  );
  await Bun.write(
    join(item.repo_path, "index.html"),
    "<html><body>Later</body></html>",
  );
  const updated = await artifacts.publish(
    repositories(guestApp.instance),
    child,
    item.id,
  );
  const list = await read(`artifacts?agent=${child}&selected=${other.id}`);
  expect(await list.json()).toMatchObject({
    artifacts: [
      {
        id: item.id,
        title: "Page",
        version: item.version,
        current_version: item.version,
      },
    ],
  });
  for (const resource of ["page", "file"]) {
    const url = (id: string) =>
      `artifacts/${id}/${resource}?agent=${child}&path=index.html`;
    const pinned = await read(url(item.id));
    expect(pinned.status).toBe(200);
    expect(await pinned.text()).not.toContain("Later");
    expect(
      (await read(`${url(item.id)}&version=${updated.version}`)).status,
    ).toBe(403);
    expect((await read(url(other.id))).status).toBe(403);
  }
  const comment = async (
    version: string | undefined,
    text: string,
    reply_to?: string,
  ) => {
    const url = `${served.url}/api/artifacts/${item.id}/comments`;
    const headers = {
      cookie,
      origin: served.url,
      "content-type": "application/json",
    };
    const response = await fetch(`${url}?agent=${child}`, {
      method: "POST",
      headers,
      body: JSON.stringify(
        reply_to ? { version, reply_to, text } : { version, quote: "hi", text },
      ),
    });
    return ((await response.json()) as { id: string }).id;
  };
  const shared = await comment(item.version!, "On the shared version");
  const later = await comment(updated.version!, "On a later version");
  await comment(updated.version!, "Reply from a later version", shared);
  await comment(undefined, "Reply on the published version", shared);
  await comment(item.version!, "Reply to a later comment", later);
  addLegacyDrafts(
    join(item.repo_path, ".git", "recurse-comments.json"),
    (stored) => [{ ...stored[0], id: "3333333333333333", text: "Unsent" }],
  );
  const texts = async (response: Response) =>
    ((await response.json()) as { comments: { text: string }[] }).comments.map(
      (row) => row.text,
    );
  const commentsPath = `artifacts/${item.id}/comments?agent=${child}`;
  expect(await texts(await read(commentsPath))).toEqual([
    "On the shared version",
  ]);
  expect(await texts(await get(`/api/${commentsPath}`))).toEqual([
    "On the shared version",
    "On a later version",
    "Reply from a later version",
    "Reply on the published version",
    "Reply to a later comment",
  ]);
  for (const who of [guest, reader])
    expect(
      (
        await fetch(`${served.url}/api/${commentsPath}`, {
          method: "POST",
          headers: {
            cookie: who,
            origin: served.url,
            "content-type": "application/json",
          },
          body: JSON.stringify({ version: item.version, quote: "", text: "x" }),
        })
      ).status,
    ).toBe(403);
  for (const path of [
    "tree",
    "tree/events",
    `conversations/${child}/view`,
    `artifacts/${other.id}/comments?agent=${child}`,
    `conversations/${child}/events`,
    `conversations/${child}/attachments/example`,
    `conversations/${child}/tool-details/example`,
    `artifacts/${item.id}/app-state?agent=${child}`,
    `artifacts/${item.id}/versions?agent=${child}`,
    `artifacts/revision?agent=${child}`,
    `artifacts?agent=${child}&agent=${root}`,
  ])
    expect([403, 404], path).toContain((await read(path)).status);
});

test("guest streams mark nothing viewed, have their own cap and end with the link", async () => {
  const { cookie, root, guest, link } = await subtreeWorld();
  await fetch(`${served.url}/api/conversations/${root}/unread`, {
    method: "POST",
    headers: { cookie, origin: served.url, "content-type": "application/json" },
    body: JSON.stringify({ unread: true }),
  });
  const viewing = await fetch(
    `${served.url}/api/conversations/${root}/events?viewing=true`,
    { headers: { cookie: guest } },
  );
  const viewer = viewing.body!.getReader();
  expect(await nextFrame(viewer)).not.toBeNull();
  const unread = async () =>
    (
      (await (
        await fetch(`${served.url}/api/tree`, { headers: { cookie } })
      ).json()) as { id: string; unread: boolean }[]
    ).find((row) => row.id === root)!.unread;
  expect(await unread()).toBe(true);
  await viewer.cancel();

  const streams: Response[] = [];
  for (let n = 0; n < 32; n++) {
    const response = await fetch(`${served.url}/api/tree/events`, {
      headers: { cookie: guest },
    });
    expect(response.status).toBe(200);
    streams.push(response);
  }
  const over = await fetch(`${served.url}/api/tree/events`, {
    headers: { cookie: guest },
  });
  expect(over.status).toBe(429);
  await over.arrayBuffer();
  const owner = await fetch(`${served.url}/api/tree/events`, {
    headers: { cookie },
  });
  expect(owner.status).toBe(200);
  for (const response of [...streams, owner]) await response.body!.cancel();

  const watching = await fetch(`${served.url}/api/tree/events`, {
    headers: { cookie: guest },
  });
  const watcher = watching.body!.getReader();
  expect(await nextFrame(watcher)).toContain("event: changed");
  await fetch(`${served.url}/api/settings/share-links/${link.id}`, {
    method: "DELETE",
    headers: { cookie, origin: served.url },
  });
  await fetch(`${served.url}/api/conversations/${root}/unread`, {
    method: "POST",
    headers: { cookie, origin: served.url, "content-type": "application/json" },
    body: JSON.stringify({ unread: false }),
  });
  expect(await nextFrame(watcher)).toBeNull();

  const fresh = await subtreeWorld();
  const file = join(guestRoot, "data", "share-links.json");
  const row = () =>
    JSON.parse(readFileSync(file, "utf8")).links.find(
      (l: { id: string }) => l.id === fresh.link.id,
    );
  await until(() => row().last_used !== null);
  const stored = JSON.parse(readFileSync(file, "utf8"));
  stored.links.find((l: { id: string }) => l.id === fresh.link.id).expires =
    Date.now() / 1000 + 2;
  writeFileSync(file, JSON.stringify(stored));
  const idle = await fetch(
    `${served.url}/api/conversations/${fresh.root}/events`,
    { headers: { cookie: fresh.guest } },
  );
  const idler = idle.body!.getReader();
  expect(await nextFrame(idler)).not.toBeNull();
  expect(await nextFrame(idler)).toBeNull();
});

test("unknown link ids and wrong secrets look alike and are throttled", async () => {
  const cookie = await ownerCookie(served.url);
  const agent = await guestAgent("Guessed");
  const { id } = (await (
    await shareLink(served.url, cookie, { label: "g", agent })
  ).json()) as { id: string };
  const wrong = await exchange(served.url, `/shared/${id}#${"0".repeat(64)}`);
  const unknown = await exchange(
    served.url,
    `/shared/0123456789abcdef#${"0".repeat(64)}`,
  );
  expect([wrong.status, await wrong.text()]).toEqual([
    unknown.status,
    await unknown.text(),
  ]);
  for (let n = 0; n < 4; n++)
    await exchange(served.url, `/shared/${id}#${"1".repeat(64)}`);
  expect(
    (await exchange(served.url, `/shared/${id}#${"2".repeat(64)}`)).status,
  ).toBe(429);
});

// Regression: #4049 a direct client rotating X-Forwarded-For escaped the login lockout
test("login lockout keys on the proxy-resolved client, not raw X-Forwarded-For", async () => {
  const direct = startServer({
    handler: app.handler,
    logger: app.instance.log.agents,
    trustedProxies: [],
  });
  const login = (url: string, password: string, forwarded: string) =>
    fetch(`${url}/login`, {
      method: "POST",
      redirect: "manual",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "x-forwarded-for": forwarded,
      },
      body: `password=${encodeURIComponent(password)}`,
    });
  try {
    for (let n = 0; n < 6; n++)
      await login(direct.url, "wrong", `198.51.100.${n}`);
    expect((await login(direct.url, PASSWORD, "198.51.100.99")).status).toBe(
      429,
    );
  } finally {
    await direct.server.stop(true);
  }
});
