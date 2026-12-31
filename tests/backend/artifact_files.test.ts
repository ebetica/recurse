import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as artifacts from "../../src/extensions/plugins/artifacts";
import { exchange, requestBytes } from "./http_corpus";
import { buildRoutesApp, type RoutesApp } from "./http_routes_app";

import seed from "./fixtures/http_files/seed.json";

let app: RoutesApp;
const ids = new Map<string, string>();

beforeAll(async () => {
  app = await buildRoutesApp(
    await mkdtemp(join(tmpdir(), "artifact-files-")),
    seed.conversations,
  );
  const context = { ...app.artifacts, anyKind: true };
  for (const item of seed.artifacts) {
    const created = await artifacts.create(context, {
      owner: item.owner,
      title: item.title,
    });
    ids.set(item.ref, created.id);
    const repo = created.repo_path;
    let previous: string | undefined;
    for (const version of item.versions) {
      for (const [name, text] of Object.entries(version.files))
        await writeFile(join(repo, name), text as string);
      const info = await artifacts.publish(
        context,
        item.owner,
        String(created.id),
      );
      expect(info.version).not.toBe(previous);
      previous = String(info.version);
    }
  }
});

afterAll(() => app.dispose());

// Regression: #1989 HTML artifact file was not previewed inline
test("HTML artifacts preview inline with a themed page and download as a named file", async () => {
  const artifact = ids.get("art_a")!;
  const html = await app.get(
    `/api/artifacts/${artifact}/file?agent=owner-a&path=index.html`,
  );
  expect(html.status).toBe(200);
  expect(html.headers["content-disposition"]).toBe(
    'inline; filename="index.html"',
  );
  expect(html.headers["content-security-policy"]).toBe(
    artifacts.ARTIFACT_ACTIVE_CSP,
  );
  const download = await app.get(
    `/api/artifacts/${artifact}/file?agent=owner-a&path=index.html&download=1`,
  );
  expect(download.status).toBe(200);
  expect(download.headers["content-disposition"]).toBe(
    `attachment; filename="recurse-report.html"; filename*=UTF-8''recurse-report.html`,
  );
  const page = await app.get(`/api/artifacts/${artifact}/page?agent=owner-a`);
  expect(page.status).toBe(200);
  expect(page.headers["content-disposition"]).toBe(
    'inline; filename="index.html"',
  );
  expect(page.headers["content-security-policy"]).toBe(
    artifacts.ARTIFACT_APP_PAGE_CSP,
  );
  const pageBytes = await exchange(
    app.running.port,
    requestBytes({
      method: "GET",
      path: `/api/artifacts/${artifact}/page?agent=owner-a`,
    }),
  );
  const pageText = Buffer.from(pageBytes).toString("utf8");
  expect(pageText).toContain("<h1>hi</h1>");
  expect(pageText).toContain('id="recurse-theme"');
  expect(
    (await app.get(`/api/artifacts/${artifact}/page?agent=owner-b`)).status,
  ).toBe(200);
}, 120_000);

test("images become available across agents only after publication", async () => {
  const png = new Uint8Array(Buffer.from(seed.png, "hex"));
  const artifact = await artifacts.create(app.artifacts, {
    owner: "owner-a",
    title: "Image document",
  });
  const repo = String(artifact.repo_path);
  await mkdir(join(repo, "nested"));
  await writeFile(join(repo, "index.md"), "# Image document\n");
  await artifacts.publish(app.artifacts, "owner-a", String(artifact.id));
  await writeFile(join(repo, "nested", "picture.png"), png);
  const artifactImage = (agent: string) =>
    fetch(
      `${app.running.url}/api/artifacts/${artifact.id}/file?${new URLSearchParams({ agent, path: "nested/picture.png" })}`,
    );
  expect((await artifactImage("owner-a")).status).toBe(404);
  await artifacts.publish(app.artifacts, "owner-a", String(artifact.id));
  const published = await artifactImage("owner-a");
  expect(published.status).toBe(200);
  expect(new Uint8Array(await published.arrayBuffer())).toEqual(png);
  expect((await artifactImage("owner-b")).status).toBe(200);
});

