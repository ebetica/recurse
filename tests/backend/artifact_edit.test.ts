import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as artifacts from "../../src/extensions/plugins/artifacts";
import {
  git as runGit,
  searchArtifactGitIn,
} from "../../src/extensions/plugins/artifacts/artifacts/store/git";
import {
  commit,
  context,
  publishRef,
  receipts,
} from "../../src/extensions/plugins/artifacts/artifacts/store";
import { parseDeck, serializeDeck } from "recurse/artifacts";
import { retire, sweep } from "../../src/utils/trash";
import { until } from "./fixtures/durable_host/host";
import { buildRoutesApp } from "./http_routes_app";

let cleanup: () => Promise<void>;
afterEach(async () => {
  searchArtifactGitIn();
  await cleanup();
});

async function openDoc() {
  const bin = await mkdtemp(join(tmpdir(), "artifact-edit-"));
  const start = () => buildRoutesApp(join(bin, "instance"), ["owner", "other"]);
  let app = await start();
  cleanup = async () => {
    await app.running.close();
    const trash = join(tmpdir(), `artifact-edit-trash-${process.pid}`);
    retire(bin, trash);
    sweep(trash, 1);
  };
  const original = "Opening\n\nClosing\n";
  const doc = await artifacts.create(app.artifacts, {
    owner: "owner",
    title: "Doc",
    source: { path: "index.md", bytes: new TextEncoder().encode(original) },
  });
  const repo = join(app.artifacts.artifactsDir, "owner", doc.id);
  const page = join(repo, "index.md");
  const git = async (...args: string[]) =>
    (
      await Bun.$`git -C ${repo} -c core.hooksPath=/dev/null -c user.name=Agent -c user.email=agent@localhost ${args}`
        .quiet()
        .text()
    ).trim();
  const agent = async (value: string) => {
    await writeFile(page, value);
    await git("commit", "-qam", "Agent change");
    return (
      await artifacts.publish(app.artifacts, "owner", doc.id, {
        committed: true,
      })
    ).version!;
  };
  const request = (base: string, value: string) => ({
    agent: "owner",
    base,
    key: randomUUID(),
    files: { "index.md": value },
  });
  const put = async (
    body: unknown,
    status = 200,
    headers: Record<string, string> = {},
    id = doc.id,
  ) => {
    const origin = `http://127.0.0.1:${app.running.port}`;
    const response = await fetch(`${origin}/api/artifacts/${id}/edit`, {
      method: "PUT",
      headers: { origin, "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
    const data = await response.json();
    expect(response.status, JSON.stringify(data)).toBe(status);
    return data as {
      draft: string;
      version?: string;
      [key: string]: unknown;
    };
  };
  const restart = async () => {
    await app.running.close();
    app = await start();
  };

  const pause = async <T>(
    at: string,
    operation: () => Promise<T>,
    during: () => Promise<void>,
  ) => {
    const resume = join(bin, "resume"),
      waiting = join(bin, "waiting");
    await writeFile(
      join(bin, "git"),
      `#!/bin/sh
case " $* " in
  *" ${at} "*)
    dir=$(dirname "$0")
    touch "$dir/waiting"
    while [ ! -f "$dir/resume" ]; do sleep 0.02; done;;
esac
exec git "$@"
`,
      { mode: 0o700 },
    );
    searchArtifactGitIn([bin]);
    const pending = operation();
    try {
      await until(() => Bun.file(waiting).exists());
      searchArtifactGitIn();
      await during();
    } finally {
      searchArtifactGitIn();
      await writeFile(resume, "");
    }
    const outcome = await pending;
    await unlink(waiting);
    await unlink(resume);
    return outcome;
  };
  const hook = () =>
    artifacts
      .publish(app.artifacts, "owner", doc.id, { committed: true })
      .catch((error: unknown) => error);
  return {
    ctx: app.artifacts,
    async upload(owner: string, bytes: Buffer) {
      const origin = `http://127.0.0.1:${app.running.port}`;
      const response = await fetch(
        `${origin}/api/attachments?owner=${owner}&filename=map.png`,
        {
          method: "POST",
          headers: { origin, "content-type": "application/octet-stream" },
          body: new Uint8Array(bytes),
        },
      );
      expect(response.status).toBe(200);
      return ((await response.json()) as { id: string }).id;
    },
    doc,
    repo,
    page,
    git,
    agent,
    request,
    put,
    restart,
    pause,
    hook,
  };
}

async function openDeck({
  ctx,
  put: edit,
}: Awaited<ReturnType<typeof openDoc>>) {
  const { id, repo_path } = await artifacts.create(ctx, {
    owner: "owner",
    title: "Field trip",
  });
  const path = join(repo_path, "slides.json");
  const agent = async (source: string) => {
    await writeFile(path, source);
    return (await artifacts.publish(ctx, "owner", id)).version!;
  };
  const put = async (
    base: string,
    source: string,
    status = 200,
    key = randomUUID(),
  ) => {
    return edit(
      { agent: "owner", base, key, files: { "slides.json": source } },
      status,
      {},
      id,
    );
  };
  return { id, repo_path, path, agent, put };
}

// Regression: #4161 Reordering slides with repeated element IDs moved an agent edit to the wrong slide.
test("a clean Git merge cannot move a title between copied slides", async () => {
  const fixture = await openDoc();
  const { ctx } = fixture;
  const { id, repo_path, path, agent, put } = await openDeck(fixture);
  const slide = (id: string, element: string, text = "Title") => ({
    id,
    layout: "title",
    elements: [{ id: element, type: "text", text }],
  });
  const deck = (...slides: ReturnType<typeof slide>[]) =>
    serializeDeck(parseDeck(copied(...slides)));
  const a = slide("A", "title"),
    b = slide("B", "title");
  const legacy = async (source: string) => {
    await writeFile(path, source);
    const store = context(ctx);
    const sha = (await commit(store, repo_path, "Historical deck"))!;
    await publishRef(store, repo_path, sha);
    return sha;
  };
  const copied = (...slides: ReturnType<typeof slide>[]) =>
    JSON.stringify({ format: "recurse-slides/1", theme: "paper", slides });
  const base = await legacy(copied(a, b));
  const head = await legacy(copied(slide("A", "title", "Agent edit"), b));
  const error =
    'Element ID "title" is repeated on slides 1 and 2. Give every element in the deck a unique ID.';
  expect(await put(base, copied(b, a), 400)).toMatchObject({ detail: error });
  expect((await artifacts.get(ctx, "owner", id)).version).toBe(head);
  const fixed = deck(a, slide("B", "second"));
  expect(await put(base, fixed, 409)).toMatchObject({ conflict: true, head });
  const saved = await put(head, fixed);
  const latest = await agent(deck(slide("A", "shared"), slide("B", "second")));
  expect(
    await put(saved.version!, deck(a, slide("B", "shared")), 409),
  ).toMatchObject({ conflict: true, head: latest });
  expect((await artifacts.get(ctx, "owner", id)).version).toBe(latest);
  await expect(agent(copied(a, b))).rejects.toThrow(error);
});

// Regression: #4161 Reordering similar slides moved edited speaker notes to the wrong slide.
test("reordered notes and layout edits cannot move to another slide", async () => {
  const { agent, put, path, repo_path } = await openDeck(await openDoc());
  const slide = (id: string, notes = "Notes") => ({
    id,
    layout: "title",
    notes,
    elements: [{ id: id.toLowerCase(), type: "text", text: "Title" }],
  });
  const encode = (...slides: object[]) =>
    JSON.stringify({ format: "recurse-slides/1", theme: "paper", slides });
  const deck = (...slides: object[]) =>
    serializeDeck(parseDeck(encode(...slides)));
  const a = slide("A"),
    b = slide("B");
  const base = await agent(deck(a, b));
  const edited = deck(slide("A", "Edited"), b);
  const head = await agent(edited);
  expect(await put(base, deck(b, a), 409)).toMatchObject({
    conflict: true,
    head,
  });
  expect(await readFile(path, "utf8")).toBe(edited);
  const legacy = JSON.stringify(JSON.parse(edited), null, 2);
  const legacyHead = await agent(legacy);
  expect(await put(head, deck(b, a), 409)).toMatchObject({
    conflict: true,
    head: legacyHead,
  });
  await writeFile(join(repo_path, "unrelated.txt"), "Agent change");
  await agent(legacy);
  const repaired = await put(legacyHead, edited);
  expect(await readFile(path, "utf8")).toBe(edited);
  expect(await put(legacyHead, deck(b, a), 409)).toMatchObject({
    conflict: true,
    head: repaired.version,
  });
  expect(await put(base, legacy, 409)).toMatchObject({
    conflict: true,
    head: repaired.version,
  });
  const emptyA = { ...a, elements: [] },
    emptyB = { ...b, elements: [] };
  const empty = await agent(deck(emptyA, emptyB));
  const inserted = await agent(deck(a, emptyB));
  expect(await put(empty, deck(emptyB, emptyA), 409)).toMatchObject({
    conflict: true,
    head: inserted,
  });
  const layout = deck({ ...a, layout: "blank" }, b);
  const layoutHead = await agent(layout);
  expect(await put(base, deck(b, a), 409)).toMatchObject({
    conflict: true,
    head: layoutHead,
  });
  expect(await readFile(path, "utf8")).toBe(layout);
});

async function checkSlideMerges(fixture: Awaited<ReturnType<typeof openDoc>>) {
  const { ctx } = fixture;
  const { id, path, repo_path, agent: seed, put } = await openDeck(fixture);
  const agent = async (source: string) => {
    await writeFile(path, source);
    await commit(context(ctx), repo_path, "Agent change");
    return (await artifacts.publish(ctx, "owner", id, { committed: true }))
      .version!;
  };
  const a = { id: "title", type: "text", text: "Intro", x: 10 },
    b = { id: "body", type: "text", text: "Fieldwork" };
  const deck = (first = a, second = b, notes = "") =>
    serializeDeck(
      parseDeck(
        JSON.stringify({
          format: "recurse-slides/1",
          theme: "paper",
          slides: [
            { id: "intro", layout: "title-body", elements: [first, second] },
            { id: "end", layout: "blank", elements: [], notes },
          ],
        }),
      ),
    );
  const initial = await seed(JSON.stringify(JSON.parse(deck())));
  const base = (await put(initial, deck())).version!;
  const moved = { ...a, x: 70 },
    edited = { ...b, text: "Forest" };
  await agent(deck(a, edited));
  const key = randomUUID();
  const merged = await put(base, deck(moved), 200, key);
  expect(await readFile(path, "utf8")).toBe(deck(moved, edited));
  await agent(deck(moved, edited, "Notes"));
  const next = await put(merged.version!, deck(a, edited));
  expect(await readFile(path, "utf8")).toBe(deck(a, edited, "Notes"));
  expect(await put(base, deck(moved), 200, key)).toEqual(merged);
  const theirs = deck({ ...a, id: "same" }, edited, "Notes");
  const head = await agent(theirs);
  for (const mine of [
    deck(moved, edited, "Notes"),
    deck(a, { ...edited, id: "same" }, "Notes"),
  ])
    expect(await put(next.version!, mine, 409)).toMatchObject({
      conflict: true,
      head,
      files: { "slides.json": { ours: mine, theirs } },
    });
  await put(head, "{}", 400);
  const missing = JSON.parse(theirs);
  missing.slides[0].elements.push({
    id: "photo",
    type: "image",
    src: "removed.png",
  });
  expect(await put(head, JSON.stringify(missing), 409)).toMatchObject({
    conflict: true,
    head,
    files: { "slides.json": { base: theirs, theirs } },
  });
  expect((await artifacts.get(ctx, "owner", id)).version).toBe(head);
  expect(await readFile(path, "utf8")).toBe(theirs);
  const grow = (i: number) => {
    const large = JSON.parse(theirs);
    large.slides[i].elements.push(
      ...Array.from({ length: 56 }, (_, n) => ({
        ...b,
        id: `note-${i}-${n}`,
        text: "x".repeat(19000),
      })),
    );
    return serializeDeck(parseDeck(JSON.stringify(large)));
  };
  const largeHead = await agent(grow(0));
  expect(await put(head, grow(1), 409)).toMatchObject({
    conflict: true,
    head: largeHead,
  });
  expect((await artifacts.get(ctx, "owner", id)).version).toBe(largeHead);
}

// Feature: #4144 Browser saves preserve concurrent agent work and survive a lost response.
test("document saves merge, retain conflicts and recover interrupted publication", async () => {
  const fixture = await openDoc();
  await checkSlideMerges(fixture);
  const { doc, repo, page, git, agent, request, put, restart, pause, hook } =
    fixture;
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  );
  const withImage = (id: string) => ({
    ...request(doc.version!, `![Map](image-${id})\n\nClosing\n`),
    images: [id],
  });
  await put(withImage(await fixture.upload("other", png)), 400);
  await put(withImage(await fixture.upload("owner", Buffer.from("text"))), 400);
  await put(withImage("../map.png"), 400);
  const first = request(doc.version!, "First\n\nClosing\n");
  await put(first, 403, { origin: "https://another-site.example" });
  await put(first, 403, { "x-recurse-agent": "owner" });
  await put(request(doc.version!, "ä".repeat(1024 * 1024)), 413);
  for (const path of [
    "../index.md",
    ".git/config.md",
    "secret.md",
    "index.html",
  ])
    await put({ ...first, files: { [path]: "bad" } }, 400);
  const saved = await put(first);
  expect(saved).toEqual({
    version: saved.draft,
    draft: await git("rev-parse", "HEAD"),
    files: first.files,
  });
  await restart();
  expect(await put(first)).toEqual(saved);
  expect(await put({ ...first, agent: "other" })).toEqual(saved);
  const other = join(repo, "notes.md");
  await writeFile(other, "first draft");
  await git("add", "notes.md");
  const later = await agent("First\n\nAgent\n");
  await writeFile(other, "unfinished");
  const merged = await put(request(saved.draft, "Second\n\nClosing\n"));
  expect(await git("show", "-s", "--format=%P", merged.version!)).toBe(
    `${later} ${merged.draft}`,
  );
  expect(merged.files).toEqual({ "index.md": "Second\n\nAgent\n" });
  expect(await readFile(other, "utf8")).toBe("unfinished");
  const overlap = request(merged.draft, "Second\n\nBrowser\n");
  const conflict = await put(overlap, 409);
  expect(conflict).toEqual({
    conflict: true,
    draft: await git("rev-parse", `refs/recurse/drafts/${overlap.key}`),
    head: merged.version,
    files: {
      "index.md": {
        base: "Second\n\nClosing\n",
        ours: "Second\n\nBrowser\n",
        theirs: "Second\n\nAgent\n",
      },
    },
  });
  await writeFile(page, "in progress");
  const pending = request(merged.version!, "Third\n\nAgent\n");
  const blocked = await put(pending, 409);
  expect(blocked).toEqual({
    blocked: true,
    draft: await git("rev-parse", `refs/recurse/drafts/${pending.key}`),
  });
  expect(await readFile(page, "utf8")).toBe("in progress");
  const agentVersion = await agent("Second\n\nFinished\n");
  const lock = join(repo, ".git/refs/recurse/published.lock");
  await writeFile(lock, "");
  await put(pending, 409);
  const interrupted = await git("rev-parse", "HEAD");
  expect(await git("show", "-s", "--format=%P", interrupted)).toBe(
    `${agentVersion} ${blocked.draft}`,
  );
  expect(await git("rev-parse", "refs/recurse/published")).toBe(agentVersion);
  await unlink(lock);
  await restart();
  const recovered = await put(pending);
  expect(recovered).toEqual({
    version: interrupted,
    draft: blocked.draft,
    files: { "index.md": "Third\n\nFinished\n" },
  });
  expect(await git("rev-parse", "refs/recurse/published")).toBe(interrupted);
  expect(
    await git("for-each-ref", "--format=%(refname)", "refs/recurse/drafts"),
  ).toBe(`refs/recurse/drafts/${overlap.key}`);
  expect(await put(overlap, 409)).toEqual(conflict);
  expect(await put(first)).toEqual(saved);
  expect(await git("rev-parse", "HEAD")).toBe(recovered.version!);
  const missed = request(recovered.draft, "Fourth\n\nAgent\n");
  await writeFile(lock, "");
  await put(missed, 409);
  const advanced = await git("rev-parse", "HEAD");
  expect(await git("for-each-ref", `refs/recurse/versions/${advanced}`)).toBe(
    "",
  );
  await unlink(lock);
  const newest = await agent("Fourth\n\nLater\n");
  await restart();
  expect((await put(missed)).version).toBe(advanced);
  expect(await git("rev-parse", "refs/recurse/published")).toBe(newest);
  expect(await git("rev-parse", `refs/recurse/versions/${advanced}`)).toBe(
    advanced,
  );
  await writeFile(other, "agent update");
  await git("commit", "-qam", "Edit notes");
  const id = await fixture.upload("owner", png);
  const image = {
    ...request(newest, `Fifth\n\nLater\n\n![Map](image-${id})\n`),
    images: [id],
  };
  let published = "";
  const outcome = await pause("ls-tree", hook, async () => {
    published = (await put(image)).version!;
  });
  expect(await readFile(join(repo, `image-${id}`))).toEqual(png);
  expect(await readFile(page, "utf8")).toBe(image.files["index.md"]);
  expect((await put(image)).version).toBe(published);
  await put({ ...image, images: [] }, 409);
  expect(outcome).toBeInstanceOf(artifacts.ArtifactConflict);
  expect(await git("rev-parse", "refs/recurse/published")).toBe(published);
  const restore = (expected: string) =>
    artifacts.restore(fixture.ctx, "owner", doc.id, newest, expected);
  await expect(restore(newest)).rejects.toBeInstanceOf(
    artifacts.ArtifactConflict,
  );
  const restored = await restore(published);
  expect(restored.version).not.toBe(newest);
  expect(await git("rev-parse", "HEAD")).toBe(restored.version!);
  expect(await git("rev-parse", "HEAD^1")).toBe(published);
  expect(await git("rev-parse", "HEAD^{tree}")).toBe(
    await git("rev-parse", newest + "^{tree}"),
  );
  expect((await restore(restored.version!)).version).toBe(restored.version);
  expect(await readFile(page, "utf8")).toBe("Fourth\n\nLater\n");
  const versions = (await artifacts.versions(fixture.ctx, "owner", doc.id))
    .versions;
  expect(versions.slice(0, 2).map((item) => item.version)).toEqual([
    restored.version!,
    published,
  ]);
  expect(versions.some((item) => item.version === newest)).toBe(true);
  expect(
    (await artifacts.restore(fixture.ctx, "owner", doc.id, restored.version!))
      .version,
  ).toBe(restored.version);
  await unlink(other);
  await expect(restore(restored.version!)).rejects.toBeInstanceOf(
    artifacts.ArtifactConflict,
  );
  const deletion = {
    ...request(await git("rev-parse", "HEAD"), ""),
    files: { "notes.md": "Browser update" },
  };
  const retained = await put(deletion, 409);
  expect(retained).toEqual({
    blocked: true,
    draft: await git("rev-parse", `refs/recurse/drafts/${deletion.key}`),
  });
  expect(await Bun.file(other).exists()).toBe(false);
});

// Regression: #4144 Saving from an unapplied draft silently dropped the user’s text.
test("a conflicted draft is not a merge base until its edits reach HEAD", async () => {
  const { doc, page, git, request, put } = await openDoc();
  const ours = "User\n\nClosing\n",
    theirs = "Agent\n\nClosing\n";
  await writeFile(page, theirs);
  await git("commit", "-qam", "Unpublished change");
  const head = await git("rev-parse", "HEAD");
  const first = await put(request(doc.version!, ours), 409);
  expect(first.conflict).toBe(true);
  for (let i = 1; i < 16; i++) await put(request(doc.version!, ours), 409);
  const followUp = request(first.draft, ours);
  const again = await put(followUp, 409);
  expect(again).toEqual({
    conflict: true,
    head,
    draft: again.draft,
    files: { "index.md": { base: ours, ours, theirs } },
  });
  expect(await git("rev-parse", "HEAD")).toBe(head);
  expect(await git("show", `${again.draft}:index.md`)).toBe(ours.trim());
  expect(await put(followUp, 409)).toEqual(again);
  const resolved = await put(request(head, ours));
  expect(resolved.files).toEqual({ "index.md": ours });
  expect(await readFile(page, "utf8")).toBe(ours);
});

// Regression: #4144 A retry published a substituted draft with a matching message.
test("a retry rebuilds a substituted draft with the same message", async () => {
  const { doc, page, git, repo, request, put } = await openDoc();
  const body = request(doc.version!, "browser\n");
  await writeFile(page, "agent\n");
  const blocked = await put(body, 409);
  const message = await git("show", "-s", "--format=%B", blocked.draft);
  const ref = `refs/recurse/drafts/${body.key}`;
  const forged = await git(
    "commit-tree",
    "HEAD^{tree}",
    "-p",
    doc.version!,
    "-m",
    message,
  );
  await git("update-ref", ref, forged);
  await unlink(join(repo, ".git/recurse-edits.json"));
  await git("restore", "index.md");
  const retry = await put(body);
  expect(await git("show", `${retry.version}:index.md`)).toBe("browser");
  expect(await git("rev-parse", "HEAD^")).toBe(doc.version!);
});

// Regression: #4144 A stale fast-forward could replace agent changes or recreate a deleted file.
test("a competing HEAD change retries and a late worktree deletion blocks checkout", async () => {
  const { doc, page, git, request, put, pause } = await openDoc();
  const body = request(doc.version!, "Browser\n\nClosing\n");
  const saved = await pause(
    "merge --ff-only",
    () => put(body),
    async () => {
      await writeFile(page, "Opening\n\nAgent\n");
      await git("commit", "-qam", "Agent change");
    },
  );
  expect(saved.files).toEqual({ "index.md": "Browser\n\nAgent\n" });
  const next = request(saved.version!, "Later\n");
  const blocked = await pause(
    `diff --quiet --no-ext-diff --no-textconv ${saved.version}`,
    () => put(next, 409),
    () => unlink(page),
  );
  expect(blocked.blocked).toBe(true);
  expect(await git("rev-parse", "HEAD")).toBe(saved.version!);
  expect(await Bun.file(page).exists()).toBe(false);
});

// Regression: #4144 A failed index update left a browser edit in the agent checkout.
test("an index lock leaves the checkout unchanged until the same save retries", async () => {
  const { doc, page, repo, request, put, git } = await openDoc();
  const lock = join(repo, ".git/index.lock");
  const edit = request(doc.version!, "Browser");
  await writeFile(lock, "held");
  expect((await put(edit, 409)).blocked).toBe(true);
  expect(await readFile(page, "utf8")).toBe("Opening\n\nClosing\n");
  expect(await git("rev-parse", "HEAD")).toBe(doc.version!);
  expect(await git("status", "--porcelain")).toBe("");
  await unlink(lock);
  const saved = await put(edit);
  expect(await git("rev-parse", "HEAD")).toBe(saved.version!);
  expect(await readFile(page, "utf8")).toBe("Browser");
});

// Regression: #4144 Blocked saves retained every draft indefinitely.
test("a seventeenth blocked draft retires only the oldest unsaved edit", async () => {
  const { doc, page, request, put, git } = await openDoc();
  await unlink(page);
  const refs = [];
  for (let i = 0; i < 17; i++) {
    const edit = request(doc.version!, String(i));
    refs.push(`refs/recurse/drafts/${edit.key}`);
    expect((await put(edit, 409)).blocked).toBe(true);
  }
  expect(
    (
      await git("for-each-ref", "--format=%(refname)", "refs/recurse/drafts")
    ).split("\n"),
  ).toEqual(refs.slice(1).sort());
});

// Regression: #4144 Evicting an unfinished receipt made a retry publish the wrong revision.
test("unfinished publication survives a full window of completed receipts", async () => {
  const { doc, repo, git, request, put, restart } = await openDoc();
  const lock = join(repo, ".git/refs/recurse/published.lock");
  await writeFile(lock, "");
  const pending = request(doc.version!, "Interrupted\n");
  await put(pending, 409);
  const interrupted = await git("rev-parse", "HEAD");
  await unlink(lock);
  const first = await put(request(doc.version!, "Opening\n\nClosing\n"));
  const ledger = join(repo, ".git/recurse-edits.json");
  const rows = await receipts(ledger);
  const saved = rows.find((row) => row.state === "saved")!;
  await writeFile(
    ledger,
    JSON.stringify([
      ...rows,
      ...Array.from({ length: 62 }, () => ({ ...saved, key: randomUUID() })),
    ]),
  );
  const base = (await put(request(first.version!, "Later\n"))).version!;
  expect(
    (await receipts(ledger)).filter((row) => row.state === "saved"),
  ).toHaveLength(64);
  await restart();
  expect((await put(pending)).version).toBe(interrupted);
  expect(await git("rev-parse", "refs/recurse/published")).toBe(base);
});

// Regression: #4144 Killing timed-out Git immediately stranded its branch locks.
test("a Git timeout releases the branch for the next commit", async () => {
  const { ctx, repo, page, git, doc } = await openDoc();
  const log = join(repo, ".git", "prepare.log");
  await expect(
    runGit(context({ ...ctx, gitTimeoutMs: 1000 }), repo, [
      "-c",
      `alias.hold=!{ printf 'start\\nupdate HEAD ${doc.version}\\nprepare\\n'; sleep 60; } | git update-ref --stdin > .git/prepare.log`,
      "hold",
    ]),
  ).rejects.toThrow("timed out");
  expect(await readFile(log, "utf8")).toContain("prepare: ok");
  await writeFile(page, "Agent update\n");
  await git("commit", "-qam", "Agent change");
  expect(await git("show", "HEAD:index.md")).toBe("Agent update");
});

// Regression: #4144 A failed checkout reversed an agent’s matching edit.
test("a blocked checkout never undoes a matching agent edit", async () => {
  const { doc, page, request, put, pause, git } = await openDoc();
  const edit = request(doc.version!, "Matching text\n");
  const result = await pause(
    `diff --quiet --no-ext-diff --no-textconv ${doc.version}`,
    () => put(edit, 409),
    () => writeFile(page, edit.files["index.md"]),
  );
  expect(result.blocked).toBe(true);
  expect(await readFile(page, "utf8")).toBe(edit.files["index.md"]);
  expect(await git("rev-parse", "HEAD")).toBe(doc.version!);
});

// Regression: #4144 Unrelated refs hid valid drafts from the retention limit.
test("unrelated draft refs cannot hide older blocked edits from cleanup", async () => {
  const { doc, page, request, put, git } = await openDoc();
  await unlink(page);
  for (let i = 0; i < 17; i++)
    await git("update-ref", `refs/recurse/drafts/!other-${i}`, doc.version!);
  const edits = [];
  for (let i = 0; i < 17; i++) {
    const edit = request(doc.version!, String(i));
    await put(edit, 409);
    edits.push(edit.key);
  }
  const keys = (
    await git(
      "for-each-ref",
      "--format=%(refname:strip=3)",
      "refs/recurse/drafts",
    )
  ).split("\n");
  expect(keys.filter((id) => !id.startsWith("!"))).toEqual(
    edits.slice(1).sort(),
  );
  expect(keys.filter((id) => id.startsWith("!"))).toHaveLength(17);
});
