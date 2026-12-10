import { afterAll, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gitEnv, runBounded } from "../../src/git";
import { WorkdirGit, cleanBaseRef } from "../../src/workdir_git";
import prDiff from "./fixtures/pull_request_diff.json";
import type { FileDiff, PullRequestDiff } from "../../src/shared/diff_types";
import { PullRequests, pullRequestFiles } from "../../src/pull_request";
import { measure } from "../../src/observability/startup_metrics";
import { captureFixture } from "./fixture_subprocess";
import { until } from "./fixtures/durable_host/host";
import { noGitPath } from "./fixtures/no_git_path";

const fileDiff = async (
  git: WorkdirGit,
  ...args: Parameters<WorkdirGit["diffFile"]>
) =>
  (await git.diffFile(...args)) as Omit<FileDiff, "reason"> & {
    reason: string | null;
  };

type Json = unknown;
const temp = realpathSync(
  mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "workdir-git-ts-")),
);
afterAll(() => rmSync(temp, { recursive: true, force: true }));

const BUILD_ENV = {
  GIT_AUTHOR_NAME: "Fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "Fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
  GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};
const GIT = Bun.which("git")!;

function sub(value: Json, root: string): Json {
  if (typeof value === "string") return value.replaceAll("$TMP", root);
  if (Array.isArray(value)) return value.map((v) => sub(v, root));
  if (value !== null && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, sub(v, root)]),
    );
  return value;
}

function write(path: string, data: string | Uint8Array): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, data);
}

async function build(
  ops: Json[][],
  root: string,
  env: Record<string, string>,
): Promise<void> {
  for (const op of ops) {
    const [kind, ...args] = sub(op, root) as [string, ...Json[]];
    const a = args as string[];
    if (kind === "write") write(join(root, a[0]!), a[1]!);
    else if (kind === "big") {
      const lines: string[] = [];
      let size = 0;
      for (let i = 0; size < (args[1] as number); i++) {
        const line = `${a[2]} line ${i}\n`;
        lines.push(line);
        size += line.length;
      }
      write(join(root, a[0]!), lines.join(""));
    } else if (kind === "bytes")
      write(join(root, a[0]!), Uint8Array.from(Buffer.from(a[1]!, "hex")));
    else if (kind === "many")
      for (let i = 0; i < (args[1] as number); i++)
        write(
          join(root, a[0]!, `f${String(i).padStart(3, "0")}.txt`),
          `${i}\n`,
        );
    else if (kind === "mkdir")
      mkdirSync(join(root, a[0]!), { recursive: true });
    else if (kind === "symlink") symlinkSync(a[1]!, join(root, a[0]!));
    else if (kind === "git") {
      const r = await captureFixture([GIT, ...a.slice(1)], {
        cwd: join(root, a[0]!),
        env,
      });
      if (r.exitCode !== 0) throw new Error(`git ${a.join(" ")} failed`);
    } else throw new Error(kind);
  }
}

function setupRoot(gh?: string): [string, Record<string, string>] {
  const root = realpathSync(mkdtempSync(join(temp, "r")));
  mkdirSync(join(root, "bin"));
  mkdirSync(join(root, "home"));
  symlinkSync(GIT, join(root, "bin", "git"));
  if (gh !== undefined) {
    writeFileSync(join(root, "bin", "gh"), gh);
    chmodSync(join(root, "bin", "gh"), 0o755);
  }
  return [root, { PATH: join(root, "bin"), HOME: join(root, "home") }];
}

