import { afterEach, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildApp, WebLogSink } from "../../src/web/app";
import { until } from "./fixtures/durable_host/host";
import { appWorld, PASSWORD } from "./web_app_support";

const TOKEN = "rmt_test-token-0123456789abcdef";
const ROOT = resolve(import.meta.dir, "../..");
const cleanup: (() => unknown)[] = [];

afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

function startServe(dataDir: string, port: number) {
  const child = Bun.spawn(
    [
      process.execPath,
      "src/environments/serve/cli.ts",
      "--port",
      String(port),
      "--host",
      "127.0.0.1",
      "--data",
      dataDir,
    ],
    {
      cwd: ROOT,
      env: { ...process.env, HOME: dataDir, RECURSE_ENVIRONMENT_TOKEN: TOKEN },
      stdout: "pipe",
      stderr: "inherit",
    },
  );
  cleanup.push(() => child.kill());
  return child;
}

async function addressOf(child: ReturnType<typeof startServe>) {
  let text = "";
  for await (const chunk of child.stdout) {
    text += new TextDecoder().decode(chunk);
    const match = /Address: https:\/\/[^:]+(:\d+#sha256=\S+)/.exec(text);
    if (match) return `https://127.0.0.1${match[1]}`;
  }
  throw new Error(`serve printed no address: ${text}`);
}

function spawnCli(args: string[], env: Record<string, string>) {
  return Bun.spawn(
    [process.execPath, "src/environments/manage_cli.ts", ...args],
    {
      cwd: ROOT,
      env: { ...env, PATH: process.env.PATH! },
      stdout: "pipe",
      stderr: "pipe",
      stdin: "ignore",
    },
  );
}

async function cli(args: string[], env: Record<string, string>) {
  const child = spawnCli(args, env);
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, code };
}

test("./recurse environment signs in with a password file, waits for serve, lists and removes", async () => {
  const { root, env } = appWorld({ password: true });
  const app = await buildApp({ env, sink: new WebLogSink(() => {}) });
  const running = await app.serve({ port: 0 });
  cleanup.push(() => running.close());
  await until(() => app.instance.lifecycle.readinessSnapshot().ready, 30_000);
  const serveData = await mkdtemp(join(tmpdir(), "manage-cli-serve-"));
  const probe = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => new Response(),
  });
  const port = probe.port!;
  probe.stop(true);
  const first = startServe(serveData, port);
  const address = await addressOf(first);
  first.kill();
  await first.exited;
  const files = join(root, "files");
  await mkdir(files);
  await writeFile(join(files, "token"), TOKEN, { mode: 0o600 });
  await writeFile(join(files, "password"), `${PASSWORD}\n`);
  await chmod(join(files, "password"), 0o600);
  await writeFile(join(files, "wrong"), "not-the-password-xyz");
  await chmod(join(files, "wrong"), 0o600);
  const cliEnv = {
    CHAT_DATA_DIR: env.CHAT_DATA_DIR!,
    RECURSE_CALLER_CWD: files,
  };
  const server = ["--server", running.url];

  const wrong = await cli(
    ["list", ...server, "--password-file", "wrong"],
    cliEnv,
  );
  expect(wrong.code).toBe(1);
  expect(wrong.stdout).toBe("");
  expect(wrong.stderr).toContain("sign-in refused");
  expect(wrong.stderr + wrong.stdout).not.toContain("not-the-password-xyz");

  const signIn = ["--password-file", "password", ...server];
  const adding = spawnCli(
    ["add", "sb1", address, "--token-file", "token", "--wait", "60", ...signIn],
    cliEnv,
  );
  const stdout = new Response(adding.stdout).text();
  let waited = "";
  for await (const chunk of adding.stderr) {
    waited += new TextDecoder().decode(chunk);
    if (waited.includes("waiting for sb1")) break;
  }
  startServe(serveData, port);
  expect(await adding.exited).toBe(0);
  const added = { stdout: await stdout, stderr: waited };
  expect(JSON.parse(added.stdout)).toMatchObject({
    label: "sb1",
    status: "connected",
  });

  const listed = await cli(["list", ...signIn], cliEnv);
  expect(listed.code).toBe(0);
  expect(JSON.parse(listed.stdout).environments).toMatchObject([
    { label: "sb1" },
  ]);

  const removed = await cli(["remove", "sb1", ...signIn], cliEnv);
  expect(removed.code).toBe(0);
  expect(JSON.parse(removed.stdout)).toMatchObject({ forgotten: true });
  expect(added.stderr + listed.stderr + removed.stderr).not.toContain(PASSWORD);
});
