import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import * as artifacts from "../../src/extensions/plugins/artifacts";
import type { ArtifactComment } from "recurse/artifacts";
import { retire } from "../../src/utils/trash";
import { buildRoutesApp, type RoutesApp } from "./http_routes_app";

let app: RoutesApp;
let base: string;
let dir: string;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "artifact-comments-"));
  app = await buildRoutesApp(dir, ["owner-a", "owner-b"]);
  base = `http://127.0.0.1:${app.running.port}`;
});
afterAll(async () => {
  await app.running.close();
  retire(dir, join(dirname(dir), ".trash"));
});

async function publishedDoc(owner: string) {
  const doc = await artifacts.create(app.artifacts, { owner, title: "Notes" });
  const id = String(doc.id);
  const repo = String(doc.repo_path);
  const publish = async (text: string) => {
    await writeFile(join(repo, "index.md"), text);
    return String((await artifacts.publish(app.artifacts, owner, id)).version);
  };
  const version = await publish("# Hello\n");
  const latest = await publish("# Hello again\n");
  const file = join(repo, ".git", "recurse-comments.json");
  const call = (
    method: string,
    tail = "",
    body?: unknown,
    headers: Record<string, string> = {},
    query = "",
  ) =>
    fetch(
      `${base}/api/artifacts/${id}/comments${tail}?agent=${owner}${query}`,
      {
        method,
        headers: {
          "content-type": "application/json",
          origin: base,
          ...headers,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      },
    );
  const listed = async (headers: Record<string, string> = {}) => {
    const body = (await (await call("GET", "", undefined, headers)).json()) as {
      comments: ArtifactComment[];
      drafts?: boolean;
    };
    expect(body.drafts).toBe(true);
    return body.comments;
  };
  const legacy = (id: string, status: string, text: string) => ({
    version,
    quote: "Hello",
    id,
    author: { id: "operator", kind: "operator", name: "Owner" },
    status,
    text,
    rev: 1,
    created: 1,
    updated: 1,
  });
  const store = (comments: object[]) =>
    writeFile(file, JSON.stringify({ comments }));
  return { id, version, latest, file, call, listed, legacy, store };
}

// Feature: #4302 Artifact comments are stored beside the Artifact on its owning server
test("Artifact comments stay beside the Artifact, publish no version and go with it", async () => {
  const { id, version, latest, file, call, listed, legacy, store } =
    await publishedDoc("owner-a");
  const authorization = `Bearer ${(await app.backendKeys.mint("comments-test")).key}`;
  const remoteAgent = { "x-recurse-agent-caller": "owner-a", authorization };
  const read = async (path: string) =>
    (await fetch(`${base}/api/artifacts/${path}agent=owner-a`)).json();
  const versions = async () =>
    ((await read(`${id}/versions?`)) as { versions: unknown[] }).versions
      .length;
  const revision = async () =>
    ((await read("revision?")) as { revision: string }).revision;
  const before = { versions: await versions(), revision: await revision() };

  const created = await call("POST", "", {
    version,
    page: "index.md",
    quote: "Hello",
    text_range: { start: 2, end: 7 },
    text: "Clarify",
  });
  expect(created.status).toBe(200);
  const opened = (await created.json()) as ArtifactComment;
  expect(opened).toMatchObject({
    version,
    page: "index.md",
    quote: "Hello",
    text_range: { start: 2, end: 7 },
    text: "Clarify",
    status: "sent",
    mine: true,
    rev: 1,
    author: { kind: "operator" },
  });
  expect(await revision()).not.toBe(before.revision);
  expect(await versions()).toBe(before.versions);
  for (const body of [
    { version: "0".repeat(40), quote: "", text: "x" },
    { version, quote: "", text: "" },
  ])
    expect((await call("POST", "", body)).status).toBe(400);
  expect(
    (await call("POST", "", { version, quote: "", text: "x" }, remoteAgent))
      .status,
  ).toBe(403);
  expect(await listed(remoteAgent)).toEqual([{ ...opened, mine: false }]);
  expect(await listed({ authorization })).toEqual([opened]);
  const chosen = {
    version,
    quote: "Hi",
    text: "Once",
    id: "0123456789abcdef",
  };
  const first = (await (
    await call("POST", "", chosen)
  ).json()) as ArtifactComment;
  expect(first).toMatchObject({ id: chosen.id, text: "Once", rev: 1 });
  expect(
    await (await call("POST", "", { ...chosen, text: "Twice" })).json(),
  ).toEqual(first);
  expect((await call("POST", "", { ...chosen, id: "Z" })).status).toBe(400);
  expect(
    (await call("DELETE", `/${chosen.id}`, undefined, {}, "&rev=1")).status,
  ).toBe(204);

  const resolves = await Promise.all(
    [0, 1].map(() =>
      call("PUT", `/${opened.id}`, { rev: 1, status: "resolved" }),
    ),
  );
  expect(resolves.map((response) => response.status).sort()).toEqual([
    200, 409,
  ]);
  expect(
    (await call("PUT", `/${opened.id}`, { rev: 2, text: "Later" })).status,
  ).toBe(403);
  expect(
    (
      await call(
        "PUT",
        `/${opened.id}`,
        { rev: 2, status: "sent" },
        remoteAgent,
      )
    ).status,
  ).toBe(403);
  const reopened = (await (
    await call("PUT", `/${opened.id}`, { rev: 2, status: "sent" })
  ).json()) as ArtifactComment;
  expect(reopened).toMatchObject({ status: "sent", rev: 3 });
  expect(await listed(remoteAgent)).toEqual([{ ...reopened, mine: false }]);
  for (const agent of ["owner-b", "missing-owner"])
    for (const [headers, status] of [
      [{}, 200],
      [remoteAgent, 404],
    ] as [Record<string, string>, number][])
      expect(
        (
          await fetch(`${base}/api/artifacts/${id}/comments?agent=${agent}`, {
            headers,
          })
        ).status,
      ).toBe(status);
  expect(
    (await call("DELETE", `/${opened.id}`, undefined, {}, "&rev=2")).status,
  ).toBe(409);
  expect(
    (await call("DELETE", `/${opened.id}`, undefined, {}, "&rev=3")).status,
  ).toBe(204);
  expect(await listed()).toEqual([]);

  await store([
    legacy("1111111111111111", "draft", "Never sent"),
    legacy("2222222222222222", "sent", "Sent before"),
    legacy("3333333333333333", "resolved", "Resolved before"),
  ]);
  expect(
    (await listed()).map(({ status, text, mine }) => [status, text, mine]),
  ).toEqual([
    ["draft", "Never sent", true],
    ["sent", "Sent before", true],
    ["resolved", "Resolved before", true],
  ]);
  expect((await listed(remoteAgent)).map(({ text }) => text)).toEqual([
    "Sent before",
    "Resolved before",
  ]);
  expect(
    (
      await call("PUT", "/1111111111111111", {
        rev: 1,
        status: "resolved",
      })
    ).status,
  ).toBe(403);
  expect(
    (await call("DELETE", "/1111111111111111", undefined, {}, "&rev=1")).status,
  ).toBe(204);
  expect((await listed()).map(({ text }) => text)).toEqual([
    "Sent before",
    "Resolved before",
  ]);

  await store([
    legacy("1010101010101010", "draft", "Submitted"),
    legacy("2222222222222222", "sent", "Sent before"),
  ]);
  const send = (rev: number, batch = "aaaaaaaaaaaaaaaa") =>
    call("POST", "/send", {
      batch,
      comments: [{ id: "1010101010101010", rev }],
    });
  const sent = await send(1);
  expect(
    ((await sent.json()) as { comments: ArtifactComment[] }).comments.map(
      ({ status, rev }) => [status, rev],
    ),
  ).toEqual([["sent", 2]]);
  expect((await send(1)).status).toBe(200);
  expect((await send(1, "bbbbbbbbbbbbbbbb")).status).toBe(409);
  expect((await listed(remoteAgent)).map(({ text }) => text)).toEqual([
    "Submitted",
    "Sent before",
  ]);

  const nearlyFull = async (extra: object[]) => {
    const kept = [
      legacy("4444444444444444", "resolved", "Resolved with a draft reply"),
      {
        ...legacy("5555555555555555", "draft", "Unsent reply"),
        reply_to: "4444444444444444",
      },
      legacy("6666666666666666", "draft", "Submitting"),
      ...extra,
    ];
    const fillers = Array.from({ length: 113 }, (_, index) =>
      legacy(index.toString(16).padStart(16, "f"), "sent", "x".repeat(9_000)),
    );
    const size = () =>
      Buffer.byteLength(JSON.stringify({ comments: [...kept, ...fillers] }));
    for (const filler of fillers)
      filler.text += "x".repeat(Math.min(1_000, 1024 * 1024 - 20 - size()));
    expect(size()).toBe(1024 * 1024 - 20);
    await store([...kept, ...fillers]);
  };
  const submitting = (rev = 1) =>
    call("POST", "/send", {
      batch: "cccccccccccccccc",
      comments: [{ id: "6666666666666666", rev }],
    });
  const drafts = async () =>
    (
      JSON.parse(await readFile(file, "utf8")) as {
        comments: { id: string; status: string; rev: number }[];
      }
    ).comments
      .filter(({ id }) => /^[4-8]{16}$/.test(id))
      .map(({ id, status, rev }) => [id[0], status, rev]);
  await nearlyFull([
    {
      ...legacy("8888888888888888", "draft", "A guest's unsent comment"),
      author: { id: "guest-a", kind: "guest", name: "Guest" },
    },
    legacy("7777777777777777", "resolved", "Old resolved thread"),
  ]);
  expect((await submitting(2)).status).toBe(409);
  expect(await drafts()).toEqual([
    ["4", "resolved", 1],
    ["5", "draft", 1],
    ["6", "draft", 1],
    ["8", "draft", 1],
    ["7", "resolved", 1],
  ]);
  expect((await submitting()).status).toBe(200);
  expect(await drafts()).toEqual([
    ["4", "resolved", 1],
    ["5", "draft", 1],
    ["6", "sent", 2],
    ["8", "draft", 1],
  ]);
  await nearlyFull([]);
  expect((await submitting()).status).toBe(413);
  expect(await drafts()).toEqual([
    ["4", "resolved", 1],
    ["5", "draft", 1],
    ["6", "draft", 1],
  ]);
  expect(await Bun.file(file).exists()).toBe(true);
  expect(
    (
      await fetch(`${base}/api/artifacts/${id}`, {
        method: "DELETE",
        headers: { "content-type": "application/json", origin: base },
        body: JSON.stringify({ agent: "owner-a", expected_version: latest }),
      })
    ).status,
  ).toBe(200);
  expect(await Bun.file(file).exists()).toBe(false);
  expect((await call("GET")).status).toBe(404);
});