function probeProcess(pid: number): string | undefined {
  try {
    process.kill(pid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code;
  }
  return undefined;
}

// Regression: #3572 timeout and abort settle even when a background child holds stdout.
test.each([
  ["timeout", "same-group"],
  ["abort", "same-group"],
  ["abort", "detached"],
])("Git runner settles on %s with a %s stdout holder", async (stop, group) => {
  const detached = group === "detached";
  const [root, env] = setupRoot();
  const pids = Bun.file(join(root, "pids"));
  const controller = new AbortController();
  const script = `
    const holder = \`
      await Bun.write("pids", \${process.pid} + " " + process.pid);
      while (!(await Bun.file("release").exists())) await Bun.sleep(10);
    \`;
    const child = Bun.spawn([process.execPath, "-e", holder], { stdout: "inherit", detached: ${detached} });
    if (${stop === "timeout"}) await child.exited;
    process.exit(0);
  `;
  const call = runBounded(
    [process.execPath, "-e", script],
    root,
    gitEnv(env),
    4096,
    stop === "timeout" ? 1 : 10,
    controller.signal,
  );
  let leader = 0;
  let holder = 0;
  const groupState = () => [probeProcess(-leader), probeProcess(holder)];
  let beforeRelease: ReturnType<typeof groupState> | undefined;
  const release = () => {
    beforeRelease ??= groupState();
    return Bun.write(join(root, "release"), "");
  };
  const watchdog = setTimeout(() => void release().catch(() => {}), 3500);
  try {
    while (!beforeRelease && !(holder > 1)) {
      const text = await pids.text().catch(() => "");
      [leader = 0, holder = 0] = text.split(" ").map(Number);
      if (!(holder > 1)) await Bun.sleep(10);
    }
    expect(leader).toBeGreaterThan(1);
    expect(holder).toBeGreaterThan(1);
    if (stop === "abort") {
      while (!beforeRelease && probeProcess(leader) !== "ESRCH")
        await Bun.sleep(10);
      expect(probeProcess(leader)).toBe("ESRCH");
    }
    expect(probeProcess(holder)).toBeUndefined();
    if (stop === "abort") controller.abort();
    expect(await call).toBeNull();
    expect(beforeRelease).toBeUndefined();
    expect(probeProcess(leader)).toBe("ESRCH");
    if (detached) {
      expect(probeProcess(holder)).toBeUndefined();
    } else {
      while (!beforeRelease && probeProcess(-leader) !== "ESRCH")
        await Bun.sleep(10);
      expect(beforeRelease ?? groupState()).toEqual(["ESRCH", "ESRCH"]);
    }
  } finally {
    clearTimeout(watchdog);
    await release();
    controller.abort();
    await call;
  }
});

// Regression: #2878 preserve Git config and explicit environment identity in agent shells.
test("agent Git environment preserves configured and explicit commit identity", async () => {
  const [root, env] = setupRoot();
  const globalConfig = join(root, "home", ".gitconfig");
  writeFileSync(
    globalConfig,
    "[user]\nname = Configured Human\nemail = human@example.invalid\n",
  );
  const shellEnv = gitEnv({ ...env, GIT_CONFIG_NOSYSTEM: "1" });
  await captureFixture([GIT, "init", root], { env: shellEnv });
  const tree = await captureFixture([GIT, "mktree"], {
    cwd: root,
    env: shellEnv,
  });
  for (const explicit of [false, true]) {
    const identityEnv = explicit
      ? gitEnv({
          ...shellEnv,
          GIT_AUTHOR_NAME: "Explicit Author",
          GIT_AUTHOR_EMAIL: "author@example.invalid",
          GIT_COMMITTER_NAME: "Explicit Committer",
          GIT_COMMITTER_EMAIL: "committer@example.invalid",
        })
      : shellEnv;
    const commit = await captureFixture(
      [GIT, "commit-tree", tree.stdout.toString().trim(), "-m", "identity"],
      { cwd: root, env: identityEnv },
    );
    expect(commit.exitCode).toBe(0);
    const record = await captureFixture(
      [
        GIT,
        "show",
        "-s",
        "--format=%an <%ae>|%cn <%ce>",
        commit.stdout.toString().trim(),
      ],
      { cwd: root, env: identityEnv },
    );
    expect(record.stdout.toString().trim()).toBe(
      explicit
        ? "Explicit Author <author@example.invalid>|Explicit Committer <committer@example.invalid>"
        : "Configured Human <human@example.invalid>|Configured Human <human@example.invalid>",
    );
    const tagger = await captureFixture([GIT, "var", "GIT_COMMITTER_IDENT"], {
      cwd: root,
      env: identityEnv,
    });
    expect(tagger.stdout.toString()).toStartWith(
      explicit
        ? "Explicit Committer <committer@example.invalid>"
        : "Configured Human <human@example.invalid>",
    );
  }
});

test("GitHub origin bases are scrubbed and cached by working directory", async () => {
  const [root, env] = setupRoot();
  const wg = new PullRequests({ dataDir: root, env });
  const remotes = [
    "https://token@github.com/Owner/Repo.git",
    "git@github.com:Owner/Repo.git",
    "ssh://git@github.com/Owner/Repo",
    "https://github.com.evil/Owner/Repo",
    "http://github.com/Owner/Repo",
    "https://github.com/../Repo",
    "https://github.com/Owner/Repo?token=secret",
  ];
  for (const [index, remote] of remotes.entries()) {
    const cwd = join(root, String(index));
    mkdirSync(cwd);
    await captureFixture([GIT, "init", cwd], { env });
    await captureFixture([GIT, "remote", "add", "origin", remote], {
      cwd,
      env,
    });
    expect(await wg.githubRepoUrl(cwd)).toBe(
      index < 3 ? "https://github.com/Owner/Repo" : null,
    );
  }
  const cwd = join(root, "0");
  await captureFixture([GIT, "remote", "remove", "origin"], { cwd, env });
  expect(await wg.githubRepoUrl(cwd)).toBe("https://github.com/Owner/Repo");
});

for (const value of ["--output=x", "-x"]) {
  test(`clean_base_ref ${JSON.stringify(value)}`, () => {
    expect(cleanBaseRef(value)).toBeNull();
  });
}

// Regression: #2306 compute repository diff once; keep PR refresh off the request path.
test("worktree summary computes one real diff and owns PR refresh separately", async () => {
  const [root, env] = setupRoot();
  await build(
    [
      ["mkdir", "r"],
      ["git", "r", "init", "-q", "-b", "main"],
      ["write", "r/a\té", "first\n"],
      ["bytes", "r/binary", "0001"],
      ["git", "r", "add", "-A"],
      ["git", "r", "commit", "-qm", "base"],
      ["write", "r/a\té", "second\n"],
      ["bytes", "r/binary", "0002"],
      ["write", "r/untracked", "new\n"],
    ],
    root,
    { ...env, ...BUILD_ENV },
  );
  const calls = join(root, "git-calls");
  rmSync(join(root, "bin", "git"));
  writeFileSync(
    join(root, "bin", "git"),
    `#!/bin/sh\nprintf '%s\\n' "$*" >> '${calls}'\nexec '${GIT}' "$@"\n`,
    { mode: 0o755 },
  );
  const wg = new WorkdirGit({
    repoUrl: "unused",
    repoDir: root,
    dataDir: root,
    env,
  });
  await measure(
    "summary",
    async (measurement) => {
      const result = await wg.worktreeDiff(join(root, "r"), "HEAD");
      expect(result.available).toBe(true);
      expect(result.diff).toContain("+second");
      expect(result.files).toEqual([
        { path: "a\té", additions: 1, deletions: 1, status: "modified" },
        {
          path: "binary",
          additions: null,
          deletions: null,
          status: "modified",
        },
      ]);
      expect(result.untracked).toEqual(["untracked"]);
      expect(measurement.counters.get("git_diff_subprocesses")).toBe(1);
      expect(result.currentPr).toBeNull();
    },
    { write() {} },
  );
  expect(readFileSync(calls, "utf8")).toContain("ls-files --others");
  writeFileSync(calls, "");
  expect((await wg.worktreeDiff(join(root, "r"))).untracked).toEqual([
    "untracked",
  ]);
  expect(readFileSync(calls, "utf8")).toContain("ls-files --others");
  writeFileSync(calls, "");
  for (const [base, include] of [
    ["main", true],
    ["HEAD", false],
  ] as const) {
    expect(
      (
        await wg.worktreeDiff(
          join(root, "r"),
          base,
          "stored",
          undefined,
          include,
        )
      ).untracked,
    ).toEqual([]);
  }
  expect(readFileSync(calls, "utf8")).not.toContain("ls-files");
  const [head, overlay] = await Promise.all([
    wg.worktreeDiff(join(root, "r"), "HEAD"),
    wg.worktreeDiff(join(root, "r"), "HEAD", "stored", undefined, false),
  ]);
  expect(head.untracked).toEqual(["untracked"]);
  expect(overlay.untracked).toEqual([]);
});

test("a gh lookup past its timeout is killed, reads as no PR and backs off", async () => {
  const pidFile = join(temp, "gh.pid");
  const [root, env] = setupRoot(
    `#!/bin/sh\necho $$ >> ${pidFile}\nexec /bin/sleep 30\n`,
  );
  await build(
    [
      ["mkdir", "r"],
      ["git", "r", "init", "-q", "-b", "main"],
      ["git", "r", "commit", "-q", "--allow-empty", "-m", "a"],
      ["git", "r", "remote", "add", "origin", "https://github.com/o/r"],
      ["git", "r", "update-ref", "refs/remotes/origin/main", "HEAD"],
      ["git", "r", "branch", "-q", "--set-upstream-to", "origin/main"],
    ],
    root,
    { ...env, ...BUILD_ENV },
  );
  const logged: unknown[] = [];
  const wg = new PullRequests({
    dataDir: root,
    env,
    log: (event, fields) => logged.push({ event, reason: fields.reason }),
  });
  const started = performance.now();
  expect(await wg.branchPr(join(root, "r"), "test")).toBeNull();
  console.log("gh lookup elapsed ms", performance.now() - started);
  const pid = (await Bun.file(pidFile).text()).trim();
  expect(await Bun.file(`/proc/${pid}/stat`).exists()).toBe(false);
  expect(await wg.pullRequestDiff(prDiff.pr.url)).toMatchObject({
    available: false,
  });
  expect((await Bun.file(pidFile).text()).trim()).toBe(pid);
  expect(logged).toEqual([
    { event: "gh_call", reason: "test" },
    { event: "gh_call_skipped", reason: "pull_request_diff" },
    { event: "gh_call_skipped", reason: "pull_request_description" },
  ]);
}, 20_000);

test("branch PR lookups are rate-limited, skip final and default-branch closed PRs, and set the open PR base", async () => {
  const [root, env] = setupRoot(
    '#!/bin/sh\nprintf "%s\\n" "$*" >> "$GH_CALLS"\n[ "$1" = api ] && exec /bin/cat "$GH_LIMITS"\nexec /bin/cat "$GH_PR"\n',
  );
  const pr = {
    number: 1801,
    title: "Re-record the managed Pi wrapper on every root preparation",
    url: "https://github.com/ebetica/recurse/pull/1801",
    state: "OPEN",
    baseRefName: "main",
    headRepository: { name: "r" },
    headRepositoryOwner: { login: "o" },
  };
  const [calls, payload] = [join(root, "calls"), join(root, "pr.json")];
  const limits = join(root, "limits.json");
  const fork = { ...pr, number: 9, headRepositoryOwner: { login: "fork" } };
  write(payload, JSON.stringify([fork, pr]));
  let clock = 0;
  await build(
    [
      ["mkdir", "r"],
      ["git", "r", "init", "-q", "-b", "main"],
      ["write", "r/a", "base\n"],
      ["git", "r", "add", "-A"],
      ["git", "r", "commit", "-qm", "base"],
      ["git", "r", "update-ref", "refs/remotes/origin/main", "HEAD"],
      ["git", "r", "checkout", "-qb", "feature"],
      ["write", "r/a", "branch\n"],
      ["git", "r", "commit", "-qam", "branch"],
      ["git", "r", "update-ref", "refs/remotes/origin/feature", "HEAD"],
      ["git", "r", "remote", "add", "origin", "https://github.com/o/r"],
      ["git", "r", "config", "branch.feature.remote", "origin"],
      ["git", "r", "config", "branch.feature.merge", "refs/heads/feature"],
      [
        "git",
        "r",
        "symbolic-ref",
        "refs/remotes/origin/HEAD",
        "refs/remotes/origin/main",
      ],
    ],
    root,
    { ...env, ...BUILD_ENV },
  );
  const lookupEnv = {
    ...env,
    GH_CALLS: calls,
    GH_PR: payload,
    GH_LIMITS: limits,
  };
  const prs = new PullRequests({
    dataDir: root,
    env: lookupEnv,
    now: () => clock,
  });
  const git = new WorkdirGit({
    repoUrl: "unused",
    repoDir: root,
    dataDir: root,
    env: lookupEnv,
    lastBranchPr: (wt, branch) => prs.lastBranchPr(wt, branch),
  });
  const wt = join(root, "r");
  const lookup = async () => (await prs.branchPr(wt, "test"))?.state ?? null;
  const called = async () =>
    (await Bun.file(calls).text()).split("\n").filter(Boolean);
  const checkout = (...args: string[]) =>
    build([["git", "r", "checkout", "-q", ...args]], root, {
      ...env,
      ...BUILD_ENV,
    });
  expect((await git.worktreeDiff(wt)).baseSource).toBe("auto:origin/main");
  expect(await lookup()).toBe("OPEN");
  const automatic = await git.worktreeDiff(wt);
  expect(automatic.base).toBe("origin/main");
  expect(automatic.currentPr?.number).toBe(1801);
  expect(automatic.files.map((file) => file.path)).toEqual(["a"]);
  expect((await fileDiff(git, wt, "a")).patch).toContain("+branch");
  expect((await git.worktreeDiff(wt, "HEAD")).baseSource).toBe("override:HEAD");
  expect(await lookup()).toBe("OPEN");
  expect(await called()).toEqual([
    "pr list --repo o/r --head feature --state all --limit 5 --json number,title,url,state,baseRefName,statusCheckRollup,headRepository,headRepositoryOwner",
  ]);
  await checkout("--detach", "HEAD");
  expect(await lookup()).toBeNull();
  expect((await git.worktreeDiff(wt, "HEAD")).currentPr).toBeNull();
  await checkout("feature");
  expect(await lookup()).toBe("OPEN");
  write(payload, JSON.stringify([{ ...pr, state: "MERGED" }]));
  for (const _ of [0, 1]) {
    clock += 61;
    expect(await lookup()).toBe("MERGED");
  }
  expect(await called()).toHaveLength(2);
  await build(
    [
      ["git", "r", "checkout", "-q", "main"],
      ["git", "r", "branch", "-q", "--set-upstream-to", "origin/main"],
    ],
    root,
    { ...env, ...BUILD_ENV },
  );
  write(payload, JSON.stringify([pr]));
  expect(await lookup()).toBe("OPEN");
  expect(await called()).toHaveLength(3);
  const track = (branch: string) =>
    Bun.spawn(["git", "config", "branch.main.merge", `refs/heads/${branch}`], {
      cwd: wt,
      env: { ...env, ...BUILD_ENV },
    }).exited;
  for (let i = 0; i <= 200; i++) {
    await track(`b${i}`);
    expect(await lookup()).toBe("OPEN");
  }
  await track("main");
  expect(await lookup()).toBe("OPEN");
  expect(await called()).toHaveLength(204);
  write(payload, "[");
  const reset = Math.round(Date.now() / 1000) + 3600;
  write(
    limits,
    JSON.stringify({ resources: { core: { remaining: 0, reset } } }),
  );
  clock += 61;
  expect(await lookup()).toBe("OPEN");
  expect((await called()).slice(204)).toEqual([
    "pr list --repo o/r --head main --state all --limit 5 --json number,title,url,state,baseRefName,statusCheckRollup,headRepository,headRepositoryOwner",
    "api rate_limit",
  ]);
  write(payload, JSON.stringify([{ ...pr, state: "MERGED" }]));
  await track("b200");
  for (const _ of [0, 1]) {
    clock += 900;
    expect(await lookup()).toBe("OPEN");
  }
  expect(await called()).toHaveLength(206);
  await track("main");
  for (const _ of [0, 1]) {
    clock += 3600;
    expect(await lookup()).toBeNull();
  }
  expect(await called()).toHaveLength(207);
  await checkout("feature");
  expect(await lookup()).toBe("MERGED");
  expect(await called()).toHaveLength(207);
}, 60_000);

// Regression: #3180 bases meet HEAD; same-name upstreams are skipped
test("default diffs meet the base branch and typed refs select committed work", async () => {
  const [root, env] = setupRoot();
  const run = (ops: Json[][]) => build(ops, root, { ...env, ...BUILD_ENV });
  await run([
    ["mkdir", "r"],
    ["git", "r", "init", "-q", "-b", "main"],
    ["write", "r/a", "base\n"],
    ["git", "r", "add", "-A"],
    ["git", "r", "commit", "-qm", "base"],
    ["git", "r", "update-ref", "refs/remotes/origin/dev", "HEAD"],
    ["git", "r", "checkout", "-qb", "feature"],
    ["write", "r/a", "branch\n"],
    ["git", "r", "commit", "-qam", "branch"],
    ["git", "r", "update-ref", "refs/remotes/origin/feature", "HEAD"],
    ["git", "r", "checkout", "-q", "main"],
    ["write", "r/later", "landed on main later\n"],
    ["git", "r", "add", "-A"],
    ["git", "r", "commit", "-qm", "later"],
    ["git", "r", "update-ref", "refs/remotes/origin/main", "HEAD"],
    [
      "git",
      "r",
      "symbolic-ref",
      "refs/remotes/origin/HEAD",
      "refs/remotes/origin/main",
    ],
    ["git", "r", "checkout", "-q", "feature"],
    ["git", "r", "remote", "add", "origin", "https://github.com/o/r"],
    ["git", "r", "config", "branch.feature.remote", "origin"],
    ["git", "r", "config", "branch.feature.merge", "refs/heads/feature"],
    ["write", "r/a", "branch\nuncommitted\n"],
  ]);
  const git = new WorkdirGit({
    repoUrl: "unused",
    repoDir: root,
    dataDir: root,
    env,
  });
  const wt = join(root, "r");
  const sha = async (ref: string) =>
    (await captureFixture([GIT, "rev-parse", ref], { cwd: wt, env })).stdout
      .toString()
      .trim();
  const [start, branched] = [await sha("main~1"), await sha("feature")];
  const base = async (override?: string) => {
    const diff = await git.worktreeDiff(wt, override);
    return {
      base: diff.base,
      baseSha: diff.baseSha,
      baseSource: diff.baseSource,
      defaultBase: diff.defaultBase,
      files: diff.files.map((file) => file.path),
    };
  };
  expect(await base()).toEqual({
    base: "origin/main",
    baseSha: start,
    baseSource: "auto:origin/main",
    defaultBase: "origin/main",
    files: ["a"],
  });
  expect((await fileDiff(git, wt, "a")).patch).toContain("+branch");
  await run([["git", "r", "config", "branch.feature.merge", "refs/heads/dev"]]);
  expect(await base()).toMatchObject({
    base: "origin/dev",
    baseSha: start,
    baseSource: "upstream:origin/dev",
  });
  expect(await base(branched)).toEqual({
    base: branched,
    baseSha: start,
    baseSource: `override:${branched}`,
    defaultBase: "origin/dev",
    files: ["a"],
  });
  const committed = await fileDiff(git, wt, "a", branched, true);
  expect(committed.patch).toContain("+branch");
  expect(committed.patch).not.toContain("uncommitted");
  expect(committed.newContent).toBe("branch\n");
  rmSync(join(wt, "a"));
  symlinkSync(join(root, "outside"), join(wt, "a"));
  expect((await fileDiff(git, wt, "a", branched, true)).newContent).toBe(
    "branch\n",
  );
  expect((await fileDiff(git, wt, "a", "HEAD")).reason).toBe(
    "path-outside-repo",
  );
  rmSync(join(wt, "a"));
  await run([["git", "r", "checkout", "-q", "--", "a"]]);
  expect(await git.worktreeDiff(wt, branched)).toMatchObject({
    selectedWork: { ref: branched, stop: "origin/main", commits: 1 },
  });
  expect(await base("main")).toMatchObject({
    baseSha: start,
    files: ["later"],
  });
  expect(await git.worktreeDiff(wt, "main")).toMatchObject({
    selectedWork: { stop: null, headSha: await sha("main"), commits: 1 },
  });
  expect((await fileDiff(git, wt, "later", "main", true)).newContent).toBe(
    "landed on main later\n",
  );
  expect(await base(start)).toMatchObject({ files: ["a"] });
  await run([
    ["git", "r", "checkout", "-q", "--", "a"],
    ["git", "r", "checkout", "-qb", "feature-b"],
    ["write", "r/stacked", "stacked\n"],
    ["git", "r", "add", "-A"],
    ["git", "r", "commit", "-qm", "stacked"],
    ["git", "r", "tag", "stacked-tag"],
    ["write", "r/untracked", "not committed\n"],
  ]);
  const stacked = await sha("feature-b");
  for (const ref of [stacked, "feature-b", "stacked-tag"]) {
    expect(await git.worktreeDiff(wt, ref)).toMatchObject({
      baseSha: branched,
      headSha: stacked,
      untracked: [],
      selectedWork: { ref, stop: "feature", commits: 1 },
      files: [{ path: "stacked" }],
    });
    expect((await fileDiff(git, wt, "stacked", ref)).patch).toContain(
      "+stacked",
    );
  }
  const snapshot = (diff: Awaited<ReturnType<typeof git.worktreeDiff>>) =>
    `${diff.baseSha}..${diff.headSha}`;
  const selected = await git.worktreeDiff(wt, "feature-b");
  await run([
    ["write", "r/stacked", "stacked\nmore\n"],
    ["git", "r", "commit", "-qam", "more stacked work"],
  ]);
  const pinned = await fileDiff(
    git,
    wt,
    "stacked",
    "feature-b",
    true,
    snapshot(selected),
  );
  expect(pinned.patch).not.toContain("+more");
  expect(pinned.newContent).toBe("stacked\n");
  const beforeParent = await git.worktreeDiff(wt, "feature-b");
  await run([["git", "r", "branch", "feature-parent", stacked]]);
  expect((await git.worktreeDiff(wt, "feature-b")).baseSha).toBe(stacked);
  expect(
    (
      await fileDiff(
        git,
        wt,
        "stacked",
        "feature-b",
        true,
        snapshot(beforeParent),
      )
    ).patch,
  ).toContain("+stacked");
  expect(
    (await fileDiff(git, wt, "stacked", "feature-b", true, "HEAD..HEAD"))
      .reason,
  ).toBe("bad-snapshot");
  await run([
    ["git", "r", "checkout", "-q", "main"],
    ["git", "r", "merge", "--no-ff", "-qm", "merge feature", "feature"],
    ["git", "r", "update-ref", "refs/remotes/origin/main", "HEAD"],
  ]);
  expect(await git.worktreeDiff(wt, "main")).toMatchObject({
    baseSha: await sha("main^1"),
    selectedWork: { stop: null, commits: 1 },
    files: [{ path: "a" }],
    untracked: [],
  });
  expect((await fileDiff(git, wt, "a", "main")).patch).toContain("+branch");
  await run([["big", "r/a", 2_000_000, "oversized patch"]]);
  const capped = await git.worktreeDiff(wt, "HEAD");
  expect(capped).toMatchObject({ available: true, truncated: true });
  const notice = "\n... [diff truncated at the 1 MiB server cap]\n";
  expect(capped.diff.endsWith(notice)).toBe(true);
  expect(Buffer.byteLength(capped.diff.slice(0, -notice.length))).toBe(
    1_000_000,
  );
});

// Regression: #2142 Git 2.55 ambiguous ref names must remain selectable
test("typed refs count a merged side branch's missing main history", async () => {
  const [root, env] = setupRoot();
  await build(
    [
      ["mkdir", "r"],
      ["git", "r", "init", "-q", "-b", "main"],
      ["write", "r/a", "a\n"],
      ["git", "r", "add", "-A"],
      ["git", "r", "commit", "-qm", "A"],
      ["git", "r", "checkout", "-qb", "side"],
      ["write", "r/s", "s\n"],
      ["git", "r", "add", "-A"],
      ["git", "r", "commit", "-qm", "S"],
      ["git", "r", "checkout", "-q", "main"],
      ["write", "r/b", "b\n"],
      ["git", "r", "add", "-A"],
      ["git", "r", "commit", "-qm", "B"],
      ["git", "r", "update-ref", "refs/remotes/origin/main", "HEAD"],
      [
        "git",
        "r",
        "symbolic-ref",
        "refs/remotes/origin/HEAD",
        "refs/remotes/origin/main",
      ],
      ["git", "r", "checkout", "-qb", "work"],
      ["write", "r/h", "h\n"],
      ["git", "r", "add", "-A"],
      ["git", "r", "commit", "-qm", "H1"],
      ["git", "r", "merge", "--no-ff", "-qm", "merge side", "side"],
    ],
    root,
    { ...env, ...BUILD_ENV },
  );
  const git = new WorkdirGit({
    repoUrl: "unused",
    repoDir: root,
    dataDir: root,
    env,
  });
  expect(await git.worktreeDiff(join(root, "r"), "work")).toMatchObject({
    selectedWork: { ref: "work", stop: "origin/main", commits: 3 },
  });
});

test("diff candidates keep ambiguous short names and <remote>/HEAD on every Git", async () => {
  const [root, env] = setupRoot();
  await build(
    [
      ["mkdir", "r"],
      ["git", "r", "init", "-q", "-b", "main"],
      ["write", "r/a", "base\n"],
      ["git", "r", "add", "-A"],
      ["git", "r", "commit", "-qm", "base"],
      ["git", "r", "branch", "example"],
      ["git", "r", "tag", "example"],
      ["git", "r", "update-ref", "refs/remotes/origin/main", "HEAD"],
      ["git", "r", "update-ref", "refs/remotes/other/main", "HEAD"],
      ["git", "r", "tag", "other/HEAD"],
      ["git", "r", "update-ref", "refs/remotes/third/main", "HEAD"],
      ["git", "r", "tag", "third/HEAD"],
      ["git", "r", "tag", "remotes/third/HEAD"],
      [
        "git",
        "r",
        "symbolic-ref",
        "refs/remotes/origin/HEAD",
        "refs/remotes/origin/main",
      ],
      [
        "git",
        "r",
        "symbolic-ref",
        "refs/remotes/other/HEAD",
        "refs/remotes/other/main",
      ],
      [
        "git",
        "r",
        "symbolic-ref",
        "refs/remotes/third/HEAD",
        "refs/remotes/third/main",
      ],
    ],
    root,
    { ...env, ...BUILD_ENV },
  );
  const git = new WorkdirGit({
    repoUrl: "unused",
    repoDir: root,
    dataDir: root,
    env,
  });
  const wt = join(root, "r");
  const { branches } = await git.diffCandidates(wt);
  expect([...branches!].sort()).toEqual([
    "heads/example",
    "main",
    "origin/HEAD",
    "origin/main",
    "other/main",
    "refs/remotes/third/HEAD",
    "remotes/other/HEAD",
    "third/main",
  ]);

  const pidFile = join(root, "candidate-pid");
  const sleep = Bun.which("sleep");
  if (!sleep)
    throw new Error("sleep is required for the Git cancellation fixture");
  rmSync(join(root, "bin", "git"));
  writeFileSync(
    join(root, "bin", "git"),
    `#!/bin/sh
if [ "$3" = for-each-ref ]; then
  printf '%s\\n' "$$" > ${Bun.$.escape(pidFile)}
  exec ${Bun.$.escape(sleep)} 30
fi
exec ${Bun.$.escape(GIT)} "$@"
`,
    { mode: 0o755 },
  );
  const controller = new AbortController();
  let settled = false;
  const pending = git.diffCandidates(wt, controller.signal).finally(() => {
    settled = true;
  });
  let pid: number | undefined;
  try {
    await until(async () => {
      if (settled) return true;
      const value = Number(
        await Bun.file(pidFile)
          .text()
          .catch(() => ""),
      );
      if (Number.isSafeInteger(value) && value > 1) pid = value;
      return pid !== undefined || settled;
    });
    if (pid === undefined)
      throw new Error("Git settled before publishing its PID");
    expect(probeProcess(pid)).toBeUndefined();
    controller.abort();
    expect(await pending).toEqual({ branches: [], commits: [], tags: [] });
    expect(probeProcess(pid)).toBe("ESRCH");
  } finally {
    controller.abort();
    if (pid !== undefined && probeProcess(pid) === undefined) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
    await pending.catch(() => undefined);
  }
});

test("PR patches decode Git-quoted paths", () => {
  expect(pullRequestFiles(prDiff.quoted.patch)[0]?.path).toBe(
    prDiff.quoted.path,
  );
});

test("PR summary, description and lazy patch share bounded fetches without a checkout", async () => {
  const [root, env] = setupRoot(
    '#!/bin/sh\nprintf "%s\\n" "$*" >> "$PR_CALLS"\n[ "$2" = view ] && exec /bin/cat "$PR_METADATA"\nexec /bin/cat "$PR_PATCH"\n',
  );
  const patch = join(root, "patch");
  const calls = join(root, "calls");
  const metadata = join(root, "metadata.json");
  write(patch, prDiff.file.patch);
  write(metadata, JSON.stringify({ body: prDiff.pr.body }));
  const git = new PullRequests({
    dataDir: root,
    env: { ...env, PR_PATCH: patch, PR_CALLS: calls, PR_METADATA: metadata },
  });
  const [summary, file] = await Promise.all([
    git.pullRequestDiff(prDiff.pr.url) as Promise<PullRequestDiff>,
    git.pullRequestDiff(prDiff.pr.url, prDiff.file.path),
  ]);
  expect(summary.files).toEqual(prDiff.summary.files);
  expect<unknown>(summary.target).toEqual(prDiff.summary.target);
  expect(summary.body).toBe(prDiff.pr.body);
  expect((await Bun.file(calls).text()).split("\n")).toHaveLength(3);
  expect<unknown>(file).toEqual(prDiff.file);
  expect((await git.pullRequestDiff(prDiff.pr.url, "missing")).available).toBe(
    false,
  );
  expect(
    (await git.pullRequestDiff("https://example.invalid/pull/2069")).available,
  ).toBe(false);
});

// Regression: #2778 one overall deadline bounds the Git metadata chain, while shared walks retain independent caller cancellation.
test("identical diffs share one git walk that dies with its last caller", async () => {
  const [root, env] = setupRoot();
  await build(
    [
      ["mkdir", "r"],
      ["git", "r", "init", "-q", "-b", "main"],
      ["write", "r/a", "base\n"],
      ["git", "r", "add", "-A"],
      ["git", "r", "commit", "-qm", "base"],
    ],
    root,
    { ...env, ...BUILD_ENV },
  );
  const pids = join(root, "diff-pids");
  rmSync(join(root, "bin", "git"));
  write(
    join(root, "bin", "git"),
    `#!/bin/sh\nfor a; do [ "$a" = diff ] && { echo $$ >> ${pids}; exec ${Bun.which("sleep")} 30; }; done\nexec ${GIT} "$@"\n`,
  );
  chmodSync(join(root, "bin", "git"), 0o755);
  const git = new WorkdirGit({
    repoUrl: "unused",
    repoDir: root,
    dataDir: root,
    env,
  });
  const wt = join(root, "r");
  const [a, b] = [new AbortController(), new AbortController()];
  const first = git.worktreeDiff(wt, "HEAD", "stored", a.signal);
  const second = git.worktreeDiff(wt, "HEAD", "stored", b.signal);
  while (!(await Bun.file(pids).exists())) await Bun.sleep(20);
  const pid = (await Bun.file(pids).text()).trim();
  const alive = (): boolean => {
    try {
      process.kill(Number(pid), 0);
      return true;
    } catch {
      return false;
    }
  };
  a.abort();
  await Bun.sleep(200);
  expect(alive()).toBe(true);
  b.abort();
  expect((await first).reason).toBe("diff-failed");
  expect(await second).toBe(await first);
  expect((await Bun.file(pids).text()).trim()).toBe(pid);
  expect(alive()).toBe(false);
  write(
    join(root, "bin", "git"),
    `#!${process.execPath}\nawait Bun.sleep(2500);\nconst child = Bun.spawn([${JSON.stringify(GIT)}, ...process.argv.slice(2)], { stdout: "inherit", stderr: "inherit" });\nprocess.exit(await child.exited);\n`,
  );
  const started = performance.now();
  const bounded = await git.worktreeDiff(wt, "HEAD");
  const elapsed = performance.now() - started;
  console.log("overall diff deadline elapsed ms", elapsed);
  expect(bounded.reason).toBe("diff-failed");
}, 20_000);

test("without git the Changes diff says to install git", async () => {
  const root = mkdtempSync(join(tmpdir(), "workdir-no-git-"));
  try {
    const wg = new WorkdirGit({
      repoUrl: "unused",
      repoDir: root,
      dataDir: root,
      env: { ...process.env, PATH: noGitPath(join(root, "no-git")) },
    });
    expect(await wg.worktreeDiff(root)).toMatchObject({
      available: false,
      reason: "git-missing",
      detail: "Install git to use the Changes pane.",
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