// Regression: #3674 Artifact image previews must not read outside the published tree.
test("artifact file reads refuse traversal and symlink escapes", async () => {
  const owner = "owner-a";
  const created = await artifacts.create(app.artifacts, {
    owner,
    title: "Image guide",
  });
  const artifact = String(created.id);
  const repo = String(created.repo_path);
  const fileUrl = `/api/artifacts/${artifact}/file?agent=${owner}&path=`;
  await writeFile(join(repo, "index.md"), "# Image guide\n");
  await artifacts.publish(app.artifacts, owner, artifact);
  const ownerRoot = join(app.artifacts.artifactsDir, owner);
  const outside = join(ownerRoot, "outside-figure.svg");
  const escape = join(repo, "alias-figure.svg");
  await writeFile(outside, '<svg xmlns="http://www.w3.org/2000/svg"/>');
  await symlink(outside, escape);
  try {
    for (const [path, status] of [
      ["../outside-figure.svg", 400],
      [outside, 400],
      ["alias-figure.svg", 404],
    ] as const) {
      expect((await app.get(fileUrl + encodeURIComponent(path))).status).toBe(
        status,
      );
      expect(
        (
          await app.get(
            `/api/conversations/${owner}/path-image?${new URLSearchParams({ artifact, path })}`,
          )
        ).status,
      ).toBe(404);
    }
    expect(
      (await app.get(fileUrl + "%2e%2e%2foutside-figure.svg")).status,
    ).toBe(400);

    await Bun.$`git -C ${repo} add -- alias-figure.svg`.quiet();
    const tree = (await Bun.$`git -C ${repo} write-tree`.text()).trim();
    const commit = (
      await Bun.$`git -C ${repo} commit-tree ${tree} -p HEAD -m ${"Track the image symlink"}`.text()
    ).trim();
    const published = (
      await Bun.$`git -C ${repo} rev-parse ${artifacts.GIT_REF}`.text()
    ).trim();
    await Bun.$`git -C ${repo} update-ref ${artifacts.GIT_REF} ${commit}`.quiet();
    const refused = await app.get(fileUrl + "alias-figure.svg");
    const broken = await app.get(
      `/api/artifacts?agent=${owner}&selected=${artifact}`,
    );
    await Bun.$`git -C ${repo} update-ref ${artifacts.GIT_REF} ${published}`.quiet();
    expect([refused.status, refused.body]).toEqual([
      400,
      { json: { detail: "artifact tree contains a symlink or submodule" } },
    ]);
    expect(broken.status).toBe(200);
    const left = (broken.body as { json: { artifacts: { id: string }[] } }).json
      .artifacts;
    expect(left.map(({ id }) => id)).toContain(ids.get("art_a")!);
    expect(left.map(({ id }) => id)).not.toContain(artifact);
  } finally {
    await unlink(escape);
    await unlink(outside);
  }
});

test("artifacts open across conversations and the list identifies a deleted selection", async () => {
  const other = ids.get("art_b")!;
  expect(
    (await app.get(`/api/artifacts/${other}/file?agent=owner-b&path=notes.md`))
      .status,
  ).toBe(200);
  for (const agent of ["owner-a", "owner-zz"])
    expect(
      (
        await app.get(
          `/api/artifacts/${other}/file?agent=${agent}&path=notes.md`,
        )
      ).status,
    ).toBe(200);
  const gone = await artifacts.create(app.artifacts, {
    owner: "owner-b",
    title: "Gone",
    source: { path: "index.md", bytes: new TextEncoder().encode("Gone") },
  });
  const listed = async (agent: string, selected: string) =>
    (await (
      await fetch(
        `${app.running.url}/api/artifacts?agent=${agent}&limit=1&selected=${selected}`,
      )
    ).json()) as { artifacts: { id: string }[]; deleted_selected?: string };
  for (const selected of [other, gone.id])
    expect(
      (await listed("owner-b", selected)).artifacts.map(({ id }) => id),
    ).toContain(selected);
  await artifacts.deleteArtifact(
    app.artifacts,
    "owner-b",
    gone.id,
    gone.version!,
  );
  expect((await listed("owner-a", gone.id)).deleted_selected).toBe(gone.id);
});

