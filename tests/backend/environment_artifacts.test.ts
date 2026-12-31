import { repositories } from "./fixtures/instance/world";
import { afterEach, expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { setSafetyReviewOff } from "../../src/safety/durable";
import { ensureAgentToken } from "../../src/auth/agent_token";
import {
  GIT_REF,
  publish,
  rename,
} from "../../src/extensions/plugins/artifacts";
import {
  encodeFrame,
  Kind,
  packJson,
  decodeFrame,
  TUNNEL_PATH,
  unpackJson,
} from "../../src/extensions/plugins/environments";
import {
  dialWebSocket,
  parseAddress,
} from "../../src/extensions/plugins/environments/ws_client";
import { startEnvironment } from "./fixtures/environment";
import {
  TOKEN,
  cleanup,
  runCleanup,
  step,
  exists,
  serve,
  serveWithDefault,
  filesUnder,
  spawnEnvironment,
} from "./fixtures/default_environment";
import { until } from "./fixtures/durable_host/host";

afterEach(runCleanup);

// Regression: #4449 an environment paused for 30 s closed its tunnels when it woke, so requests answered 503
test("a delete on a default environment that stops answering fails as unavailable, and once it answers again a restore keeps the Artifact out of the trash, and a deletion receipt left on home is finished after a restart", async () => {
  const { child, address, environmentDir } = await spawnEnvironment({});
  const { app, client, env, serverId } = await serveWithDefault(address);
  const cid = String(
    (await app.app.instance.create.create({ title: "Home", muted: true })).id,
  );
  const opened = await app.app.instance.durable.open(cid);
  await setSafetyReviewOff(opened.conversation, true, BACKGROUND_CONTEXT);
  const [, created] = await app.turn(cid, [
    step("tool_search", { query: "artifact" }),
    step("artifact", { action: "create", title: "Stalled" }),
  ]);
  const { id } = JSON.parse(created!.split("<harness>")[0]!) as { id: string };
  const home = join(environmentDir, "servers", serverId, "data");
  const repo = join(home, "artifact_repos", cid, id);
  await writeFile(join(repo, "index.md"), "# One\n");
  const ctx = repositories(app.app.instance);
  const first = await publish(ctx, cid, id, {});
  await writeFile(join(repo, "index.md"), "# Two\n");
  const second = await publish(ctx, cid, id, {
    expected: String(first.version),
  });
  const base = `${app.running.url}/api/artifacts`;

  const welcomed = Promise.withResolvers<unknown>();
  const outcome = Promise.withResolvers<unknown>();
  const tunnel = await dialWebSocket(
    parseAddress(address),
    TUNNEL_PATH,
    {
      authorization: `Bearer ${TOKEN}`,
      "x-recurse-server-id": "second-server",
      "x-recurse-server-secret": "s".repeat(32),
      "x-recurse-session": "one",
      "x-recurse-received": "0",
    },
    {
      onMessage: (data) => {
        const frame = decodeFrame(data)!;
        if (frame.kind === Kind.welcome)
          welcomed.resolve(unpackJson(frame.body).json.link);
        if (frame.kind === Kind.control)
          outcome.resolve(unpackJson(frame.body).json);
      },
      onClose: () => outcome.resolve("closed"),
    },
  );
  cleanup.push(() => tunnel.close());
  const link = await welcomed.promise;
  child.kill("SIGSTOP");
  const removed = await fetch(`${base}/${id}`, {
    method: "DELETE",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ agent: cid, expected_version: second.version }),
  });
  expect(removed.status).toBe(503);
  tunnel.send(
    encodeFrame({
      kind: Kind.control,
      seq: 1,
      ack: 0,
      channel: 1,
      body: packJson({ op: "worktrees", conversations: [], link }),
    }),
  );
  child.kill("SIGCONT");
  expect(await outcome.promise).toEqual({ started: false });
  await client.commands();
  const restored = await fetch(`${base}/${id}/restore`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      agent: cid,
      version: first.version,
      expected_version: second.version,
    }),
  });
  expect(restored.status).toBe(200);
  const latest = ((await restored.json()) as { version: string }).version;
  expect(latest).not.toBe(first.version);
  const file = `${base}/${id}/file?agent=${cid}&path=index.md`;
  expect(await (await fetch(file)).text()).toBe("# One\n");
  expect(await exists(join(repo, ".git"))).toBe(true);
  const trash = join(environmentDir, "servers", serverId, ".trash");
  expect((await exists(trash)) ? await readdir(trash) : []).toEqual([]);

  const receipt = join(home, "artifact_repos", cid, `.deleted-${id}.json`);
  await writeFile(
    receipt,
    JSON.stringify({
      owner_agent_id: cid,
      id,
      title: "Stalled",
      version: latest,
      deletion_id: "pending-receipt",
      notification_pending: true,
    }),
  );
  await app.stop();
  const again = await serve({ ...env, RECURSE_DEFAULT_ENVIRONMENT: "m1" });
  await until(
    async () =>
      (JSON.parse(await readFile(receipt, "utf8")) as { finalized?: boolean })
        .finalized === true,
    30_000,
  );
  expect(await exists(join(repo, ".git"))).toBe(false);
  expect(
    await (
      await fetch(file.replace(app.running.url, again.running.url))
    ).status,
  ).toBe(404);
}, 90_000);

