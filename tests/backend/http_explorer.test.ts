import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  stat,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { BackendKeys } from "../../src/auth/backend_keys";
import { OwnerAuth } from "../../src/auth/session";
import { ServiceAuth } from "../../src/auth/service";
import { logger } from "../../src/observability/runtime_logging";
import { composeApp, startServer } from "../../src/http_server";
import { findFiles, registerExplorerRoutes } from "../../src/web/explorer";
import {
  EXPLORER_CHUNK_BYTES,
  EXPLORER_EDIT_BYTES,
  EXPLORER_PAGE_SIZE,
} from "../../src/web/explorer_io";
import type {
  ExplorerListing,
  ExplorerPreview,
} from "../../src/shared/explorer_types";
import { publishLoopbackToken, requestAuth } from "../../src/web/request_auth";
import { Router } from "../../src/web/router";
import { captureFixture } from "./fixture_subprocess";
import { fauxHost, idle, until } from "./fixtures/durable_host/host";
import { exchange, normalise, requestBytes } from "./http_corpus";

// Feature: #3168 Explorer pages working folders with bounded reads and no path escape.
test("operator Explorer reads only the current folder with bounded pages and previews", async () => {
  const dir = await mkdtemp(join(tmpdir(), "http-explorer-"));
  const state = join(dir, "state");
  const workspace = join(state, "workspace");
  await mkdir(state);
  const { host, faux, work, records } = fauxHost(join(dir, "host"));
  records.repo = { id: "repo", backend: "durable", workdir: process.cwd() };
  const roots = new Map([
    ["state", workspace],
    ["other", work],
  ]);
  const keys = new BackendKeys(state);
  const remote = await keys.mint("remote");
  const token = await publishLoopbackToken(state, 0);
  const serviceToken = "explorer-service-fixture";
  const serviceTokenFile = join(state, "service-token");
  await writeFile(serviceTokenFile, serviceToken);
  await writeFile(
    join(state, "principals.json"),
    JSON.stringify({
      test: { token_file: serviceTokenFile, scopes: ["conversation.read"] },
    }),
  );
  const router = new Router();
  const nativeResults = new Map<string, string[]>();
  const io = registerExplorerRoutes(router, {
    cwd: async (cid) =>
      records[cid]
        ? (await host.effectiveCwd(cid)) || String(records[cid]!.workdir)
        : (roots.get(cid) ?? null),
    search: async (cid, cwd, query, signal) => {
      await host.agentPlugins();
      const found = await findFiles(cid, cwd, query, signal);
      nativeResults.set(query, found);
      return found;
    },
  });
  const sink = { write() {} };
  const running = startServer({
    port: 0,
    handler: composeApp({
      router,
      logger: logger("http", sink),
      summaryInterval: 0,
      compression: { enabled: true },
      auth: requestAuth({
        owner: new OwnerAuth({
          authFile: join(state, "auth.json"),
          env: {},
          displayName: "Recurse",
        }),
        backendKeys: keys,
        service: new ServiceAuth({
          principalsFile: join(state, "principals.json"),
          tokenFile: null,
        }),
        loopbackToken: token,
        serviceOwns: async () => false,
        logger: logger("web", sink),
      }),
    }),
    logger: logger("web", sink),
  });
  const base = `http://127.0.0.1:${running.port}/api/conversations`;
  const get = (
    suffix: string,
    cid = "c1",
    headers: Record<string, string> = {},
  ) => fetch(`${base}/${cid}/tree${suffix}`, { headers });
  const put = (
    query: string,
    body: string | Uint8Array,
    headers: Record<string, string> = {},
  ) => {
    const params = new URLSearchParams(query);
    if (!params.has("canonicalPath"))
      params.set("canonicalPath", resolve(work, params.get("path") ?? ""));
    return fetch(`${base}/c1/tree/file?${params}`, {
      method: "PUT",
      body,
      headers,
    });
  };
  const json = async <T>(suffix: string, cid = "c1"): Promise<T> => {
    const response = await get(suffix, cid);
    expect(response.status).toBe(200);
    return (await response.json()) as T;
  };
  const measure = async (label: string, path: string) => {
    const response = await exchange(
      running.port,
      requestBytes({
        method: "GET",
        path,
        headers: [["Accept-Encoding", "gzip"]],
      }),
    );
    const normalized = normalise(response, "GET");
    expect(normalized.status).toBe(200);
    const encoding = normalized.headers["content-encoding"] || "identity";
    expect(["gzip", "identity"]).toContain(encoding);
    console.log(
      `explorer-wire ${label}: ${response.byteLength} response bytes (${encoding}, headers/framing included)`,
    );
    return {
      bytes: response.byteLength,
      data: (normalized.body as { json: Record<string, unknown> }).json,
    };
  };
  try {
    expect(
      (await captureFixture(["git", "init", "-q"], { cwd: work })).exitCode,
    ).toBe(0);
    await writeFile(join(work, ".gitignore"), "*.log\nnode_modules/\n");
    await writeFile(join(work, "ignored.log"), "ignored\n");
    await writeFile(join(work, "notes.md"), "# Notes\n\nhello\n");
    await writeFile(
      join(work, "unicode.txt"),
      "é".repeat(EXPLORER_CHUNK_BYTES),
    );
    await mkdir(join(work, "src"));
    await writeFile(
      join(work, "src", "application.ts"),
      "export const application = true;\n",
    );
    await mkdir(join(work, "node_modules"));
    await writeFile(
      join(work, "node_modules", "application-secret.txt"),
      "ignored dependency\n",
    );
    const big = randomBytes(5 * 1024 * 1024)
      .toString("base64")
      .slice(0, 5 * 1024 * 1024);
    await writeFile(join(work, "big.txt"), big);
    await writeFile(join(work, "blob.bin"), new Uint8Array([1, 0, 2]));
    await mkdir(join(work, "many"));
    for (let start = 0; start < 10_050; start += 100)
      await Promise.all(
        Array.from({ length: Math.min(100, 10_050 - start) }, (_, index) =>
          writeFile(join(work, "many", `file-${start + index}.txt`), ""),
        ),
      );
    await writeFile(join(dir, "outside.txt"), "outside\n");
    await symlink(join(dir, "outside.txt"), join(work, "linked-file"));
    await symlink(dir, join(work, "linked-parent"));
    await symlink(work, join(work, "loop"));
    await symlink("self", join(work, "self"));
    expect(
      (await captureFixture(["mkfifo", join(work, "pipe")], { cwd: work }))
        .exitCode,
    ).toBe(0);
    await writeFile(join(work, ".env"), "fixture only\n");
    await mkdir(workspace);
    await writeFile(join(workspace, ".env"), "data folder fixture\n");
    await writeFile(join(workspace, "notes.txt"), "data folder notes\n");
    await symlink(workspace, join(dir, "state-alias"));
    roots.set("alias", join(dir, "state-alias"));
    const root = await json<ExplorerListing>("");
    expect(
      root.entries.find((entry) => entry.name === "ignored.log")?.ignored,
    ).toBe(true);
    expect(root.entries.find((entry) => entry.name === ".env")?.type).toBe(
      "file",
    );
    expect(
      Object.fromEntries(
        root.entries
          .filter((entry) =>
            ["linked-file", "linked-parent", "loop", "self"].includes(
              entry.name,
            ),
          )
          .map((entry) => [entry.name, entry.type]),
      ),
    ).toEqual({
      "linked-file": "file",
      "linked-parent": "directory",
      loop: "directory",
      self: "symlink",
    });
    const page = await json<ExplorerListing>("?path=many");
    expect(page.entries).toHaveLength(EXPLORER_PAGE_SIZE);
    expect(page.cursor).toBeString();
    expect(
      (await get(`?path=many&cursor=${page.cursor}`, "other")).status,
    ).toBe(409);
    expect((await get(`?path=src&cursor=${page.cursor}`)).status).toBe(409);
    const next = await json<ExplorerListing>(
      `?path=many&cursor=${page.cursor}`,
    );
    expect(next.entries).toHaveLength(EXPLORER_PAGE_SIZE);
    expect(
      next.entries.some((entry) =>
        page.entries.some((first) => first.name === entry.name),
      ),
    ).toBe(false);
    expect((await get(`?path=many&cursor=${page.cursor}`)).status).toBe(409);
    for (const path of [
      "..",
      "../outside.txt",
      "/etc/passwd",
      "src//application.ts",
      "./notes.md",
      "src/\0",
    ])
      expect((await get(`?path=${encodeURIComponent(path)}`)).status).toBe(422);
    for (const [path, root, text] of [
      [relative(work, join(dir, "outside.txt")), dir, "outside\n"],
      [join(dir, "outside.txt"), dir, "outside\n"],
      ["src//application.ts", work, "export const application = true;\n"],
      ["./notes.md", work, "# Notes\n\nhello\n"],
    ]) {
      const opened = await json<ExplorerPreview>(
        `/file?path=${encodeURIComponent(path!)}`,
      );
      expect([opened.root, opened.text]).toEqual([root, text]);
    }
    expect((await get(`/file?path=..`)).status).toBe(422);
    expect(
      (await get(`/file?path=${encodeURIComponent("src/\0")}`)).status,
    ).toBe(422);
    expect(await json<ExplorerPreview>("/file?path=saved.env")).toMatchObject({
      root: work,
      path: "saved.env",
      kind: "missing",
    });
    expect(
      await json<ExplorerPreview>("/file?path=absent/new.env"),
    ).toMatchObject({
      root: work,
      path: "absent/new.env",
      canonicalPath: "",
      kind: "missing",
      folderMissing: true,
    });
    expect(
      await json<ExplorerPreview>(
        `/file?path=${encodeURIComponent(join(work, "gone", "out.png"))}`,
      ),
    ).toMatchObject({
      root: work,
      path: "gone/out.png",
      kind: "missing",
      folderMissing: true,
    });
    const created = await put("path=saved.env", "API_KEY=one\n");
    expect(created.status).toBe(200);
    expect(await readFile(join(work, "saved.env"), "utf8")).toBe(
      "API_KEY=one\n",
    );
    expect((await stat(join(work, "saved.env"))).mode & 0o777).toBe(0o600);
    const first = (await created.json()) as ExplorerPreview;
    expect((await put("path=saved.env", "again")).status).toBe(409);
    expect((await put("path=saved.env", "API_KEY=one\n")).status).toBe(200);
    const racedCreates = await Promise.all(
      ["one", "two"].map((text) => put("path=raced.env", text)),
    );
    expect(racedCreates.map((response) => response.status).sort()).toEqual([
      200, 409,
    ]);
    const racedVersion = encodeURIComponent(
      (await json<ExplorerPreview>("/file?path=raced.env")).version,
    );
    const racedEdits = await Promise.all(
      ["three", "four"].map((text) =>
        put(`path=raced.env&version=${racedVersion}`, text),
      ),
    );
    expect(racedEdits.map((response) => response.status).sort()).toEqual([
      200, 409,
    ]);
    await chmod(join(work, "saved.env"), 0o640);
    const stale = `path=saved.env&version=${encodeURIComponent(first.version)}`;
    expect((await put(stale, "stale")).status).toBe(409);
    const changed = await json<ExplorerPreview>("/file?path=saved.env");
    const edited = await put(
      `path=${encodeURIComponent(join(work, "saved.env"))}&version=${encodeURIComponent(changed.version)}`,
      "API_KEY=two\n",
    );
    expect(edited.status).toBe(200);
    expect(((await edited.json()) as ExplorerPreview).text).toBe(
      "API_KEY=two\n",
    );
    expect((await put(stale, "API_KEY=two\n")).status).toBe(200);
    expect((await put(stale, "API_KEY=six\n")).status).toBe(409);
    expect((await stat(join(work, "saved.env"))).mode & 0o777).toBe(0o640);
    expect((await put(stale + "&overwrite=true", "forced\n")).status).toBe(200);
    expect(await readFile(join(work, "saved.env"), "utf8")).toBe("forced\n");
    expect(
      (
        await put(
          "path=saved.env&overwrite=true",
          "x".repeat(EXPLORER_EDIT_BYTES + 1),
        )
      ).status,
    ).toBe(413);
    expect(
      (await put("path=saved.env&overwrite=true", new Uint8Array([0xff, 0xfe])))
        .status,
    ).toBe(422);
    expect(await readFile(join(work, "saved.env"), "utf8")).toBe("forced\n");
    expect((await put("path=absent/new.env", "x")).status).toBe(409);
    expect((await put("path=src", "x")).status).toBe(422);
    expect(
      (
        await put(
          `path=linked-file&canonicalPath=${encodeURIComponent(join(dir, "outside.txt"))}&overwrite=true`,
          "linked edit\n",
        )
      ).status,
    ).toBe(200);
    expect((await lstat(join(work, "linked-file"))).isSymbolicLink()).toBe(
      true,
    );
    expect(await readFile(join(dir, "outside.txt"), "utf8")).toBe(
      "linked edit\n",
    );
    await writeFile(join(dir, "outside.txt"), "outside\n");
    expect(
      (
        await put("path=saved.env&overwrite=true", "x", {
          origin: "https://attacker.invalid",
          "sec-fetch-site": "cross-site",
        })
      ).status,
    ).toBe(403);
    expect(
      (await readdir(join(work, "src"))).filter((name) =>
        name.endsWith(".tmp"),
      ),
    ).toEqual([]);
    for (const path of ["self", "pipe", "loop"])
      for (const suffix of ["file", "raw"])
        expect(
          (await get(`/${suffix}?path=${path}`)).status,
          `${suffix}: ${path}`,
        ).toBe(422);
    for (const path of ["linked-file", "linked-parent/outside.txt"]) {
      expect((await json<ExplorerPreview>(`/file?path=${path}`)).text).toBe(
        "outside\n",
      );
      expect(await (await get(`/raw?path=${path}`)).text()).toBe("outside\n");
    }
    expect(
      (await json<ExplorerListing>("?path=linked-parent")).entries.map(
        (entry) => entry.name,
      ),
    ).toContain("outside.txt");
    expect(
      (await json<ExplorerListing>("?path=loop/loop/loop")).entries.map(
        (entry) => entry.name,
      ),
    ).toContain("loop");
    expect((await json<ExplorerPreview>("/file?path=.env")).text).toBe(
      "fixture only\n",
    );
    for (const cid of ["state", "alias"]) {
      const listing = await json<ExplorerListing>("", cid);
      expect(listing.entries.map((entry) => entry.name).sort()).toEqual([
        ".env",
        "notes.txt",
      ]);
      expect((await json<ExplorerPreview>("/file?path=.env", cid)).text).toBe(
        "data folder fixture\n",
      );
      const raw = await get("/raw?path=.env", cid);
      expect(raw.status).toBe(200);
      expect(await raw.text()).toBe("data folder fixture\n");
      expect(
        (await json<{ results: string[] }>("/search?q=notes", cid)).results,
      ).toContain("notes.txt");
    }
    for (const suffix of [
      "",
      "/file?path=notes.md",
      "/raw?path=notes.md",
      "/raw?path=clip.mp4&media=1",
      "/search?q=notes",
    ]) {
      for (const headers of [
        { "x-recurse-agent": "c1" },
        { "x-loopback-token": token },
        {
          "x-loopback-token": token,
          "x-recurse-bundled-tool": "subagent",
          "x-recurse-agent": "c1",
        },
        {
          authorization: `Bearer ${remote.key}`,
          "x-recurse-agent-caller": "c1",
        },
        { authorization: `Bearer recurse_test_${serviceToken}` },
      ] as Record<string, string>[]) {
        expect(
          (await get(suffix, "c1", headers)).status,
          `${suffix}: ${Object.keys(headers).join(",")}`,
        ).toBe(403);
        if (suffix.startsWith("/file"))
          expect(
            (await put("path=saved.env&overwrite=true", "agent", headers))
              .status,
          ).toBe(403);
      }
    }
    expect(await readFile(join(work, "saved.env"), "utf8")).toBe("forced\n");
    for (const suffix of [
      "",
      "/file?path=notes.md",
      "/raw?path=notes.md",
      "/search?q=notes",
    ]) {
      const response = await get(suffix, "c1", {
        authorization: `Bearer ${remote.key}`,
      });
      expect(response.status).toBe(200);
      await response.body?.cancel();
    }
    expect(
      (
        await put("path=saved.env&overwrite=true", "from home\n", {
          authorization: `Bearer ${remote.key}`,
        })
      ).status,
    ).toBe(200);
    expect((await get("", "missing")).status).toBe(404);
    const preview = await json<ExplorerPreview>("/file?path=big.txt");
    expect(preview.text).toBe(big.slice(0, EXPLORER_CHUNK_BYTES));
    expect(preview.next).toBe(EXPLORER_CHUNK_BYTES);
    expect(preview.size).toBe(5 * 1024 * 1024);
    expect(preview.root).toBe(work);
    const rest = await json<ExplorerPreview>(
      `/file?path=big.txt&offset=${preview.next}&version=${encodeURIComponent(preview.version)}`,
    );
    expect(rest.text).toBe(
      big.slice(EXPLORER_CHUNK_BYTES, 2 * EXPLORER_CHUNK_BYTES),
    );
    await writeFile(join(work, "big.txt"), big + "changed");
    expect(
      (
        await get(
          `/file?path=big.txt&offset=${preview.next}&version=${encodeURIComponent(preview.version)}`,
        )
      ).status,
    ).toBe(409);
    await writeFile(join(work, "big.txt"), big);
    const unicode = await json<ExplorerPreview>("/file?path=unicode.txt");
    expect(unicode.text).toBe("é".repeat(EXPLORER_CHUNK_BYTES / 2));
    expect((await json<ExplorerPreview>("/file?path=blob.bin")).kind).toBe(
      "binary",
    );
    const download = await get("/raw?path=notes.md", "c1", {
      range: "bytes=2-6",
    });
    expect(download.status).toBe(206);
    expect(await download.text()).toBe("Notes");
    expect(download.headers.get("content-disposition")).toStartWith(
      "attachment",
    );
    expect(download.headers.get("content-security-policy")).toContain(
      "sandbox",
    );
    await writeFile(join(work, "clip.mp4"), "0123456789");
    const clip = await get("/raw?path=clip.mp4&media=1", "c1", {
      range: "bytes=2-5",
    });
    expect(clip.status).toBe(206);
    expect(await clip.text()).toBe("2345");
    expect(clip.headers.get("content-type")).toBe("video/mp4");
    expect(clip.headers.get("x-content-type-options")).toBe("nosniff");
    expect(clip.headers.get("content-security-policy")).toBe(
      "default-src 'none'; sandbox",
    );
    for (const name of ["notes.md", "page.svg", "page.html", "blob.bin"])
      expect((await get(`/raw?path=${name}&media=1`)).status, name).toBe(415);
    expect((await get("/raw?path=clip.mp4&media=yes")).status).toBe(415);
    const found = await json<{ results: string[] }>("/search?q=appts");
    expect(found.results).toEqual(nativeResults.get("appts")!);
    expect(found.results).toContain("src/application.ts");
    expect(
      found.results.some(
        (path) => path.startsWith("node_modules/") || path.startsWith("../"),
      ),
    ).toBe(false);
    const bounded = await json<{ results: string[] }>("/search?q=file");
    expect(bounded.results.length).toBeLessThanOrEqual(50);
    expect(bounded.results.some((path) => path.startsWith("many/"))).toBe(true);
    expect(bounded.results).toEqual(nativeResults.get("file")!);
    const names = await json<{ results: string[] }>("/search?q=.env");
    expect(names.results).toEqual(nativeResults.get(".env")!);
    expect(
      (await stat(join(process.cwd(), "node_modules"))).isDirectory(),
    ).toBeTrue();
    const repoPage = await measure(
      "Recurse root",
      "/api/conversations/repo/tree",
    );
    expect(repoPage.bytes).toBeLessThan(12_000);
    expect(repoPage.data.root).toBe(process.cwd());
    expect(
      (
        await measure(
          "10050-entry folder",
          "/api/conversations/c1/tree?path=many",
        )
      ).bytes,
    ).toBeLessThan(12_000);
    expect(
      (
        await measure(
          "5 MB text preview",
          "/api/conversations/c1/tree/file?path=big.txt",
        )
      ).bytes,
    ).toBeLessThan(20_000);
    const repoSearch = await measure(
      "Recurse fuzzy with node_modules",
      "/api/conversations/repo/tree/search?q=explorer",
    );
    expect(repoSearch.bytes).toBeLessThan(20_000);
    expect(repoSearch.data.results).toContain(
      "src/extensions/plugins/files/web/explorer/viewer.ts",
    );
    faux.setResponses([
      fauxAssistantMessage(
        fauxToolCall("chdir", { directory: join(work, "src") }),
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("changed directory"),
    ]);
    await host.send("c1", "Change into src", "explorer-chdir");
    await until(idle(host));
    const moved = await json<ExplorerListing>("");
    expect(moved.root).toBe(join(work, "src"));
    expect(
      (await json<ExplorerPreview>("/file?path=application.ts")).root,
    ).toBe(join(work, "src"));
    expect(moved.entries.map((entry) => entry.name)).toEqual([
      "application.ts",
    ]);
    expect((await json<ExplorerPreview>("/file?path=../notes.md")).root).toBe(
      work,
    );
    expect((await get(`?path=many&cursor=${next.cursor}`)).status).toBe(409);
    expect(
      (await json<{ results: string[] }>("/search?q=application")).results,
    ).toEqual(["application.ts"]);
    expect(
      (await json<{ results: string[] }>("/search?q=notes")).results.every(
        (path) => path === "application.ts",
      ),
    ).toBe(true);
    if (process.platform === "linux") {
      const directoryHandles = async () =>
        Promise.all(
          (await readdir("/proc/self/fd")).map((fd) =>
            readlink(`/proc/self/fd/${fd}`).catch(() => ""),
          ),
        );
      expect(
        (await directoryHandles()).filter((path) => path === join(work, "many"))
          .length,
      ).toBeGreaterThan(0);
      await io.close();
      expect(
        (await directoryHandles()).filter(
          (path) => path === join(work, "many"),
        ),
      ).toEqual([]);
    }
  } finally {
    await running.close();
    await io.close();
    await host.close();
    await rm(dir, { recursive: true, force: true });
  }
});
