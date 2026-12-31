import { expect, test } from "bun:test";
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  rmdir,
  symlink,
  writeFile,
} from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { run } from "../../src/extensions/plugins/artifacts/artifacts/page/index";
import {
  git,
  searchArtifactGitIn,
} from "../../src/extensions/plugins/artifacts/artifacts/store/git";
import { context as resolveContext } from "../../src/extensions/plugins/artifacts/artifacts/store/layout";
import * as artifacts from "../../src/extensions/plugins/artifacts";
import { makeContext } from "./fixtures/artifacts/operations";
import { retire, sweep } from "../../src/utils/trash";

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

async function writeHangingCommand(
  scratch: string,
  overflow: boolean,
): Promise<{ script: string; groupPath: string; descendantPath: string }> {
  const groupPath = join(scratch, "git-group");
  const descendantPath = join(scratch, "git-descendant");
  const output = overflow
    ? `head -c ${artifacts.GIT_OUTPUT_MAX + 1} /dev/zero\n`
    : "";
  const hook = [
    "#!/bin/sh",
    "set -eu",
    "sleep 60 &",
    "child=$!",
    `ps -o pgid= -p $$ | tr -d ' ' > ${shellQuote(groupPath)}`,
    `printf '%s\\n' "$child" > ${shellQuote(descendantPath)}`,
    output.trimEnd(),
    'wait "$child"',
    "",
  ]
    .filter((line) => line !== "")
    .join("\n");
  const script = join(scratch, "hang.sh");
  await writeFile(script, hook, { mode: 0o700 });
  return { script, groupPath, descendantPath };
}

async function expectProcessGone(pid: number, label: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
      throw error;
    }
    if (Date.now() >= deadline) throw new Error(`${label} is still running`);
    await Bun.sleep(25);
  }
}

async function expectKilledProcesses(
  groupPath: string,
  descendantPath: string,
): Promise<void> {
  const groupId = Number((await readFile(groupPath, "utf8")).trim());
  const descendantId = Number((await readFile(descendantPath, "utf8")).trim());
  expect(Number.isSafeInteger(groupId)).toBe(true);
  expect(Number.isSafeInteger(descendantId)).toBe(true);
  await expectProcessGone(-groupId, `Git process group ${groupId}`);
  await expectProcessGone(descendantId, `Git descendant ${descendantId}`);
}