// Regression: #4410 same-second Artifacts were listed by id, so an older one opened.
test("artifacts published in the same second are listed latest first", async () => {
  const context = { ...app.artifacts, now: () => new Date(1e12) };
  const made: string[] = [];
  for (const title of ["Alpha", "Zulu", "Mike"])
    made.unshift(
      (
        await artifacts.create(context, {
          owner: "owner-b",
          title,
          source: { path: "index.md", bytes: new TextEncoder().encode(title) },
        })
      ).id,
    );
  const listed = (await (
    await fetch(`${app.running.url}/api/artifacts?agent=owner-b`)
  ).json()) as { artifacts: { id: string }[] };
  expect(
    listed.artifacts.map(({ id }) => id).filter((id) => made.includes(id)),
  ).toEqual(made);
});

test("Settings lists deleted agents’ artifacts newest first and counts unreadable entries", async () => {
  const left: string[] = [];
  for (const [owner, now] of [
    ["deleted-z", 1],
    ["deleted-a", 3],
    ["deleted-m", 2],
  ] as const) {
    const made = await artifacts.create(
      { ...app.artifacts, now: () => new Date(now * 1e12) },
      {
        owner,
        title: owner,
        source: { path: "index.md", bytes: new TextEncoder().encode("Kept") },
      },
    );
    left[3 - now] = made.id;
  }
  await mkdir(
    join(app.artifacts.artifactsDir, "deleted-b", "Torn-aa11", ".git"),
    { recursive: true },
  );
  const leftovers = (await (
    await fetch(`${app.running.url}/api/settings/deleted-agents-artifacts`)
  ).json()) as { artifacts: { id: string }[]; unreadable: number };
  expect(leftovers.artifacts.map(({ id }) => id)).toEqual(left);
  expect(leftovers.unreadable).toBe(1);
});

test("the owner can save app state across conversations but agents cannot read or change it", async () => {
  const artifact = ids.get("art_a")!;
  const base = app.running.url;
  const state = (agent: string) =>
    `${base}/api/artifacts/${artifact}/app-state?agent=${agent}`;
  const ownState = state("owner-a");
  const json = { "content-type": "application/json", origin: base };
  const put = (
    url: string,
    headers: Record<string, string>,
    body = '{"attendees":2}',
  ) => fetch(url, { method: "PUT", headers, body });
  expect((await fetch(ownState)).status).toBe(200);
  expect((await put(ownState, json)).status).toBe(204);
  for (const agent of ["owner-b", "missing-owner"]) {
    expect((await fetch(state(agent))).status).toBe(200);
    expect((await put(state(agent), json)).status).toBe(204);
  }
  for (const origin of ["null", "https://another-site.example"]) {
    const denied = await put(ownState, { ...json, origin }, "false");
    expect(denied.status).toBe(403);
    expect(await denied.json()).toEqual({
      detail: "cross-site request blocked",
    });
  }
  const authorization = `Bearer ${(await app.backendKeys.mint("app-state-test")).key}`;
  for (const marker of [
    { "x-recurse-agent": "" },
    { "x-recurse-agent-caller": "owner-a", authorization },
    { "x-loopback-token": app.loopbackToken },
  ] as Record<string, string>[]) {
    expect((await fetch(ownState, { headers: marker })).status).toBe(403);
    expect((await put(ownState, { ...json, ...marker }, "false")).status).toBe(
      403,
    );
  }
  expect(
    (await put(ownState, { ...json, "content-type": "text/plain" })).status,
  ).toBe(415);
  expect((await put(ownState, json, "attendees:2")).status).toBe(400);
  expect(
    (await put(ownState, json, JSON.stringify("ä".repeat(131072)))).status,
  ).toBe(413);
  for (const prefix of ["/api", "/api/backends/remote"]) {
    const response = await exchange(
      app.running.port,
      requestBytes({
        method: "PUT",
        path: `${prefix}/artifacts/${artifact}/app-state?agent=owner-a`,
        headers: [["Content-Length", String(256 * 1024 + 1)]],
      }),
    );
    expect(Buffer.from(response).toString()).toStartWith("HTTP/1.1 413");
  }
  const saved = await fetch(ownState, { headers: { authorization } });
  expect(saved.status).toBe(200);
  expect(saved.headers.get("cache-control")).toBe("private, no-store");
  expect(await saved.json()).toEqual({ attendees: 2 });
  expect(
    (
      await fetch(ownState, {
        headers: { "if-none-match": saved.headers.get("etag")! },
      })
    ).status,
  ).toBe(304);
});