// Feature: #3934 Artifacts live on a remote default environment and are served from it
test("on a remote default environment, an agent's Artifact is created, published, restored, given saved app state and deleted there, an empty Artifact folder there is pruned on reap, nothing changes on the server, and every route answers 503 once it stops", async () => {
  const environmentDir = await mkdtemp(join(tmpdir(), "default-environment-"));
  const environment = await startEnvironment({
    dataDir: environmentDir,
    port: 0,
    hostname: "127.0.0.1",
    token: TOKEN,
    release: "test",
    env: {
      ...process.env,
      RECURSE_ENVIRONMENT_TOKEN: TOKEN,
      GIT_DIR: "/nonexistent",
    },
  });
  cleanup.push(() => environment.stop());
  const { app, client, env, serverId } = await serveWithDefault(
    environment.address("127.0.0.1"),
  );
  const data = env.CHAT_DATA_DIR!;
  const cid = String(
    (await app.app.instance.create.create({ title: "Home", muted: true })).id,
  );
  const opened = await app.app.instance.durable.open(cid);
  await setSafetyReviewOff(opened.conversation, true, BACKGROUND_CONTEXT);
  const home = join(environmentDir, "servers", serverId, "data");
  const [, created] = await app.turn(cid, [
    step("tool_search", { query: "artifact" }),
    step("artifact", { action: "create", title: "Notes on m1" }),
  ]);
  const { id, path } = JSON.parse(created!.split("<harness>")[0]!) as {
    id: string;
    path: string;
  };
  const repo = join(home, "artifact_repos", cid, id);
  expect(await exists(join(repo, ".git"))).toBe(true);
  expect(await exists(join(data, "artifact_repos", cid, id))).toBe(false);

  const [committed] = await app.turn(cid, [
    step("bash", {
      command: `unset GIT_DIR && cd "${path}" && printf '# Kept on m1\\n' > index.md && git add index.md && git commit -q -m 'Add notes'`,
    }),
  ]);
  expect(committed).toContain('"command": "publish"');
  const base = `${app.running.url}/api/artifacts`;
  const listed = (await (await fetch(`${base}?agent=${cid}`)).json()) as {
    artifacts: { id: string; title: string; status: string }[];
  };
  expect(listed.artifacts).toMatchObject([
    { id, title: "Notes on m1", status: "ready" },
  ]);
  const limited = await app.app.instance.create.create({
    title: "Local only",
    environment: "local",
    muted: true,
    permissions: {
      name: "custom",
      set: { tools: ["plugin:artifacts"], environments: ["local"] },
    },
  });
  const caller = await ensureAgentToken(data, String(limited.id));
  for (const method of ["read", "change"]) {
    const blocked = await fetch(
      `${app.running.url}/api/v1/plugins/artifacts/${method}`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-loopback-token": caller,
        },
        body: JSON.stringify({
          agent: cid,
          id,
          ...(method === "change" && { title: "Outside" }),
        }),
      },
    );
    expect(blocked.status).toBe(403);
    expect(await blocked.text()).toContain("home environment, m1");
  }
  await rename(repositories(app.app.instance), cid, id, "Renamed on m1");
  const renamed = (await (await fetch(`${base}?agent=${cid}`)).json()) as {
    artifacts: { title: string }[];
  };
  expect(renamed.artifacts[0]!.title).toBe("Renamed on m1");
  await rename(repositories(app.app.instance), cid, id, "Notes on m1");
  const file = `${base}/${id}/file?agent=${cid}&path=index.md`;
  const served = await fetch(file);
  expect(served.status).toBe(200);
  expect(await served.text()).toBe("# Kept on m1\n");
  expect(await exists(join(data, "artifact_repos", cid))).toBe(false);

  const serverFiles = () => filesUnder(data, "");
  const before = await serverFiles();
  const ctx = repositories(app.app.instance);
  const versions = async () =>
    (
      (await (await fetch(`${base}/${id}/versions?agent=${cid}`)).json()) as {
        versions: { version: string }[];
      }
    ).versions.map((row) => row.version);
  const [first] = await versions();
  await writeFile(join(repo, "index.md"), "# Published by the server\n");
  const second = await publish(ctx, cid, id, { expected: first });
  expect(second.version).not.toBe(first);
  expect(await (await fetch(file)).text()).toBe("# Published by the server\n");
  const restore = (version: string, expected: string) =>
    fetch(`${base}/${id}/restore`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        agent: cid,
        version,
        expected_version: expected,
      }),
    });
  expect((await restore(first!, String(second.version))).status).toBe(200);
  const [restored] = await versions();
  expect(await versions()).toEqual([restored, second.version!, first]);
  expect(await readFile(join(repo, "index.md"), "utf8")).toBe("# Kept on m1\n");
  expect(await (await fetch(file)).text()).toBe("# Kept on m1\n");

  const state = `${base}/${id}/app-state?agent=${cid}`;
  expect(await (await fetch(state)).text()).toBe("null");
  const saved = await fetch(state, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ count: 3 }),
  });
  expect(saved.status).toBe(204);
  expect(await (await fetch(state)).json()).toEqual({ count: 3 });
  expect(
    JSON.parse(
      await readFile(join(repo, ".git", "recurse-app-state.json"), "utf8"),
    ),
  ).toEqual({ count: 3 });
  const source = join(environmentDir, "state.json");
  await writeFile(source, JSON.stringify({ count: 4 }));
  const [replaced] = await app.turn(cid, [
    step("artifact", { action: "state", id, set_file: source }),
  ]);
  expect(replaced).toContain('{"count":4}');
  expect(await (await fetch(state)).json()).toEqual({ count: 4 });

  const alias = String(
    (await app.app.instance.create.create({ title: "Alias", muted: true })).id,
  );
  await symlink(
    join(home, "artifact_repos", cid),
    join(home, "artifact_repos", alias),
  );
  const aliased = await fetch(`${base}/${id}`, {
    method: "DELETE",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ agent: alias, expected_version: restored }),
  });
  expect(aliased.status).toBe(409);
  expect(await exists(join(repo, ".git"))).toBe(true);
  expect(
    await exists(join(home, "artifact_repos", cid, `.deleted-${id}.json`)),
  ).toBe(false);

  const removed = await fetch(`${base}/${id}`, {
    method: "DELETE",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ agent: cid, expected_version: restored }),
  });
  expect(removed.status).toBe(200);
  expect(await exists(repo)).toBe(false);
  expect(
    await readdir(join(environmentDir, "servers", serverId, ".trash")),
  ).toHaveLength(1);
  expect((await fetch(file)).status).toBe(404);

  const reaped = String(
    (await app.app.instance.create.create({ title: "Gone", muted: true })).id,
  );
  const empty = join(home, "artifact_repos", reaped);
  await mkdir(empty, { recursive: true });
  await writeFile(join(empty, ".revision"), "stamp");
  await app.app.instance.reap.reap(reaped);
  expect(await exists(empty)).toBe(false);
  expect(
    await readdir(join(environmentDir, "servers", serverId, ".trash")),
  ).toHaveLength(1);

  const [kept] = await app.turn(cid, [
    step("artifact", { action: "create", title: "Second on m1" }),
  ]);
  const other = (JSON.parse(kept!.split("<harness>")[0]!) as { id: string }).id;
  const [added] = await app.turn(cid, [
    step("artifact", { action: "create", title: "Third on m1" }),
  ]);
  const third = (JSON.parse(added!.split("<harness>")[0]!) as { id: string })
    .id;
  for (const [older, newer] of [
    [other, third],
    [third, other],
  ]) {
    for (const [artifact, year] of [
      [older!, 2030],
      [newer!, 2031],
    ] as const) {
      const time = new Date(Date.UTC(year, 0, 1));
      const gitDir = join(home, "artifact_repos", cid, artifact, ".git");
      for (const name of [GIT_REF, "HEAD"])
        await utimes(join(gitDir, name), time, time).catch(() => {});
    }
    const cut = await fetch(`${base}?agent=${cid}&status=draft&limit=1`);
    expect(await cut.json()).toMatchObject({ artifacts: [{ id: newer }] });
  }
  const thirdGit = join(home, "artifact_repos", cid, third, ".git");
  await writeFile(join(thirdGit, "packed-refs"), "");
  for (const [name, year] of [
    ["packed-refs", 2025],
    ["HEAD", 2040],
  ] as const) {
    const time = new Date(Date.UTC(year, 0, 1));
    await utimes(join(thirdGit, name), time, time);
  }
  const inOrder = await fetch(`${base}?agent=${cid}&status=draft&limit=1`);
  expect(await inOrder.json()).toMatchObject({ artifacts: [{ id: other }] });
  await environment.stop();
  await until(() => client.state.state !== "connected", 30_000);
  expect((await fetch(file)).status).toBe(503);
  expect((await fetch(`${base}?agent=${cid}`)).status).toBe(503);
  expect((await fetch(`${base}/${other}/app-state?agent=${cid}`)).status).toBe(
    503,
  );
  expect((await restore(first!, first!)).status).toBe(503);
  const refused = await fetch(`${base}/${other}`, {
    method: "DELETE",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ agent: cid, expected_version: first }),
  });
  expect(refused.status).toBe(503);
  const artifactRoots = [
    join(data, "artifact_repos") + "/",
    join(data, "trash") + "/",
  ];
  expect(
    (await serverFiles()).filter(
      (path) =>
        !before.includes(path) &&
        artifactRoots.some((root) => path.startsWith(root)),
    ),
  ).toEqual([]);
});