for (const mode of ["timeout", "overflow"] as const) {
  test(`Git ${mode} cancellation kills its process group and descendant`, async () => {
    const temp = await mkdtemp(join(tmpdir(), "recurse-artifacts-cancel-"));
    const root = join(temp, "instance");
    const context = makeContext(root);
    try {
      const source = join(temp, "initial.md");
      await writeFile(source, "initial\n");
      const item = await artifacts.create(context, {
        owner: "agent-A",
        title: `Git ${mode}`,
        source,
      });
      const repo = String(item.repo_path);
      await writeFile(join(repo, "updated.md"), "updated\n");
      const hook = await writeHangingCommand(temp, mode === "overflow");
      const command = git(
        resolveContext({ ...context, gitTimeoutMs: 3_000 }),
        repo,
        ["-c", `alias.hang=!${hook.script}`, "hang"],
      );
      if (mode === "timeout") {
        await expect(command).rejects.toMatchObject({
          name: "ArtifactGitStopped",
          message: "artifact Git operation timed out",
        });
      } else {
        await expect(command).rejects.toMatchObject({
          name: "ArtifactLimit",
          message: "artifact Git output exceeds the limit",
        });
      }
      await expectKilledProcesses(hook.groupPath, hook.descendantPath);
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  });
}

test("Git ref CAS, owner lookup, no-follow source reads, and tombstones work on real repositories", async () => {
  const temp = await mkdtemp(join(tmpdir(), "recurse-artifacts-live-"));
  const root = join(temp, "instance");
  const context = makeContext(root);
  const source = join(temp, "source.md");
  const symlinkSource = join(temp, "source-link.md");
  try {
    await writeFile(source, "# First\n");
    const item = await artifacts.create(context, {
      owner: "agent-A",
      title: "CAS test",
      source,
    });
    const id = String(item.id);
    const repo = String(item.repo_path);
    expect(await artifacts.resolveOwner(context, id)).toBe("agent-A");
    await writeFile(join(repo, "index.md"), "# Second\n");
    await writeFile(join(repo, ".git", "index.lock"), "");
    await expect(
      artifacts.publish(context, "agent-A", id, {
        expected: String(item.version),
      }),
    ).rejects.toBeInstanceOf(artifacts.ArtifactConflict);
    await rm(join(repo, ".git", "index.lock"));
    const next = await artifacts.publish(context, "agent-A", id, {
      expected: String(item.version),
    });
    expect(next.version).not.toBe(item.version);
    await expect(
      artifacts.publish(context, "agent-A", id, {
        expected: String(item.version),
      }),
    ).rejects.toBeInstanceOf(artifacts.ArtifactConflict);
    const [metadata, bytes] = await artifacts.fileBytes(
      context,
      "agent-A",
      id,
      "index.md",
    );
    expect(metadata.owner).toBe("agent-A");
    expect(bytes.toString("utf8")).toBe("# Second\n");
    expect(
      (await artifacts.listArtifacts(context, "agent-B")).artifacts,
    ).toEqual([]);

    await symlink(source, symlinkSource);
    await expect(
      artifacts.create(context, {
        owner: "agent-A",
        title: "Linked source",
        source: symlinkSource,
      }),
    ).rejects.toBeInstanceOf(artifacts.ArtifactInvalid);

    const removed = await artifacts.deleteArtifact(
      context,
      "agent-A",
      id,
      String(next.version),
    );
    expect(removed.already_deleted).toBe(false);
    await expect(artifacts.get(context, "agent-A", id)).rejects.toBeInstanceOf(
      artifacts.ArtifactNotFound,
    );
    const receipt = join(
      context.artifactsDir,
      "agent-A",
      `.deleted-${id}.json`,
    );
    const written = await readFile(receipt, "utf8");
    await writeFile(
      receipt,
      JSON.stringify({ ...JSON.parse(written), version: [next.version] }),
    );
    await expect(
      artifacts.deleteArtifact(context, "agent-A", id, String(next.version)),
    ).rejects.toBeInstanceOf(artifacts.ArtifactCorrupt);
    await writeFile(receipt, written);
    expect(
      await artifacts.finalizeDelete(
        context,
        "agent-A",
        id,
        String(removed.deletion_id),
      ),
    ).toBe(true);
    expect(await artifacts.recoverableDeletions(context)).toEqual([]);
    expect(basename(repo)).toBe(id);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test("new documents, apps and slide decks publish; older kinds stay readable", async () => {
  const temp = await mkdtemp(join(tmpdir(), "recurse-artifacts-kinds-"));
  const legacy = makeContext(join(temp, "instance"));
  const context = { ...legacy, anyKind: false };
  const refusal = (call: Promise<unknown>) =>
    call.then(
      () => "published",
      (error: Error) => `${error.name}: ${error.message}`,
    );
  try {
    const svg = join(temp, "chart.svg");
    await writeFile(svg, "<svg></svg>");
    const old = await artifacts.create(legacy, {
      owner: "agent-A",
      title: "Old chart",
      source: svg,
    });
    const id = String(old.id);
    const repo = String(old.repo_path);
    expect((await artifacts.get(context, "agent-A", id)).entry).toBe(
      "chart.svg",
    );
    const [meta, bytes] = await artifacts.fileBytes(
      context,
      "agent-A",
      id,
      "chart.svg",
    );
    expect([meta.media_type, bytes.toString()]).toEqual([
      "image/svg+xml",
      "<svg></svg>",
    ]);
    await writeFile(join(repo, "notes.txt"), "two");
    expect(await refusal(artifacts.publish(context, "agent-A", id))).toBe(
      "ArtifactInvalid: an Artifact needs index.md (Doc), slides.json (Slides) or index.html (App) at the top level",
    );
    expect((await artifacts.get(context, "agent-A", id)).version).toBe(
      old.version,
    );
    const commitDeck = async (element: object) => {
      await writeFile(
        join(repo, "slides.json"),
        JSON.stringify({
          format: "recurse-slides/1",
          theme: "paper",
          slides: [
            {
              id: "intro",
              layout: "title",
              elements: [
                { id: "heading", type: "text", text: "# Chart", ...element },
              ],
            },
          ],
        }),
      );
      await Bun.$`git -C ${repo} add --all`.quiet();
      return (
        await Bun.$`git -C ${repo} commit -m "Update deck"`.quiet()
      ).stderr.toString();
    };
    expect(await commitDeck({})).toMatch(/"command":\s*"publish"/);
    const deck = await artifacts.get(context, "agent-A", id);
    expect([deck.kind, deck.format, deck.entry]).toEqual([
      "slides",
      "slides",
      "slides.json",
    ]);
    expect(
      await commitDeck({
        text: `Site${"|Count".repeat(39)}\n---${"|---".repeat(39)}${"\nMarsh".repeat(30)}`,
      }),
    ).toContain(
      "slides[0].elements[0].text exceeds the 1000-cell Markdown table budget",
    );
    expect(await commitDeck({ w: 1300 })).toContain(
      "slides[0].elements[0].w must be a number between 1 and 1280",
    );
    expect(
      await commitDeck({ type: "image", text: undefined, src: "../chart.svg" }),
    ).toContain("slides[0].elements[0].src must be a relative path");
    expect(await commitDeck({ onclick: "alert()" })).toContain(
      "slides[0].elements[0].onclick is not a supported field",
    );
    expect((await artifacts.get(context, "agent-A", id)).version).toBe(
      deck.version,
    );
    await writeFile(join(repo, "index.md"), "# Chart\n");
    const hook = join(repo, ".git", "hooks", "post-commit");
    const unsafeHook =
      "ArtifactConflict: Artifact post-commit hook is not a small regular file; preserve it before enabling automatic publication";
    await writeFile(
      hook,
      `#!/bin/sh\n# Recurse Artifact: commit = publish.\n${"#".repeat(70_000)}\n`,
    );
    expect(await refusal(artifacts.get(context, "agent-A", id))).toBe(
      unsafeHook,
    );
    await rm(hook);
    await symlink(join(temp, "chart.svg"), hook);
    expect(await refusal(artifacts.get(context, "agent-A", id))).toBe(
      unsafeHook,
    );
    await rm(hook);
    await Bun.$`mkfifo ${hook}`.quiet();
    expect(await refusal(artifacts.get(context, "agent-A", id))).toBe(
      unsafeHook,
    );
    await rm(hook);
    await artifacts.get(context, "agent-A", id);
    await Bun.$`git -C ${repo} add --all`.quiet();
    const globalConfig = join(temp, "gitconfig");
    await writeFile(
      globalConfig,
      `[core]\n hooksPath = ${join(temp, "shared-hooks")}\n`,
    );
    const committed =
      await Bun.$`git -C ${repo} commit -m ${"Add document entry"}`
        .env({ ...process.env, GIT_CONFIG_GLOBAL: globalConfig })
        .quiet();
    expect(committed.stderr.toString()).toMatch(/"command":\s*"publish"/);
    const document = await artifacts.get(context, "agent-A", id);
    expect([document.format, document.entry]).toEqual(["markdown", "index.md"]);
    const restored = await artifacts.restore(
      context,
      "agent-A",
      id,
      String(old.version),
      String(document.version),
    );
    expect(restored.entry).toBe("chart.svg");
    const [, restoredBytes] = await artifacts.fileBytes(
      context,
      "agent-A",
      id,
      "chart.svg",
    );
    expect(restoredBytes.toString()).toBe("<svg></svg>");
    expect(
      await refusal(
        artifacts.create(context, {
          owner: "agent-A",
          title: "Chart",
          source: svg,
        }),
      ),
    ).toBe(
      'ArtifactInvalid: create a Doc from Markdown (.md) or an App from HTML (.html), not "chart.svg"',
    );
    const page = join(temp, "page.html");
    await writeFile(page, "<p>hello</p>");
    const app = await artifacts.create(context, {
      owner: "agent-A",
      title: "Page",
      source: page,
    });
    expect([app.format, app.entry]).toEqual(["html", "index.html"]);
    await writeFile(join(app.repo_path, "index.md"), "# Chart");
    await writeFile(join(app.repo_path, "slides.json"), "invalid");
    const mixed = await artifacts.publish(context, "agent-A", app.id);
    expect([mixed.format, mixed.entry]).toEqual(["html", "index.html"]);
    expect(
      (
        await artifacts.pageBytes(context, "agent-A", String(app.id))
      ).toString(),
    ).not.toContain('id="recurse-theme"');
    expect(
      (await artifacts.listArtifacts(context, "agent-A")).artifacts,
    ).toHaveLength(2);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

// Regression: #4135 published Markdown could exhaust the viewer before sanitization.
test("a costly Markdown commit leaves the last readable Artifact published", async () => {
  const temp = await mkdtemp(join(tmpdir(), "artifact-markdown-"));
  const trash = await mkdtemp(join(tmpdir(), "artifact-markdown-trash-"));
  const context = makeContext(join(temp, "instance"));
  const owner = "agent-A";
  try {
    const source = join(temp, "source.md");
    await writeFile(
      source,
      `# First

[site]: https://example.org/ "See > "

${"It's a [site] ('guide' to reading).\n\n".repeat(500)}
"See above for details."`,
    );
    const item = await artifacts.create(context, {
      owner,
      title: "Guide",
      source,
    });
    const repo = String(item.repo_path);
    for (const [file, markdown, reason] of [
      [
        "index.md",
        `${"a|".repeat(500)}\n${"-|".repeat(500)}\n${"a\n".repeat(2000)}`,
        "table cells",
      ],
      [
        "guide.markdown",
        `[x]: / "${"'\n".repeat(1500)}"\n\n${"[x] ".repeat(1000)}`,
        "reference links",
      ],
      ["punctuation.md", "!".repeat(100000), "paragraph"],
      ["spans.md", "`code` ".repeat(30000), "paragraph"],
      [
        "tabs.md",
        "intro\n" + ("-\t" + "!".repeat(500) + "\n").repeat(25),
        "paragraph",
      ],
      [
        "continued.md",
        `> [x]:\n> (docs)\n>"see ]: here\n>\n>${"'".repeat(3000)}"\n\n${"[x] ".repeat(1000)}`,
        "reference links",
      ],
      [
        "links.md",
        "[".repeat(1000) + "item" + "](url)".repeat(1000),
        "nesting",
      ],
      ["nested.md", "(".repeat(2000) + "item" + ")".repeat(2000), "nesting"],
      ["emphasis.md", "*".repeat(2000) + "word" + "*".repeat(2000), "emphasis"],
      [
        "title.md",
        `\\[x\\]\n[x]: (docs)>example "one\n\nmore\n${"'".repeat(3000)}"\n\n${"[x] ".repeat(1000)}`,
        "reference links",
      ],
    ] as const) {
      await writeFile(join(repo, file), markdown);
      await Bun.$`git -C ${repo} add --all`.quiet();
      const result = await Bun.$`git -C ${repo} commit -m ${file}`.quiet();
      expect(result.stderr.toString()).toContain(
        `${file}: Too complex to format`,
      );
      expect(result.stderr.toString()).toContain(reason);
      expect(
        (await artifacts.get(context, owner, String(item.id))).version,
      ).toBe(item.version);
      await writeFile(join(repo, file), "# Fixed");
    }
  } finally {
    retire(temp, trash);
    sweep(trash, 1);
    await rmdir(trash);
  }
});

test("publishing an app builds one self-contained page per version", async () => {
  const temp = await mkdtemp(join(tmpdir(), "recurse-artifacts-app-"));
  const context = makeContext(join(temp, "instance"));
  try {
    const item = await artifacts.create(context, {
      owner: "agent-A",
      title: "App",
    });
    const id = String(item.id);
    const repo = String(item.repo_path);
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    );
    await writeFile(
      join(repo, "index.html"),
      '<!doctype html><link rel="stylesheet" href="./style.css"><img src="./dot.png" alt="dot"><script type="module" src="./app.tsx"></script>',
    );
    await writeFile(join(repo, "style.css"), "h1 { color: green }");
    await writeFile(join(repo, "dot.png"), new Uint8Array(png));
    await writeFile(
      join(repo, "app.tsx"),
      'const label: string = "first build";\ndocument.body.append(label);\n',
    );
    await Bun.$`mkdir -p ${join(repo, "node_modules", "x")} && echo 1 > ${join(repo, "node_modules", "x", "i.js")}`;
    const first = await artifacts.publish(context, "agent-A", id);
    const html = (await artifacts.pageBytes(context, "agent-A", id)).toString();
    expect(html).toContain("first build");
    expect(html).toContain("color:green");
    expect(html).not.toContain('id="recurse-theme"');
    expect(html).toContain("data:image/png;base64,");
    expect(html).not.toContain("app.tsx");
    const tracked = await Bun.$`git -C ${repo} ls-files`.text();
    expect(tracked).not.toContain("node_modules");

    await writeFile(join(repo, "app.tsx"), "const broken = ;\n");
    const failure = artifacts.publish(context, "agent-A", id);
    await expect(failure).rejects.toBeInstanceOf(artifacts.ArtifactBuild);
    await expect(failure).rejects.toThrow("app.tsx:1");
    expect((await artifacts.get(context, "agent-A", id)).version).toBe(
      first.version,
    );

    await writeFile(
      join(repo, "app.tsx"),
      'document.body.append("second build");\n',
    );
    await artifacts.publish(context, "agent-A", id);
    expect(
      (await artifacts.pageBytes(context, "agent-A", id)).toString(),
    ).toContain("second build");
    await artifacts.restore(context, "agent-A", id, String(first.version));
    expect(
      (await artifacts.pageBytes(context, "agent-A", id)).toString(),
    ).toContain("first build");
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}, 60_000);

test("an app build reads the committed version, and racing publishes never corrupt it", async () => {
  const temp = await mkdtemp(join(tmpdir(), "recurse-artifacts-app-"));
  const context = makeContext(join(temp, "instance"));
  try {
    const item = await artifacts.create(context, {
      owner: "agent-A",
      title: "App",
    });
    const id = String(item.id);
    const repo = String(item.repo_path);
    await writeFile(join(repo, "index.html"), "<p>committed page</p>");
    const git = `git -C ${shellQuote(repo)} -c user.name=t -c user.email=t@t`;
    await Bun.$`sh -c ${`${git} add index.html && ${git} commit -qm v1 && ${git} update-index --skip-worktree index.html`}`;
    const outside = join(temp, "outside.html");
    await writeFile(outside, "<p>outside secret</p>");
    await rm(join(repo, "index.html"));
    await symlink(outside, join(repo, "index.html"));
    const results = await Promise.allSettled([
      artifacts.publish(context, "agent-A", id),
      artifacts.publish(context, "agent-A", id),
    ]);
    expect(results.some((r) => r.status === "fulfilled")).toBe(true);
    for (const r of results)
      if (r.status === "rejected")
        expect(r.reason).toBeInstanceOf(artifacts.ArtifactConflict);
    const html = (await artifacts.pageBytes(context, "agent-A", id)).toString();
    expect(html).toContain("committed page");
    expect(html).not.toContain("outside secret");
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}, 60_000);

test("a build that runs too long is killed with its whole process group", async () => {
  const temp = await mkdtemp(join(tmpdir(), "recurse-artifacts-run-"));
  try {
    const groupPath = join(temp, "group");
    const descendantPath = join(temp, "descendant");
    const script = `sleep 60 & printf '%s\\n' "$$" > ${shellQuote(groupPath)}; printf '%s\\n' "$!" > ${shellQuote(descendantPath)}; wait`;
    const result = await run(["sh", "-c", script], temp, 500, temp);
    expect(result.code).toBe(1);
    expect(result.log).toContain("timed out");
    await expectKilledProcesses(groupPath, descendantPath);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test("build children see no parent secrets, and macros never run", async () => {
  const temp = await mkdtemp(join(tmpdir(), "recurse-artifacts-env-"));
  const context = makeContext(join(temp, "instance"));
  process.env.RECURSE_TEST_SECRET = "sentinel-secret";
  try {
    const env = await run(["sh", "-c", "env"], temp, 5_000, temp);
    expect(env.code).toBe(0);
    expect(env.log).not.toContain("sentinel-secret");
    expect(env.log).toContain(`HOME=${temp}`);

    const item = await artifacts.create(context, {
      owner: "agent-A",
      title: "App",
    });
    const id = String(item.id);
    const repo = String(item.repo_path);
    const marker = join(temp, "macro-ran");
    await writeFile(
      join(repo, "index.html"),
      '<!doctype html><script type="module" src="./app.ts"></script>',
    );
    await writeFile(
      join(repo, "m.ts"),
      `import { writeFileSync } from "node:fs";\nexport function m() { writeFileSync(${JSON.stringify(marker)}, "x"); return 1; }\n`,
    );
    await writeFile(
      join(repo, "app.ts"),
      'import { m } from "./m.ts" with { type: "macro" };\ndocument.body.append(String(m()));\n',
    );
    const failure = artifacts.publish(context, "agent-A", id);
    await expect(failure).rejects.toBeInstanceOf(artifacts.ArtifactBuild);
    await expect(failure).rejects.toThrow("Macros are disabled");
    expect(await lstat(marker).catch(() => null)).toBeNull();
  } finally {
    delete process.env.RECURSE_TEST_SECRET;
    await rm(temp, { recursive: true, force: true });
  }
}, 60_000);

test("a repository whose .git is a symlink or redirects elsewhere is rejected", async () => {
  const temp = await mkdtemp(join(tmpdir(), "recurse-artifacts-gitlink-"));
  const context = makeContext(join(temp, "instance"));
  try {
    const item = await artifacts.create(context, {
      owner: "agent-A",
      title: "Linked metadata",
    });
    const id = String(item.id);
    const repo = String(item.repo_path);
    const moved = join(temp, "elsewhere.git");
    await Bun.$`mv ${join(repo, ".git")} ${moved}`;
    await symlink(moved, join(repo, ".git"));
    await writeFile(join(repo, "index.md"), "changed\n");
    await expect(
      artifacts.publish(context, "agent-A", id),
    ).rejects.toMatchObject({ name: "ArtifactCorrupt" });
    await expect(artifacts.get(context, "agent-A", id)).rejects.toMatchObject({
      name: "ArtifactCorrupt",
    });
    await rm(join(repo, ".git"));
    await Bun.$`mv ${moved} ${join(repo, ".git")}`;
    await artifacts.get(context, "agent-A", id);
    await writeFile(join(repo, ".git", "commondir"), `${moved}\n`);
    await expect(artifacts.get(context, "agent-A", id)).rejects.toMatchObject({
      name: "ArtifactCorrupt",
    });
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}, 60_000);

// Regression: #3774 server Git ran fsmonitor from an agent-written .git/config and agent hooks
test("server-side Git never runs commands from repository config or hooks", async () => {
  const temp = await mkdtemp(join(tmpdir(), "recurse-artifacts-gitconfig-"));
  const context = makeContext(join(temp, "instance"));
  try {
    const item = await artifacts.create(context, {
      owner: "agent-A",
      title: "Config commands",
    });
    const id = String(item.id);
    const repo = String(item.repo_path);
    const hookMarker = join(temp, "hook-ran");
    const configMarker = join(temp, "config-ran");
    const script = join(temp, "monitor.sh");
    await writeFile(script, `#!/bin/sh\ntouch ${shellQuote(configMarker)}\n`, {
      mode: 0o700,
    });
    await writeFile(
      join(repo, ".git", "hooks", "pre-commit"),
      `#!/bin/sh\ntouch ${shellQuote(hookMarker)}\n`,
      { mode: 0o700 },
    );
    const agentGit = `git -C ${shellQuote(repo)}`;
    await Bun.$`sh -c ${`${agentGit} remote add origin ${shellQuote(join(temp, "remote.git"))} && ${agentGit} config pull.rebase false && ${agentGit} config branch.main.remote origin && ${agentGit} config branch.main.merge refs/heads/main`}`;
    const configPath = join(repo, ".git", "config");
    const config = await readFile(configPath, "utf8");
    await writeFile(join(repo, "index.md"), "changed\n");
    for (const unsafe of [
      `[core]\n\tfsmonitor = ${script}\n`,
      `[core]\n\thookspath = x \\\n[recurse]\n\tsshCommand = ${script}\n`,
    ]) {
      await writeFile(configPath, `${config}${unsafe}`);
      await expect(
        artifacts.publish(context, "agent-A", id),
      ).rejects.toMatchObject({ name: "ArtifactCorrupt" });
    }
    expect(existsSync(configMarker)).toBe(false);
    await writeFile(configPath, config);
    await artifacts.publish(context, "agent-A", id);
    expect(existsSync(hookMarker)).toBe(false);
    const title = 'A "quoted" \\ title; # not a comment';
    await artifacts.rename(context, "agent-A", id, title);
    expect((await artifacts.get(context, "agent-A", id)).title).toBe(title);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}, 60_000);

// Regression: #4125 A delayed post-commit publisher moved the published ref behind a newer commit.
test("a delayed post-commit publish never rolls back a newer publication", async () => {
  const temp = await mkdtemp(join(tmpdir(), "artifact-hook-race-"));
  const context = makeContext(join(temp, "instance"));
  try {
    const item = await artifacts.create(context, {
      owner: "agent-A",
      title: "Concurrent hooks",
      source: { path: "index.md", bytes: new TextEncoder().encode("first\n") },
    });
    const repo = item.repo_path;
    await writeFile(join(repo, "index.md"), "second\n");
    await Bun.$`git -C ${repo} -c core.hooksPath=/dev/null commit -qam second`;
    await writeFile(join(repo, "index.md"), "third\n");
    await writeFile(
      join(temp, "git"),
      `#!/bin/sh
set -eu
case " $* " in
  *" ls-tree "*)
    if test -f ${shellQuote(join(temp, "restore"))}; then
      rm ${shellQuote(join(temp, "restore"))}
      git -C ${shellQuote(repo)} update-ref refs/recurse/published ${item.version} $(git -C ${shellQuote(repo)} rev-parse refs/recurse/published)
    elif mkdir ${shellQuote(join(temp, "once"))} 2>/dev/null; then
      cd ${shellQuote(repo)}
      git -c core.hooksPath=/dev/null commit -qam third
      git update-ref refs/recurse/versions/$(git rev-parse HEAD) HEAD
      git update-ref refs/recurse/published HEAD $(git rev-parse refs/recurse/published)
    fi;;
  *" update-ref --no-deref refs/recurse/published "*|*" update-ref --stdin "*)
    if test -f ${shellQuote(join(temp, "advance"))}; then
      cd ${shellQuote(repo)}
      git -c core.hooksPath=/dev/null commit -qam fifth
    fi;;
esac
exec git "$@"
`,
      { mode: 0o700 },
    );
    searchArtifactGitIn([temp]);
    try {
      await artifacts.publish(context, item.owner, item.id, {
        committed: true,
      });
    } catch (error) {
      expect(error).toBeInstanceOf(artifacts.ArtifactConflict);
    }
    const published = await artifacts.get(context, item.owner, item.id);
    const latest = (await Bun.$`git -C ${repo} rev-parse HEAD`.text()).trim();
    expect(await Bun.$`git -C ${repo} show HEAD:index.md`.text()).toBe(
      "third\n",
    );
    expect(published.version).toBe(latest);
    await writeFile(join(repo, "index.md"), "fourth\n");
    await Bun.$`git -C ${repo} -c core.hooksPath=/dev/null commit -qam fourth`;
    await writeFile(join(repo, "index.md"), "fifth\n");
    await writeFile(join(temp, "advance"), "");
    try {
      await artifacts.publish(context, item.owner, item.id, {
        committed: true,
      });
    } catch (error) {
      expect(error).toBeInstanceOf(artifacts.ArtifactConflict);
    }
    expect(await Bun.$`git -C ${repo} show HEAD:index.md`.text()).toBe(
      "fifth\n",
    );
    expect((await artifacts.get(context, item.owner, item.id)).version).toBe(
      latest,
    );
    await rm(join(temp, "advance"));
    const fifth = await Bun.$`git -C ${repo} rev-parse HEAD`.text();
    await writeFile(join(temp, "restore"), "");
    try {
      await artifacts.publish(context, item.owner, item.id, {
        committed: true,
      });
    } catch (error) {
      expect(error).toBeInstanceOf(artifacts.ArtifactConflict);
    }
    expect(await Bun.$`git -C ${repo} rev-parse HEAD`.text()).toBe(fifth);
    expect((await artifacts.get(context, item.owner, item.id)).version).toBe(
      item.version,
    );
  } finally {
    searchArtifactGitIn();
    await rm(temp, { recursive: true, force: true });
  }
});

test("a post-commit publish never lands inside a deletion, and a stale receipt stops hiding its repository", async () => {
  const temp = await mkdtemp(join(tmpdir(), "recurse-artifacts-delete-race-"));
  const base = makeContext(join(temp, "instance"));
  let during: (() => void) | null = null;
  const context = {
    ...base,
    ids: () => {
      const hook = during;
      during = null;
      hook?.();
      return base.ids!();
    },
  };
  try {
    const source = join(temp, "index.md");
    await writeFile(source, "# First\n");
    const item = await artifacts.create(context, {
      owner: "agent-A",
      title: "Raced",
      source,
    });
    const id = String(item.id);
    const repo = join(context.artifactsDir, "agent-A", id);
    const agentGit = `git -C ${shellQuote(repo)}`;
    await writeFile(join(repo, "index.md"), "# Second\n");
    await Bun.$`sh -c ${`${agentGit} -c user.name=a -c user.email=a@b -c core.hooksPath=/dev/null commit -qam second`}`;
    let hookExit = -1;
    let hookError = "";
    during = () => {
      // test-check-allow: T10 the post-commit publisher must run inside the synchronous ids() call that sits between the deletion's version check and its rename
      const hook = Bun.spawnSync([
        process.execPath,
        join(import.meta.dir, "../../src/artifacts/publish_commit.ts"),
        repo,
      ]);
      hookExit = hook.exitCode;
      hookError = hook.stderr.toString();
    };
    const removed = await artifacts.deleteArtifact(
      context,
      "agent-A",
      id,
      String(item.version),
    );
    expect(hookExit).not.toBe(0);
    expect(hookError).toContain('"code":"conflict"');
    const displaced = join(context.artifactsDir, "agent-A", `.deleted-${id}`);
    const left =
      await Bun.$`git -C ${displaced} rev-parse refs/recurse/published`.text();
    expect(left.trim()).toBe(String(removed.version));

    await writeFile(source, "# Kept\n");
    const kept = await artifacts.create(context, {
      owner: "agent-A",
      title: "Kept",
      source,
    });
    const keptId = String(kept.id);
    const keptRepo = join(context.artifactsDir, "agent-A", keptId);
    const blocker = join(context.artifactsDir, "agent-A", `.deleted-${keptId}`);
    await writeFile(blocker, "");
    await expect(
      artifacts.deleteArtifact(
        context,
        "agent-A",
        keptId,
        String(kept.version),
      ),
    ).rejects.toBeInstanceOf(artifacts.ArtifactCorrupt);
    await rm(blocker);
    const keptGit = `git -C ${shellQuote(keptRepo)}`;
    await writeFile(join(keptRepo, "index.md"), "# Changed\n");
    await Bun.$`sh -c ${`${keptGit} -c user.name=a -c user.email=a@b -c core.hooksPath=/dev/null commit -qam changed && ${keptGit} update-ref refs/recurse/published HEAD`}`;
    const [receipt] = (await artifacts.recoverableDeletions(context)).filter(
      (row) => row.id === keptId,
    );
    await expect(
      artifacts.deleteArtifact(
        context,
        "agent-A",
        keptId,
        String(receipt!.version),
      ),
    ).rejects.toBeInstanceOf(artifacts.ArtifactConflict);
    expect(
      await artifacts.cancelStaleDeletion(
        context,
        "agent-A",
        keptId,
        String(receipt!.deletion_id),
      ),
    ).toBe(true);
    expect((await artifacts.get(context, "agent-A", keptId)).title).toBe(
      "Kept",
    );
    expect(
      (await artifacts.recoverableDeletions(context)).map((row) => row.id),
    ).toEqual([id]);

    const blank = await artifacts.create(context, {
      owner: "agent-A",
      title: "Blank",
    });
    const blankId = String(blank.id);
    const blankGit = `git -C ${shellQuote(join(context.artifactsDir, "agent-A", blankId))}`;
    await writeFile(
      join(context.artifactsDir, "agent-A", blankId, "index.md"),
      "# Blank\n",
    );
    await Bun.$`sh -c ${`${blankGit} add --all && ${blankGit} -c user.name=a -c user.email=a@b -c core.hooksPath=/dev/null commit -qm first && ${blankGit} update-ref refs/recurse/published HEAD`}`;
    await expect(
      artifacts.deleteArtifact(context, "agent-A", blankId, ""),
    ).rejects.toBeInstanceOf(artifacts.ArtifactConflict);
    expect((await artifacts.get(context, "agent-A", blankId)).title).toBe(
      "Blank",
    );
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}, 60_000);

test("without a trusted git, Artifacts say to install git; the list still loads", async () => {
  const temp = await mkdtemp(join(tmpdir(), "recurse-artifacts-no-git-"));
  const context = makeContext(join(temp, "instance"));
  const source = join(temp, "index.md");
  await writeFile(source, "# Notes\n");
  const outcome = (call: Promise<unknown>) =>
    call.then(
      () => "ok",
      (error: Error) => `${error.name}: ${error.message}`,
    );
  const planted = join(dirname(context.artifactsDir), "bin");
  await mkdir(planted, { recursive: true });
  await copyFile(Bun.which("git")!, join(planted, "git"));
  await chmod(join(planted, "git"), 0o755);
  try {
    const made = await artifacts.create(context, {
      owner: "agent-A",
      title: "Notes",
      source,
    });
    const id = String(made.id);
    const missing = "ArtifactGitMissing: Install git to use Artifacts.";
    for (const dirs of [[join(temp, "empty")], [planted]]) {
      searchArtifactGitIn(dirs);
      expect([
        await outcome(
          artifacts.create(context, { owner: "agent-A", title: "New", source }),
        ),
        await outcome(artifacts.pageBytes(context, "agent-A", id)),
        await outcome(artifacts.versions(context, "agent-A", id)),
        await outcome(artifacts.listArtifacts(context, "agent-A")),
      ]).toEqual([missing, missing, missing, "ok"]);
    }
    searchArtifactGitIn([planted, dirname(Bun.which("git")!)]);
    expect(
      await outcome(
        artifacts.create(context, { owner: "agent-A", title: "New", source }),
      ),
    ).toBe("ok");
  } finally {
    searchArtifactGitIn();
    await rm(temp, { recursive: true, force: true });
  }
});
