import { afterAll, expect, test } from "bun:test";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { captureFixture } from "./fixture_subprocess";
import { noGitPath } from "./fixtures/no_git_path";
import { linkDependencies } from "./linked_dependencies";
import { STRICT_ISOLATED_PATH_ENV } from "../../src/local_roots";

const ROOT = resolve(import.meta.dir, "../..");
const BUN = process.execPath;
const scratch = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "no-git-"));
const NO_GIT = noGitPath(join(scratch, "missing"));
const STUB_GIT = noGitPath(join(scratch, "stub"), true);
const VERSION = (await Bun.file(join(ROOT, "package.json")).json()).version;

afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function isolatedEnv(root: string, path: string): Record<string, string> {
  mkdirSync(root, { recursive: true });
  chmodSync(root, 0o700);
  const env: Record<string, string> = {
    PATH: path,
    RECURSE_ISOLATED_ROOT: root,
  };
  for (const [name, relative] of Object.entries(STRICT_ISOLATED_PATH_ENV)) {
    const dir = join(root, relative);
    mkdirSync(dir, { recursive: true });
    chmodSync(dir, 0o700);
    env[name] = dir;
  }
  return env;
}

test("recurse --version prints the version without git and the commit with it", async () => {
  for (const path of [NO_GIT, STUB_GIT]) {
    const result = await captureFixture([BUN, "src/local.ts", "--version"], {
      cwd: ROOT,
      env: { ...process.env, PATH: path },
    });
    expect([
      result.exitCode,
      result.stdout.toString(),
      result.stderr.toString(),
    ]).toEqual([0, `recurse ${VERSION}\n`, ""]);
  }
  const withGit = await captureFixture([BUN, "src/release.ts"], {
    cwd: ROOT,
    env: process.env,
  });
  expect(withGit.stdout.toString()).toMatch(
    new RegExp(`^recurse ${VERSION} \\([0-9a-f]+\\)\\n$`),
  );
});

test("build stamp without git tracks build input contents", async () => {
  const root = join(scratch, "checkout");
  mkdirSync(join(root, "web/dist"), { recursive: true });
  writeFileSync(join(root, "package.json"), "{}");
  writeFileSync(join(root, "web/app.ts"), "one");
  writeFileSync(join(root, "web/dist/app.js"), "built");
  const stamp = async (action: string) =>
    (
      await captureFixture(
        [BUN, join(ROOT, "src/build_stamp.cli.ts"), action, root],
        {
          cwd: root,
          env: { ...process.env, PATH: NO_GIT },
        },
      )
    ).exitCode;
  expect([
    await stamp("check"),
    await stamp("write"),
    await stamp("check"),
  ]).toEqual([1, 0, 0]);
  writeFileSync(join(root, "web/dist/app.js"), "rebuilt");
  expect(await stamp("check")).toBe(0);
  writeFileSync(join(root, "web/app.ts"), "two");
  expect(await stamp("check")).toBe(1);
});

test("a Git repository target without git stops the launcher with the install line", async () => {
  const local = join(scratch, "isolated", "target");
  mkdirSync(join(local, ".git"), { recursive: true });
  for (const [target, path] of [
    [local, NO_GIT],
    [local, STUB_GIT],
  ] as const) {
    const env = isolatedEnv(join(scratch, "isolated"), path);
    const result = await captureFixture(
      [BUN, join(ROOT, "src/local.ts"), "--once", target],
      { cwd: ROOT, env },
    );
    expect([result.exitCode, result.stderr.toString()]).toEqual([
      1,
      expect.stringContaining(
        "[recurse] Install git to use a Git repository target.\n",
      ),
    ]);
  }
});

test("a downloaded checkout without git builds and serves a plain folder", async () => {
  const checkout = join(scratch, "download");
  const tracked = await captureFixture(
    ["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    {
      cwd: ROOT,
    },
  );
  for (const path of tracked.stdout.toString().split("\0").filter(Boolean)) {
    mkdirSync(dirname(join(checkout, path)), { recursive: true });
    copyFileSync(join(ROOT, path), join(checkout, path));
  }
  linkDependencies(checkout);
  const root = join(scratch, "plain-root");
  const env = { ...isolatedEnv(root, NO_GIT), PORT: "0" };
  mkdirSync(join(root, "folder"));
  const server = Bun.spawn(
    [BUN, join(checkout, "src/local.ts"), "--once", join(root, "folder")],
    { cwd: checkout, env, stdout: "pipe", stderr: "pipe" },
  );
  let log = "";
  try {
    const decoder = new TextDecoder();
    for await (const chunk of server.stdout) {
      log += decoder.decode(chunk, { stream: true });
      if (log.includes("recurse server listening on")) break;
    }
  } finally {
    server.kill("SIGTERM");
    await server.exited;
  }
  expect(log, await new Response(server.stderr).text()).toContain(
    "recurse server listening on",
  );
}, 180_000);
