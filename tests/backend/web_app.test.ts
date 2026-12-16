import { afterEach, expect, test } from "bun:test";
import { existsSync, rmSync } from "node:fs";
import { link, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
} from "@earendil-works/pi-ai";
import * as artifacts from "../../src/artifacts";
import { setSafetyReviewOff } from "../../src/extensions/core/safety/durable";
import { searchArtifactGitIn } from "../../src/artifacts/store/git";
import { buildApp, WebLogSink, type App } from "../../src/web/app";
import { type RunningServer } from "../../src/server";
import { retire } from "../../src/utils/trash";
import { seedPiModelList } from "./pi_model_list_fixture";
import { appWorld, PASSWORD } from "./web_app_support";

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

async function compose(env: Record<string, string>): Promise<App> {
  const app = await buildApp({
    env,
    sink: new WebLogSink(() => {}),
  });
  cleanup.push(() => app.instance.shutdown());
  return app;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const json = (r: Response): Promise<any> => r.json();

async function until(check: () => Promise<boolean>, ms = 30_000) {
  const deadline = performance.now() + ms;
  while (!(await check())) {
    if (performance.now() > deadline) throw new Error("condition timed out");
    await Bun.sleep(20);
  }
}

test("RECURSE_TRUSTED_PROXIES decides whose forwarding headers count", async () => {
  const { root, env } = appWorld({ password: true });
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  env.RECURSE_TRUSTED_PROXIES = "10.0.0.0/8";
  const app = await compose(env);
  const running = await app.serve({ port: 0 });
  cleanup.push(() => running.close());
  const { token } = JSON.parse(
    await readFile(join(env.CHAT_DATA_DIR!, "server.json"), "utf8"),
  );
  const forwarded = await fetch(`${running.url}/api/tree`, {
    headers: { "x-loopback-token": token, "x-forwarded-for": "203.0.113.9" },
  });
  expect(forwarded.status).toBe(403);
  expect(((await forwarded.json()) as { code: string }).code).toBe("web_only");
  const proxied = await fetch(`${running.url}/api/tree`, {
    method: "POST",
    headers: {
      origin: "https://recurse.example",
      "x-forwarded-host": "recurse.example",
    },
  });
  expect(proxied.status).toBe(403);
  expect(await proxied.text()).toContain("cross-site request blocked");
});

test("a sign-in proxy names the operator only from a trusted peer", async () => {
  const { root, env } = appWorld({ password: true });
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  await writeFile(join(root, "proxy-secret"), "s3cret\n");
  Object.assign(env, {
    RECURSE_TRUSTED_PROXIES: "127.0.0.1/32",
    RECURSE_PROXY_USER_HEADER: "X-Auth-Request-Email",
    RECURSE_OPERATOR_LOGINS: "Alice@Corp.example, carol",
    RECURSE_PROXY_SECRET_FILE: join(root, "proxy-secret"),
  });
  const app = await compose(env);
  const running = await app.serve({ port: 0 });
  cleanup.push(() => running.close());
  await until(async () => app.instance.lifecycle.readinessSnapshot().ready);
  const as = (login: string) => ({
    "x-auth-request-email": login,
    "recurse-proxy-secret": "s3cret",
  });
  const call = async (
    path: string,
    headers: Record<string, string>,
    init: RequestInit = {},
  ) => {
    const r = await fetch(`${running.url}${path}`, { headers, ...init });
    return { status: r.status, text: await r.text() };
  };
  for (const path of ["/", "/api/tree"]) {
    expect((await call(path, as("alice@corp.example"))).status).toBe(200);
    const bob = await call(path, as("bob@corp.example"));
    expect(bob.status).toBe(403);
    expect(bob.text).toContain(
      "Signed in as bob@corp.example, which is not this instance",
    );
  }
  expect(
    JSON.parse(
      (await call("/api/settings/sign-in", as("ALICE@corp.example"))).text,
    ),
  ).toEqual({ proxy_login: "alice@corp.example" });
  for (const headers of <Record<string, string>[]>[
    { "x-auth-request-email": "alice@corp.example" },
    { ...as("alice@corp.example"), "recurse-proxy-secret": "wrong" },
    as("alice@corp.example,bob@corp.example"),
  ])
    expect((await call("/api/tree", headers)).status).toBe(401);
  const { token } = JSON.parse(
    await readFile(join(env.CHAT_DATA_DIR!, "server.json"), "utf8"),
  );
  for (const extra of <Record<string, string>[]>[
    { "x-loopback-token": token },
    { "x-recurse-agent": "someone" },
  ])
    expect(
      (await call("/api/tree", { ...as("alice@corp.example"), ...extra }))
        .status,
    ).toBe(403);
  expect(
    (
      await call(
        "/api/settings/api-keys",
        { ...as("alice@corp.example"), origin: "https://evil.example" },
        { method: "POST", body: "{}" },
      )
    ).status,
  ).toBe(403);
  const agent = String(
    (
      await app.instance.create.create({
        title: "Root",
        permissions: {
          name: "tree-only",
          set: { messages: "tree", subagents: "none" },
        },
      })
    ).id,
  );
  const minted = await call(
    "/api/settings/api-keys",
    { ...as("alice@corp.example"), "content-type": "application/json" },
    { method: "POST", body: JSON.stringify({ name: "router", agent }) },
  );
  expect(minted.status).toBe(200);
  const { key } = JSON.parse(minted.text) as { key: string };
  expect(
    (
      await call("/api/settings", {
        ...as("alice@corp.example"),
        authorization: `Bearer ${key}`,
      })
    ).status,
  ).toBe(403);
  const shared = await call(
    "/api/settings/share-links",
    { ...as("alice@corp.example"), "content-type": "application/json" },
    { method: "POST", body: JSON.stringify({ label: "demo", agent }) },
  );
  const [linkPath, secret] = (
    JSON.parse(shared.text) as { path: string }
  ).path.split("#");
  const swapped = await fetch(`${running.url}${linkPath}/session`, {
    method: "POST",
    headers: {
      ...as("bob@corp.example"),
      origin: running.url,
      "content-type": "application/json",
    },
    body: JSON.stringify({ secret }),
  });
  expect(await swapped.json()).toMatchObject({ role: "guest" });
  const guest = swapped.headers.get("set-cookie")!.split(";")[0]!;
  expect(
    JSON.parse(
      (await call("/api/access", { ...as("bob@corp.example"), cookie: guest }))
        .text,
    ),
  ).toMatchObject({ role: "guest", name: "bob@corp.example" });
  expect(
    (
      await call("/api/settings/share-links", {
        ...as("bob@corp.example"),
        cookie: guest,
      })
    ).status,
  ).toBe(403);
  const login = await fetch(`${running.url}/login`, {
    method: "POST",
    redirect: "manual",
    body: new URLSearchParams({ password: PASSWORD }),
  });
  const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
  expect(
    (await call("/api/tree", { ...as("bob@corp.example"), cookie })).status,
  ).toBe(200);
  expect((await call("/api/tree", {})).status).toBe(401);
});

test("a sign-in proxy turns open mode off and refuses untrusted peers", async () => {
  const { root, env } = appWorld();
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  Object.assign(env, {
    RECURSE_TRUSTED_PROXIES: "10.0.0.0/8",
    RECURSE_PROXY_USER_HEADER: "X-Auth-Request-Email",
    RECURSE_OPERATOR_LOGINS: "alice@corp.example",
  });
  const app = await compose(env);
  const running = await app.serve({ port: 0 });
  cleanup.push(() => running.close());
  for (const headers of <Record<string, string>[]>[
    {},
    { "x-auth-request-email": "alice@corp.example" },
  ]) {
    const r = await fetch(`${running.url}/api/tree`, { headers });
    expect(r.status).toBe(401);
    await r.arrayBuffer();
  }
});

test("listen first: 503 Retry-After 2 until the projection applies", async () => {
  const { root, env } = appWorld();
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const app = await compose(env);
  let release!: () => void;
  const parked = new Promise<void>((resolve) => (release = resolve));
  let reached = false;
  const store = app.instance.conversations;
  const refresh = store.refreshProjection.bind(store);
  store.refreshProjection = async () => {
    reached = true;
    const result = refresh();
    await parked;
    return result;
  };
  cleanup.push(() => release());
  const running: RunningServer = await app.serve({ port: 0 });
  cleanup.push(() => running.close());
  const get = (path: string, init?: RequestInit) =>
    fetch(`${running.url}${path}`, init);

  await until(async () => reached);
  expect((await get("/")).status).toBe(200);
  for (const [path, init] of [
    ["/api/tree", undefined],
    ["/api/conversations/nobody/view", undefined],
    ["/api/conversations/nobody/events", undefined],
    [
      "/api/conversations",
      {
        method: "POST",
        body: "{}",
        headers: { "content-type": "application/json" },
      },
    ],
  ] as const) {
    const response = await get(path, init);
    expect([path, response.status]).toEqual([path, 503]);
    expect(response.headers.get("retry-after")).toBe("2");
    expect(await json(response)).toEqual({
      detail: "service_storage_unavailable",
    });
  }
  expect(await json(await get("/api/status"))).toEqual({
    ready: false,
    active_agents: null,
  });

  release();
  await until(async () => (await json(await get("/api/status"))).ready);
  const tree = await get("/api/tree");
  expect(tree.status).toBe(200);
  expect(await json(tree)).toEqual([]);
  expect((await get("/api/conversations/nobody/view")).status).toBe(404);
  await Promise.all(app.detached);
  expect(
    existsSync(join(env.CHAT_DATA_DIR!, "config", "available-models.json")),
  ).toBe(false);
  await app.sink.file!.flush();
  const log = await Bun.file(
    join(env.CHAT_DATA_DIR!, "logs", "recurse.log"),
  ).text();
  expect(log).toContain("event=application_started");
});

test("view polls during shutdown return a quiet retryable 503", async () => {
  const { root, env } = appWorld();
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const logs: string[] = [];
  const app = await buildApp({
    env,
    sink: new WebLogSink((line) => logs.push(line)),
  });
  cleanup.push(() => app.instance.shutdown());
  const running = await app.serve({ port: 0 });
  cleanup.push(() => running.close());
  await until(async () => app.instance.lifecycle.readinessSnapshot().ready);
  await app.instance.create.create({ cid: "main", title: "Main" });
  const closing = app.instance.durable.close();
  const response = await fetch(`${running.url}/api/conversations/main/view`);
  await closing;
  expect(response.status).toBe(503);
  expect(response.headers.get("retry-after")).toBe("2");
  expect(logs.some((line) => line.includes("event=http_unhandled_error"))).toBe(
    false,
  );
});

test("the server listens only once the Durable runtime has loaded", async () => {
  const { root, env } = appWorld();
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const app = await compose(env);
  let release!: () => void;
  const load = new Promise<void>((resolve) => (release = resolve));
  let loadStarted = false;
  app.instance.durable.loadRuntime = () => ((loadStarted = true), load);
  let startDone!: () => void;
  const started = new Promise<void>((resolve) => (startDone = resolve));
  const start = app.instance.start;
  app.instance.start = async (options) => {
    await start(options);
    startDone();
  };
  cleanup.push(() => release());
  let listening = false;
  const serving = app.serve({ port: 0 }).then((running) => {
    listening = true;
    cleanup.push(() => running.close());
    return running;
  });
  await started;
  while (!loadStarted) await Bun.sleep(5);
  expect(Boolean(loadStarted)).toBe(true);
  expect(listening).toBe(false);
  release();
  const running = await serving;
  expect((await fetch(`${running.url}/`)).status).toBe(200);
});

test("a failed Durable runtime load is logged and the server still listens", async () => {
  const { root, env } = appWorld();
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const warnings: string[] = [];
  const app = await buildApp({
    env,
    sink: new WebLogSink((line) => warnings.push(line)),
  });
  cleanup.push(() => app.instance.shutdown());
  app.instance.durable.loadRuntime = () =>
    Promise.reject(new Error("runtime unavailable"));
  const running = await app.serve({ port: 0 });
  cleanup.push(() => running.close());
  expect((await fetch(`${running.url}/`)).status).toBe(200);
  expect(
    warnings.filter((line) =>
      line.includes("event=load_durable_runtime_failed"),
    ).length,
  ).toBe(1);
});

test("a missing working area fails startup before listening", async () => {
  const { root, env } = appWorld();
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  env.CHAT_REPO_URL = "https://example.invalid/never-cloned.git";
  const app = await compose(env);
  let started = false;
  app.instance.lifecycle.startWatcher = async () => {
    started = true;
  };
  await expect(app.serve({ port: 0 })).rejects.toThrow(
    "working area not ready",
  );
  expect(started).toBe(false);
});

test("a create right after serve() is refused until ready", async () => {
  const { root, env } = appWorld();
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const app = await compose(env);
  const running = await app.serve({ port: 0 });
  cleanup.push(() => running.close());
  await expect(
    app.instance.create.create({ cid: "main", title: "Main" }),
  ).rejects.toThrow("startup import incomplete");
  await until(async () => app.instance.lifecycle.readinessSnapshot().ready);
  const conv = await app.instance.create.create({ cid: "main", title: "Main" });
  expect(conv.id).toBe("main");
  await Promise.all(app.detached);
});

// Feature: #4212 The operator’s autosaves should reach the owner once, without starting a run.
test("the next owner request includes one Doc edit note for repeated autosaves", async () => {
  const { root, env } = appWorld();
  cleanup.push(() => void retire(root, join(dirname(root), ".trash")));
  seedPiModelList(join(root, "data", "config"));
  const app = await compose(env);
  const { instance } = app;
  const faux = fauxProvider({ tokensPerSecond: 20_000 });
  faux.setResponses([
    fauxAssistantMessage("Noted."),
    fauxAssistantMessage("Done."),
    fauxAssistantMessage("Read the summary."),
    fauxAssistantMessage("All done."),
    fauxAssistantMessage("Reviewed the restore."),
  ]);
  const models = createModels();
  models.setProvider(faux.provider);
  instance.durable.deps.models = models;
  instance.durable.deps.settings = () => ["faux/faux-1", "off"];
  const running = await app.serve({ port: 0, installSignals: false });
  cleanup.push(() => running.close());
  await until(async () => instance.lifecycle.readinessSnapshot().ready);
  const owner = String((await instance.create.create({ title: "Survey" })).id);
  const doc = await artifacts.create(instance.artifacts, {
    owner,
    title: "Survey notes",
    source: {
      path: "index.md",
      bytes: new TextEncoder().encode("Seven nests\n"),
    },
  });
  await writeFile(join(doc.repo_path, "methods.md"), "North shore\n");
  const published = await artifacts.publish(instance.artifacts, owner, doc.id);
  const edit = async (
    base: string,
    value: string,
    key = crypto.randomUUID(),
    path = "index.md",
    status = 200,
  ) => {
    const response = await fetch(
      `${running.url}/api/artifacts/${doc.id}/edit`,
      {
        method: "PUT",
        headers: { origin: running.url, "content-type": "application/json" },
        body: JSON.stringify({
          agent: owner,
          base,
          key,
          files: { [path]: value },
        }),
      },
    );
    const saved = await json(response);
    expect(response.status, JSON.stringify(saved)).toBe(status);
    return String(saved.version);
  };
  const first = await edit(String(published.version), "Eight nests\n");
  const key = crypto.randomUUID();
  const save = (status = 200) =>
    edit(first, "Eight nests\n\nThree chicks\n", key, "index.md", status);
  const ledger = join(doc.repo_path, ".git/recurse-edits.json");
  const duplicate = join(root, "receipt-link");
  await writeFile(
    join(root, "git"),
    `#!/bin/sh
case " $* " in
  *" diff --no-color "*) ln ${JSON.stringify(ledger)} ${JSON.stringify(duplicate)} 2>/dev/null || true;;
esac
exec git "$@"
`,
    { mode: 0o700 },
  );
  searchArtifactGitIn([root]);
  try {
    await save(400);
  } finally {
    searchArtifactGitIn();
  }
  await unlink(duplicate);
  const last = (
    await Bun.$`git -C ${doc.repo_path} rev-parse HEAD`.text()
  ).trim();
  expect(faux.state.callCount).toBe(0);
  const refused = await instance.durable.open(owner);
  await setSafetyReviewOff(refused.conversation, true, BACKGROUND_CONTEXT);
  expect(
    await instance.durable.send(owner, "Check the count", "op:service::count"),
  ).toBeNull();
  await setSafetyReviewOff(refused.conversation, false, BACKGROUND_CONTEXT);
  await instance.durable.clear(owner);
  await until(async () => !instance.durable.clears.has(owner));
  const { conversation } = await instance.durable.open(owner);
  const ask = async (question: string) => {
    await instance.delivery.deliver(owner, question, {
      origin: "operator",
      messageId: question,
    });
    await conversation.waitForIdle(BACKGROUND_CONTEXT);
    const response = await fetch(
      `${running.url}/api/conversations/${owner}/prompt`,
    );
    const request = JSON.stringify((await json(response)).request);
    expect(request).toContain(question);
    return request;
  };
  const request = await ask("Check the survey");
  expect(request.match(/\[Doc edited\]/gu)).toHaveLength(1);
  expect(request).toContain(doc.id);
  expect(request).toContain(last);
  expect(request).toContain("+Eight nests");
  expect(request).toContain("+Three chicks");
  const notes = join(dirname(doc.repo_path), ".doc-edits");
  await link(notes, duplicate);
  expect((await ask("Anything else?")).match(/\[Doc edited\]/gu)).toHaveLength(
    1,
  );
  expect((await stat(duplicate)).nlink).toBe(2);
  await unlink(duplicate);
  const advancingOnly = await readFile(notes, "utf8");
  const extra = await edit(last, "Ten nests\n");
  await instance.delivery.deliver(owner, "Anything else?", {
    origin: "operator",
    messageId: "Anything else?",
  });
  const winterKey = crypto.randomUUID();
  const winter = (status = 200) =>
    edit(
      extra,
      "Winter observations\n".repeat(500),
      winterKey,
      "methods.md",
      status,
    );
  searchArtifactGitIn([root]);
  try {
    await winter(400);
  } finally {
    searchArtifactGitIn();
  }
  await unlink(duplicate);
  const beforeReceipt = await readFile(notes, "utf8");
  const large = await winter();
  await writeFile(notes, beforeReceipt);
  expect(await winter()).toBe(large);
  expect(await save()).toBe(last);
  expect(await save()).toBe(last);
  const summary = await ask("Review the latest change");
  expect(summary.match(/\[Doc edited\]/gu)).toHaveLength(2);
  expect(summary).toContain(large);
  expect(summary).toContain("M\\tindex.md\\nM\\tmethods.md");
  expect(summary).not.toContain("Winter observations");
  expect(summary).not.toContain("+Ten nests");
  expect(existsSync(notes)).toBe(false);
  await writeFile(notes, advancingOnly);
  expect(
    (await ask("Finish the survey")).match(/\[Doc edited\]/gu),
  ).toHaveLength(2);
  expect(await readFile(notes, "utf8")).toBe(advancingOnly);
  await edit(large, "Eleven nests\n");
  expect(JSON.parse(await readFile(notes, "utf8")).advancing).toEqual([]);
  await writeFile(join(doc.repo_path, "methods.md"), "North shore\n");
  for (let station = 1; station <= 32; station++)
    await writeFile(
      join(
        doc.repo_path,
        `Survey records for breeding season at north shore observation station ${station}.md`,
      ),
      "Seven nests\n",
    );
  const observations = await artifacts.publish(
    instance.artifacts,
    owner,
    doc.id,
  );
  const restore = () =>
    artifacts.restore(
      instance.artifacts,
      owner,
      doc.id,
      first,
      observations.version,
    );
  await link(join(dirname(doc.repo_path), ".revision"), duplicate);
  await expect(restore()).rejects.toBeInstanceOf(artifacts.ArtifactInvalid);
  await unlink(duplicate);
  const restored = await artifacts.get(instance.artifacts, owner, doc.id);
  expect(restored.version).not.toBe(observations.version);
  await expect(restore()).rejects.toBeInstanceOf(artifacts.ArtifactConflict);
  expect(faux.state.callCount).toBe(4);
  const review = await ask("Review the restore");
  expect(review.match(/\[Doc edited\]/gu)).toHaveLength(3);
  expect(review).toContain(restored.version!);
  expect(review).toContain("Changed paths (partial)");
});

test("post-listen recovery finishes an interrupted artifact deletion", async () => {
  const { root, env } = appWorld();
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const app = await compose(env);
  const ctx = {
    artifactsDir: app.instance.config.paths.ARTIFACTS_DIR,
    trashDir: app.instance.config.paths.TRASH_DIR,
  };
  const owner = "ownerabc123";
  const created = await artifacts.create(ctx, { owner, title: "Doomed" });
  const id = String(created.id);
  await writeFile(join(ctx.artifactsDir, owner, id, "index.html"), "<p>x</p>");
  const info = await artifacts.publish(ctx, owner, id);
  await artifacts.deleteArtifact(ctx, owner, id, String(info.version));
  expect(await artifacts.recoverableDeletions(ctx)).toHaveLength(1);
  const running = await app.serve({ port: 0 });
  cleanup.push(() => running.close());
  await Promise.all(app.detached);
  expect(await artifacts.recoverableDeletions(ctx)).toEqual([]);
});

// Regression: #2824 startup refreshes hooks pointing at the moved Artifact CLI.
test("startup refreshes existing Artifact commit hooks once", async () => {
  const { root, env } = appWorld();
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const app = await compose(env);
  const ctx = {
    artifactsDir: app.instance.config.paths.ARTIFACTS_DIR,
    trashDir: app.instance.config.paths.TRASH_DIR,
  };
  const created = await artifacts.create(ctx, {
    owner: "ownerabc123",
    title: "Existing document",
  });
  const repo = String(created.repo_path);
  const hook = join(repo, ".git", "hooks", "post-commit");
  const current = await readFile(hook, "utf8");
  const old = current
    .replace("src/artifacts/publish_commit.ts", "tools/artifact.ts")
    .replace(" .\n", " publish-commit .\n");
  expect(old).not.toBe(current);
  await writeFile(hook, old);
  const running = await app.serve({ port: 0 });
  cleanup.push(() => running.close());
  expect(await readFile(hook, "utf8")).toBe(current);
  await writeFile(join(repo, "index.md"), "# Published by commit\n");
  await Bun.$`git -C ${repo} add --all`.quiet();
  const committed =
    await Bun.$`git -C ${repo} commit -m ${"Publish document"}`.quiet();
  expect(committed.stderr.toString()).toMatch(/"command":\s*"publish"/);
  const head = (await Bun.$`git -C ${repo} rev-parse HEAD`.text()).trim();
  expect(
    (await artifacts.get(ctx, "ownerabc123", String(created.id))).version,
  ).toBe(head);
  await writeFile(hook, old);
  await artifacts.migrateCommitHooks(ctx);
  expect(await readFile(hook, "utf8")).toBe(old);
  await Promise.all(app.detached);
});

function within<T>(work: Promise<T>, ms = 10_000): Promise<T> {
  return Promise.race([
    work,
    Bun.sleep(ms).then(() => {
      throw new Error(`deadlocked: no result within ${ms} ms`);
    }),
  ]);
}

test("creating from an attachment draft reuses the held title guard", async () => {
  const { root, env } = appWorld();
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const app = await compose(env);
  const running = await app.serve({ port: 0 });
  cleanup.push(() => running.close());
  const api = (path: string, init?: RequestInit) =>
    fetch(`${running.url}${path}`, init);
  await until(async () => (await json(await api("/api/status"))).ready);
  const { drafts, create, conversations } = app.instance;

  const direct = await drafts.createAttachmentDraft();
  await drafts.addDraftUpload(
    direct.id,
    new TextEncoder().encode("a"),
    "a.txt",
  );
  const made = await within(create.create({ attachmentDraft: direct.id }));
  const stored = conversations.load(String(made.id))!;
  expect(stored.attachment_draft).toBeUndefined();

  const draft = await drafts.createAttachmentDraft();
  await drafts.addDraftUpload(draft.id, new TextEncoder().encode("b"), "b.txt");
  const response = await within(
    api("/api/conversations", {
      method: "POST",
      body: JSON.stringify({ attachment_draft: draft.id }),
      headers: { "content-type": "application/json" },
    }),
  );
  expect(response.status).toBe(200);
  const cid = String((await json(response)).id);
  expect(conversations.load(cid)!.attachment_draft).toBeUndefined();
});

// Regression: #3232 Deletion intent makes history unavailable, not an unhandled HTTP error.
test("deleting conversations return unavailable history and retryable events", async () => {
  const { root, env } = appWorld({ password: true });
  cleanup.push(() => void retire(root, join(dirname(root), ".trash")));
  seedPiModelList(join(root, "data", "config"));
  const app = await compose(env);
  const faux = fauxProvider({ tokensPerSecond: 20_000 });
  faux.setResponses([fauxAssistantMessage("Deletion view reply.")]);
  const models = createModels();
  models.setProvider(faux.provider);
  app.instance.durable.deps.models = models;
  app.instance.durable.deps.settings = () => ["faux/faux-1", "off"];
  const running = await app.serve({ port: 0, installSignals: false });
  cleanup.push(() => running.close());
  await until(async () => app.instance.lifecycle.readinessSnapshot().ready);
  const cid = String(
    (await app.instance.create.create({ title: "Deletion view" })).id,
  );
  const { conversation } = await app.instance.durable.open(cid);
  await app.instance.delivery.deliver(cid, "Reply once.", {
    origin: "operator",
    messageId: "deleting-view-regression",
  });
  await conversation.waitForIdle(BACKGROUND_CONTEXT);
  const login = await fetch(`${running.url}/login`, {
    method: "POST",
    redirect: "manual",
    body: new URLSearchParams({ password: PASSWORD }),
  });
  expect(login.status).toBe(303);
  const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
  await login.arrayBuffer();
  const get = (path: string) =>
    fetch(`${running.url}/api/conversations/${path}`, {
      headers: { cookie },
    });
  const before = await get(`${cid}/view`);
  expect(before.status).toBe(200);
  expect((await json(before)).blocks).toContainEqual(
    expect.objectContaining({
      role: "assistant",
      text: "Deletion view reply.",
    }),
  );
  expect(
    await app.instance.reap.stampDeletionRequested(cid, null),
  ).toMatchObject({
    status: "deleting",
  });
  const view = await get(`${cid}/view`);
  expect(view.status).toBe(200);
  expect(await json(view)).toEqual({
    status: "unavailable",
    instance_id: null,
    revision: 0,
    blocks: [],
    older: false,
    newer: false,
  });
  const events = await get(`${cid}/events`);
  expect(events.status).toBe(503);
  await events.arrayBuffer();
  const absent = await get("deleting-view-absent/view");
  expect(absent.status).toBe(404);
  await absent.arrayBuffer();
});
