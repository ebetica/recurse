import { expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
} from "@earendil-works/pi-ai";
import { startEnvironment } from "../../src/environments/serve";
import { buildApp, WebLogSink } from "../../src/web/app";
import { until } from "./fixtures/durable_host/host";
import { seedPiModelList } from "./pi_model_list_fixture";
import { appWorld, PASSWORD } from "./web_app_support";

// Feature: #4066 a guest on a messaging link sends service input, uploads and edits only in its subtree.
test("a messaging link sends, uploads and edits as a guest only in its subtree", async () => {
  const { root, env } = appWorld({ password: true });
  seedPiModelList(join(root, "data", "config"));
  const app = await buildApp({ env, sink: new WebLogSink(() => {}) });
  const prompts: string[] = [];
  const faux = fauxProvider();
  faux.setResponses([
    async function respond(request) {
      faux.appendResponses([respond]);
      prompts.push(JSON.stringify(request.messages));
      return fauxAssistantMessage("guest reply");
    },
  ]);
  const models = createModels();
  models.setProvider(faux.provider);
  const deps = (
    app.instance.durable as unknown as {
      deps: { models: typeof models; settings: () => string[] };
    }
  ).deps;
  deps.models = models;
  deps.settings = () => ["faux/faux-1", "off"];
  const running = await app.serve({ port: 0 });
  const url = running.url;
  try {
    await until(() => app.instance.lifecycle.readinessSnapshot().ready);
    const login = await fetch(`${url}/login`, {
      method: "POST",
      redirect: "manual",
      body: new URLSearchParams({ password: PASSWORD }),
    });
    const operatorCookie = login.headers.get("set-cookie")!.split(";")[0]!;
    const send = (
      cookie: string,
      path: string,
      method = "POST",
      body: unknown = {},
      headers: Record<string, string> = {},
    ) =>
      fetch(`${url}${path}`, {
        method,
        headers: {
          cookie,
          origin: url,
          "content-type": "application/json",
          ...headers,
        },
        body: typeof body === "string" ? body : JSON.stringify(body),
      });
    const create = async (options: Record<string, unknown>) =>
      String((await app.instance.create.create(options)).id);
    const permissions = {
      name: "guest-safe",
      set: { tools: ["artifact"], messages: "tree", subagents: "none" },
    };
    const shared = await create({ title: "Shared", permissions });
    const child = await create({ title: "Child", parent: shared, permissions });
    const wide = await create({ title: "Wide", parent: shared });
    const other = await create({ title: "Other", permissions });
    const guestOf = async (canMessage: boolean) => {
      const minted = await send(
        operatorCookie,
        "/api/settings/share-links",
        "POST",
        {
          label: canMessage ? "talk" : "look",
          agent: shared,
          can_message: canMessage,
        },
      );
      const [path, secret] = (
        (await minted.json()) as { path: string }
      ).path.split("#");
      const swapped = await send("", `${path}/session`, "POST", { secret });
      return swapped.headers.get("set-cookie")!.split(";")[0]!;
    };
    const guest = await guestOf(true);
    const viewer = await guestOf(false);
    const deliver = (
      cookie: string,
      cid: string,
      body: unknown = { content: "hi" },
    ) => send(cookie, `/api/conversations/${cid}/deliver`, "POST", body);
    const notFound = { detail: "conversation not found" };

    expect(
      (
        await send(
          guest,
          `/api/conversations/${child}/deliver`,
          "POST",
          { content: "x" },
          { origin: "https://evil.example" },
        )
      ).status,
    ).toBe(403);
    const noOrigin = await fetch(`${url}/api/conversations/${child}/deliver`, {
      method: "POST",
      headers: { cookie: guest, "content-type": "application/json" },
      body: JSON.stringify({ content: "x" }),
    });
    expect(noOrigin.status).toBe(403);
    expect(
      (
        await send(
          guest,
          `/api/conversations/${child}/deliver`,
          "POST",
          JSON.stringify({ content: "x" }),
          { "content-type": "text/plain" },
        )
      ).status,
    ).toBe(415);
    const refused = await deliver(viewer, child);
    expect([
      refused.status,
      ((await refused.json()) as { code: string }).code,
    ]).toEqual([403, "guest_refused"]);
    const outside = await deliver(guest, other);
    expect([outside.status, await outside.json()]).toEqual([404, notFound]);
    const unsafe = await deliver(guest, wide);
    expect(unsafe.status).toBe(403);
    expect(((await unsafe.json()) as { detail: string }).detail).toContain(
      "a link that lets visitors message",
    );

    const upload = (cookie: string, query: string) =>
      fetch(`${url}/api/attachments?${query}&filename=note.txt`, {
        method: "POST",
        headers: { cookie, origin: url, "content-type": "text/plain" },
        body: "attached text",
      });
    expect((await upload(viewer, `owner=${child}`)).status).toBe(403);
    expect([
      (await upload(guest, `owner=${other}`)).status,
      (await upload(guest, "draft=abc")).status,
    ]).toEqual([404, 404]);
    const uploaded = await upload(guest, `owner=${child}`);
    expect(uploaded.status).toBe(200);
    const attachment = String(((await uploaded.json()) as { id: unknown }).id);

    const access = (await (
      await fetch(`${url}/api/access`, { headers: { cookie: guest } })
    ).json()) as { name: string };
    const sent = await deliver(guest, child, {
      content: "hello from a visitor",
      attachment_ids: [attachment],
    });
    expect(sent.status).toBe(200);
    await until(() => prompts.length > 0);
    expect(prompts[0]).toMatch(
      new RegExp(
        `\\[recurse-origin: service\\]\\\\n\\[recurse-from: guest\\.[a-f0-9]{16}\\]\\\\n\\[recurse-from-name: ${access.name} \\(shared link \\\\"talk\\\\"\\)\\]\\\\nhello from a visitor`,
      ),
    );
    expect(prompts[0]).toMatch(/uploads\/[a-f0-9]{32}\.txt/);
    await until(() => app.instance.durable.metadata(child).status === "idle");

    const folder = (
      (await (
        await fetch(`${url}/api/conversations/${child}/tree`, {
          headers: { cookie: guest },
        })
      ).json()) as { root: string }
    ).root;
    const png = Uint8Array.from(
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
        "base64",
      ),
    );
    const away = await mkdtemp(join(root, "away-"));
    await writeFile(join(folder, "in.png"), png);
    await writeFile(join(away, "x.png"), png);
    await symlink(away, join(folder, "outside"));
    const image = (path: string) =>
      fetch(
        `${url}/api/conversations/${child}/path-image?path=${encodeURIComponent(path)}`,
        { headers: { cookie: viewer } },
      ).then((response) => response.status);
    expect([
      await image("in.png"),
      await image(join(away, "x.png")),
      await image("outside/x.png"),
    ]).toEqual([200, 404, 404]);
    const save = (cookie: string, cid: string, path = "new.txt") =>
      fetch(
        `${url}/api/conversations/${cid}/tree/file?${new URLSearchParams({ path, canonicalPath: join(folder, path) })}`,
        {
          method: "PUT",
          headers: { cookie, origin: url, "content-type": "text/plain" },
          body: "edited",
        },
      );
    expect((await save(viewer, child)).status).toBe(403);
    expect((await save(guest, other)).status).toBe(404);
    expect((await save(guest, wide)).status).toBe(403);
    for (const path of ["~/x", "/tmp/x", "../x", ".git/config", "outside/x"])
      expect([path, (await save(guest, child, path)).status]).toEqual([
        path,
        404,
      ]);
    expect(
      (
        await fetch(
          `${url}/api/conversations/${child}/tree/file?path=${encodeURIComponent("~/.bashrc")}`,
          { headers: { cookie: viewer } },
        )
      ).status,
    ).toBe(404);
    expect((await save(guest, child)).status).toBe(200);
    expect(await readFile(join(folder, "new.txt"), "utf8")).toBe("edited");
    expect(
      (
        await send(viewer, `/api/conversations/${child}/diff/base`, "PATCH", {
          base: "main",
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await send(guest, `/api/conversations/${child}/diff/base`, "PATCH", {
          base: "main",
        })
      ).status,
    ).toBe(200);

    await send(operatorCookie, `/api/conversations/${child}/safety`, "POST", {
      off: true,
    });
    expect((await save(guest, child, "again.txt")).status).toBe(403);
    const content = "refused guest message while safety is off";
    const off = await deliver(guest, child, { content });
    expect([off.status, await off.json()]).toEqual([
      403,
      { detail: "safety review is off for this agent" },
    ]);
    await until(() => app.instance.durable.metadata(child).status === "idle");
    expect(
      JSON.stringify(await app.instance.durable.view(child)),
    ).not.toContain(content);
    expect(prompts.join("\n")).not.toContain(content);
  } finally {
    await running.close();
    await app.instance.shutdown();
    await rm(root, { recursive: true, force: true });
  }
});

// Regression: #4066 a guest's Explorer answered 404 for an agent on another environment.
test("a guest browses an agent on another environment only inside its folder", async () => {
  const { root, env } = appWorld({ password: true });
  seedPiModelList(join(root, "data", "config"));
  const token = "rmt_test-token-0123456789abcdef";
  const environment = await startEnvironment({
    dataDir: join(root, "environment"),
    port: 0,
    hostname: "127.0.0.1",
    token,
    release: "test",
    env: { ...process.env, RECURSE_ENVIRONMENT_TOKEN: token },
  });
  const app = await buildApp({ env, sink: new WebLogSink(() => {}) });
  const running = await app.serve({ port: 0 });
  const url = running.url;
  try {
    await until(() => app.instance.lifecycle.readinessSnapshot().ready);
    const login = await fetch(`${url}/login`, {
      method: "POST",
      redirect: "manual",
      body: new URLSearchParams({ password: PASSWORD }),
    });
    const operator = login.headers.get("set-cookie")!.split(";")[0]!;
    const send = (cookie: string, path: string, body: unknown) =>
      fetch(`${url}${path}`, {
        method: "POST",
        headers: { cookie, origin: url, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    expect(
      (
        await send(operator, "/api/v1/environments", {
          label: "m1",
          address: environment.address("127.0.0.1"),
          token,
        })
      ).status,
    ).toBe(200);
    const cid = String(
      (
        await app.instance.create.create({
          title: "Remote",
          environment: "m1",
          permissions: {
            name: "guest-safe",
            set: { tools: ["artifact"], messages: "tree", subagents: "none" },
          },
        })
      ).id,
    );
    const guestOf = async (canMessage: boolean) => {
      const minted = await send(operator, "/api/settings/share-links", {
        label: canMessage ? "talk" : "look",
        agent: cid,
        can_message: canMessage,
      });
      const [path, secret] = (
        (await minted.json()) as { path: string }
      ).path.split("#");
      const swapped = await send("", `${path}/session`, { secret });
      return swapped.headers.get("set-cookie")!.split(";")[0]!;
    };
    const guest = await guestOf(true);
    const viewer = await guestOf(false);
    const folder = (await app.instance.durable.environmentCwd(cid))!;
    const away = await mkdtemp(join(root, "away-"));
    await mkdir(join(folder, ".git"), { recursive: true });
    await writeFile(join(folder, "in.txt"), "inside");
    await writeFile(
      join(folder, "in.png"),
      Uint8Array.from(
        Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
          "base64",
        ),
      ),
    );
    await writeFile(join(folder, ".git", "config"), "secret");
    await writeFile(join(away, "x.txt"), "secret");
    await symlink(away, join(folder, "outside"));
    const read = (cookie: string, path: string) =>
      fetch(
        `${url}/api/conversations/${cid}/tree/file?path=${encodeURIComponent(path)}`,
        { headers: { cookie } },
      );
    const opened = await read(viewer, "in.txt");
    expect([
      opened.status,
      ((await opened.json()) as { text: string }).text,
    ]).toEqual([200, "inside"]);
    for (const path of [
      "../x.txt",
      join(away, "x.txt"),
      ".git/config",
      "outside/x.txt",
      "~/x.txt",
    ])
      expect([path, (await read(guest, path)).status]).toEqual([path, 404]);
    const save = (cookie: string) =>
      fetch(
        `${url}/api/conversations/${cid}/tree/file?${new URLSearchParams({ path: "new.txt", canonicalPath: join(folder, "new.txt") })}`,
        {
          method: "PUT",
          headers: { cookie, origin: url, "content-type": "text/plain" },
          body: "edited",
        },
      );
    expect(
      (
        await fetch(`${url}/api/conversations/${cid}/path-image?path=in.png`, {
          headers: { cookie: viewer },
        })
      ).status,
    ).toBe(404);
    expect((await save(viewer)).status).toBe(403);
    expect((await save(guest)).status).toBe(200);
    expect(await readFile(join(folder, "new.txt"), "utf8")).toBe("edited");
  } finally {
    await running.close();
    await app.instance.shutdown();
    await environment.stop();
    await rm(root, { recursive: true, force: true });
  }
});
