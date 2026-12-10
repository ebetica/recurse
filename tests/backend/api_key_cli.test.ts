import { expect, test } from "bun:test";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Glob } from "bun";
import { buildApp, WebLogSink } from "../../src/web/app";
import { until } from "./fixtures/durable_host/host";
import { appWorld, PASSWORD } from "./web_app_support";

const ROOT = resolve(import.meta.dir, "../..");

async function cli(
  args: string[],
  env: Record<string, string>,
  script = "src/auth/api_keys_cli.ts",
) {
  const child = Bun.spawn([process.execPath, script, ...args], {
    cwd: ROOT,
    env: { ...env, PATH: process.env.PATH! },
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, code };
}

// Feature: #4044 ./recurse api-key adds, lists and revokes keys as the operator.
test("./recurse api-key adds, lists and revokes a key through the server", async () => {
  const { root, env } = appWorld({ password: true });
  const logged: string[] = [];
  const sink = new WebLogSink((line) => logged.push(line));
  const app = await buildApp({ env, sink });
  await sink.persist(env.CHAT_DATA_DIR!);
  const running = await app.serve({ port: 0 });
  try {
    await until(() => app.instance.lifecycle.readinessSnapshot().ready);
    const permissions = {
      name: "tree-only",
      set: { messages: "tree" as const, subagents: "none" as const },
    };
    const agent = String(
      (await app.instance.create.create({ title: "Router", permissions })).id,
    );
    await app.instance.create.create({ title: "Permissive" });
    const files = join(root, "files");
    await mkdir(files);
    await writeFile(join(files, "password"), `${PASSWORD}\n`);
    await chmod(join(files, "password"), 0o600);
    const cliEnv = {
      CHAT_DATA_DIR: env.CHAT_DATA_DIR!,
      RECURSE_CALLER_CWD: files,
    };
    const signIn = ["--server", running.url, "--password-file", "password"];

    const added = await cli(
      ["add", "router", "--agent", agent, "--max-agents", "7", ...signIn],
      cliEnv,
    );
    expect(added.code).toBe(0);
    expect(added.stdout.trim().split("\n")).toHaveLength(1);
    const key = JSON.parse(added.stdout) as {
      id: string;
      key: string;
      max_agents: number;
      agent: { title: string };
    };
    expect(key).toMatchObject({
      name: "router",
      max_agents: 7,
      agent: { id: agent, title: "Router" },
    });
    expect(key.key).toMatch(/^recurse-api_[a-f0-9]{16}_[a-f0-9]{64}$/);
    const version = await fetch(`${running.url}/api/v1/version`, {
      headers: { authorization: `Bearer ${key.key}` },
    });
    expect(((await version.json()) as { scope: unknown }).scope).toEqual({
      root: agent,
    });

    const listed = await cli(["list", ...signIn], cliEnv);
    expect(listed.code).toBe(0);
    expect(listed.stdout).not.toContain(key.key.slice(-64));
    expect(JSON.parse(listed.stdout)).toMatchObject([
      { id: key.id, name: "router", agent: { title: "Router" }, inert: null },
    ]);

    const cookie = (
      await fetch(`${running.url}/login`, {
        method: "POST",
        redirect: "manual",
        body: new URLSearchParams({ password: PASSWORD }),
      })
    ).headers
      .get("set-cookie")!
      .split(";")[0]!;
    const eligible = await fetch(
      `${running.url}/api/settings/api-keys/agents`,
      {
        headers: { cookie },
      },
    );
    expect(await eligible.json()).toEqual([{ id: agent, title: "Router" }]);

    const revoked = await cli(["revoke", key.id, ...signIn], cliEnv);
    expect(revoked.code).toBe(0);
    expect(JSON.parse(revoked.stdout)).toEqual({ ok: true });
    const after = await fetch(`${running.url}/api/v1/version`, {
      headers: { authorization: `Bearer ${key.key}` },
    });
    expect(after.status).toBe(401);
    const again = await cli(["revoke", key.id, ...signIn], cliEnv);
    expect(again.code).toBe(1);
    expect(again.stderr).toContain("API key not found");

    const secret = key.key.slice(-64);
    for (const output of [listed, revoked, again])
      expect(output.stdout + output.stderr).not.toContain(secret);
    expect(added.stderr).not.toContain(secret);
    expect(logged.join("")).not.toContain(secret);
    for await (const path of new Glob("**/*").scan({
      cwd: env.CHAT_DATA_DIR!,
      dot: true,
    }))
      expect(
        await readFile(join(env.CHAT_DATA_DIR!, path), "utf8").catch(() => ""),
      ).not.toContain(secret);
  } finally {
    await running.close();
  }
});

// Feature: #4053 ./recurse share-link creates, lists and revokes links as the operator.
test("./recurse share-link creates a link a guest can open, lists and revokes it", async () => {
  const { root, env } = appWorld({ password: true });
  const sink = new WebLogSink(() => {});
  const app = await buildApp({ env, sink });
  await sink.persist(env.CHAT_DATA_DIR!);
  const running = await app.serve({ port: 0 });
  try {
    await until(() => app.instance.lifecycle.readinessSnapshot().ready);
    const agent = String(
      (await app.instance.create.create({ title: "Shared" })).id,
    );
    const files = join(root, "files");
    await mkdir(files);
    await writeFile(join(files, "password"), `${PASSWORD}\n`);
    await chmod(join(files, "password"), 0o600);
    const cliEnv = {
      CHAT_DATA_DIR: env.CHAT_DATA_DIR!,
      RECURSE_CALLER_CWD: files,
    };
    const signIn = ["--server", running.url, "--password-file", "password"];
    const share = (args: string[]) =>
      cli([...args, ...signIn], cliEnv, "src/auth/share_links_cli.ts");

    const refused = await share([
      "create",
      "demo",
      "--agent",
      agent,
      "--can-message",
    ]);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("permission set");
    const created = await share([
      "create",
      "demo",
      "--agent",
      agent,
      "--expires",
      "1d",
    ]);
    expect(created.code).toBe(0);
    const link = JSON.parse(created.stdout) as {
      id: string;
      link: string;
      expires: number;
    };
    expect(link.link).toMatch(
      new RegExp(`^${running.url}/shared/${link.id}#[a-f0-9]{64}$`),
    );
    const secret = link.link.split("#")[1]!;
    const swapped = await fetch(`${running.url}/shared/${link.id}/session`, {
      method: "POST",
      headers: { origin: running.url, "content-type": "application/json" },
      body: JSON.stringify({ secret }),
    });
    expect(swapped.status).toBe(200);

    const listed = await share(["list"]);
    expect(JSON.parse(listed.stdout)).toMatchObject([
      { id: link.id, label: "demo", agent: { id: agent }, live: true },
    ]);
    const revoked = await share(["revoke", link.id]);
    expect(JSON.parse(revoked.stdout)).toEqual({ ok: true });

    for (const output of [listed, revoked, refused])
      expect(output.stdout + output.stderr).not.toContain(secret);
    expect(
      await readFile(join(env.CHAT_DATA_DIR!, "logs", "recurse.log"), "utf8"),
    ).toContain("route=/shared/:link/session status=200");
    for await (const path of new Glob("**/*").scan({
      cwd: env.CHAT_DATA_DIR!,
      dot: true,
    }))
      expect(
        await readFile(join(env.CHAT_DATA_DIR!, path), "utf8").catch(() => ""),
      ).not.toContain(secret);
  } finally {
    await running.close();
  }
});
