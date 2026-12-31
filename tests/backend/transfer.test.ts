import { expect, test } from "bun:test";
import {
  mkdir,
  readdir,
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
import { buildApp, WebLogSink } from "../../src/web/app";
import * as artifacts from "../../src/extensions/plugins/artifacts";
import { exportInstance, importInstance } from "../../src/transfer";
import { probeServerLock, run } from "../../src/transfer/files";
import { retirePath } from "../../src/utils/trash-sweep";
import { held, until } from "./fixtures/durable_host/host";
import { seedPiModelList } from "./pi_model_list_fixture";
import { appWorld } from "./web_app_support";

const SECRET = "sk-ant-api03-EXPORTLEAKCHECK";
const deletedAgent = "0123456789ab";

async function world() {
  const { root, env } = appWorld();
  const data = join(root, "data");
  seedPiModelList(join(data, "config"));
  const app = await buildApp({ env, sink: new WebLogSink(() => {}) });
  const faux = fauxProvider();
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
  await until(() => app.instance.lifecycle.readinessSnapshot().ready, 30_000);
  return { root, data, app, faux, running };
}

async function listing(dir: string): Promise<string[]> {
  return (await readdir(dir, { recursive: true })).sort();
}

test("export and import refuse a live server, then move agents, memories and Artifacts", async () => {
  const source = await world();
  const target = await world();
  const archive = join(source.root, "export.tar");
  try {
    const { instance } = source.app;
    const lead = String((await instance.create.create({ title: "Lead" })).id);
    const child = String(
      (await instance.create.create({ title: "Child", parent: lead })).id,
    );
    const turn = held(fauxAssistantMessage("finished later"));
    source.faux.setResponses([turn.step]);
    await instance.delivery.deliver(lead, "HOLD before export", {
      source: "agent",
      sender: null,
    });
    await turn.started;
    await instance.reap.admitConversationUpload(
      lead,
      new TextEncoder().encode("uploaded bytes"),
      "upload.txt",
    );
    const memories = join(source.data, "memories");
    await mkdir(join(memories, "agents", lead), { recursive: true });
    await writeFile(join(memories, "agents", lead, "note.md"), "lead note");
    await mkdir(join(memories, "global"), { recursive: true });
    await writeFile(join(memories, "global", "shared.md"), "source global");
    await mkdir(join(source.data, "hooks", "agents", lead), {
      recursive: true,
    });
    await writeFile(
      join(source.data, "hooks", "agents", lead, "audit.ts"),
      "export default {};",
    );
    for (const [owner, id] of [
      [lead, "Plan-abc123"],
      [deletedAgent, "Notes-def456"],
    ] as const) {
      const repo = join(source.data, "artifact_repos", owner, id);
      await mkdir(repo, { recursive: true });
      await run(["git", "init", "-q", repo]);
      await run([
        "git",
        "-C",
        repo,
        "config",
        "user.name",
        "recurse-artifacts",
      ]);
      await run(["git", "-C", repo, "config", "user.email", "a@localhost"]);
      await run(["git", "-C", repo, "config", "recurse.title", "The plan"]);
      await writeFile(join(repo, "index.md"), "# Plan body");
      await run(["git", "-C", repo, "add", "index.md"]);
      await run(["git", "-C", repo, "commit", "-q", "-m", "plan"]);
    }
    await writeFile(
      join(source.data, "auth.json"),
      JSON.stringify({ anthropic: { key: SECRET } }),
    );
    await writeFile(
      join(source.data, "mcp.json"),
      JSON.stringify({ token: SECRET }),
    );
    await writeFile(
      join(source.data, "config", "model-providers.json"),
      JSON.stringify({ key: SECRET }),
    );

    const supervisor = await probeServerLock(source.data, true);
    await expect(
      exportInstance({ dataDir: source.data, out: archive, name: "Laptop" }),
    ).rejects.toThrow("server is running");
    await supervisor!.close();
    expect(await Bun.file(archive).exists()).toBe(false);
    turn.release();
    await until(() => instance.durable.metadata(lead).status === "idle");
    await source.running.close();
    await instance.shutdown();
    await writeFile(join(source.data, "config", "themes.json"), "imported");
    const manifest = await exportInstance({
      dataDir: source.data,
      out: archive,
      name: "Laptop",
    });
    const other = join(source.root, "other.tar");
    await exportInstance({ dataDir: source.data, out: other, name: "Desk" });
    expect(manifest.agents.find((a) => a.id === child)?.parent).toBe(lead);
    expect(manifest.counts).toMatchObject({
      conversations: 2,
      artifacts: 2,
      uploads: 2,
      hooks: 1,
    });
    const members = (await run(["tar", "-tf", archive])).split("\n");
    expect(members.filter((m) => /auth|mcp|model-providers/.test(m))).toEqual(
      [],
    );
    const contents = await run(["tar", "-xOf", archive]);
    expect(contents.split(SECRET).length - 1).toBe(0);

    const targetData = target.data;
    await mkdir(join(targetData, "memories", "global"), { recursive: true });
    await writeFile(
      join(targetData, "memories", "global", "shared.md"),
      "target global",
    );
    await writeFile(join(targetData, "config", "themes.json"), "original");
    const options = { dataDir: targetData, archive, settings: true };
    const holder = await probeServerLock(targetData, true);
    await expect(importInstance({ ...options, apply: false })).rejects.toThrow(
      "server is running",
    );
    await holder!.close();
    await target.running.close();
    await target.app.instance.shutdown();
    const before = await listing(targetData);
    const plan = await importInstance({ ...options, apply: false });
    expect(await listing(targetData)).toEqual(before);
    expect(plan).toMatchObject({
      tag: "imported-laptop",
      clashes: [],
      applied: false,
      hooks: [`hooks/${lead}/audit.ts`],
      renamedMemories: [
        [
          "memories/global/shared.md",
          "memories/global/shared.imported-laptop.md",
        ],
      ],
    });
    const interrupt = (at: string, after: number) => {
      let seen = 0;
      return (name: string) => {
        if (name === at && seen++ === after) throw new Error(`crash at ${at}`);
      };
    };
    await expect(
      importInstance({
        ...options,
        apply: true,
        step: interrupt("artifact-fetch", 0),
      }),
    ).rejects.toThrow("crash at artifact-fetch");
    await expect(
      importInstance({ ...options, apply: true, step: interrupt("record", 1) }),
    ).rejects.toThrow("crash at record");
    const finished = await importInstance({ ...options, apply: true });
    expect(finished.applied).toBe(true);
    expect(finished.done).toHaveLength(1);
    expect(
      (await importInstance({ ...options, apply: true })).done.sort(),
    ).toEqual([lead, child].sort());
    await expect(
      importInstance({ ...options, archive: other, apply: true }),
    ).rejects.toThrow(lead);
    expect(
      await readFile(join(targetData, "config", "themes.json"), "utf8"),
    ).toBe("imported");
    expect(
      await readFile(
        join(targetData, "config", "themes.json.before-import"),
        "utf8",
      ),
    ).toBe("original");

    const orphan = join(
      targetData,
      "artifact_repos",
      deletedAgent,
      "Notes-def456",
    );
    await retirePath(orphan, join(targetData, "trash"));
    await run(["git", "init", "-q", orphan]);
    await writeFile(join(orphan, "index.md"), "Unpublished draft");
    await importInstance({ ...options, apply: true });
    expect(await readFile(join(orphan, "index.md"), "utf8")).toBe(
      "Unpublished draft",
    );
    await retirePath(orphan, join(targetData, "trash"));
    await importInstance({ ...options, apply: true });
    expect(await readFile(join(orphan, "index.md"), "utf8")).toBe(
      "# Plan body",
    );

    const later = await buildApp({
      env: { ...appWorld().env, CHAT_DATA_DIR: source.data },
      sink: new WebLogSink(() => {}),
    });
    let added: string;
    try {
      await later.instance.start();
      await until(
        () => later.instance.lifecycle.readinessSnapshot().ready,
        30_000,
      );
      await later.instance.reap.requestReap(lead);
      await until(
        () =>
          later.instance.conversations.agentExists(lead) === false &&
          later.instance.conversations.agentExists(child) === false,
      );
      added = String(
        (await later.instance.create.create({ title: "Added" })).id,
      );
    } finally {
      await later.instance.shutdown();
    }
    const damage = async (owner: string) => {
      const damaged = join(source.data, "artifact_repos", owner, "Torn-aa11");
      await mkdir(join(damaged, ".git"), { recursive: true });
      return damaged;
    };
    const next = { dataDir: source.data, out: archive, name: "Laptop" };
    const torn = await damage(added);
    await expect(exportInstance(next)).rejects.toThrow(`${added}/Torn-aa11`);
    await retirePath(torn, join(source.data, "trash"));
    await damage(deletedAgent);
    const lines: string[] = [];
    const log = (line: string) => lines.push(line);
    const second = await exportInstance({ ...next, log });
    expect(second.agents.map((agent) => agent.id)).toEqual([added]);
    expect(second.counts.artifacts).toBe(2);
    expect(lines).toEqual([
      expect.stringContaining(`left out Artifact ${deletedAgent}/Torn-aa11`),
    ]);
    await artifacts.deleteArtifact(
      {
        artifactsDir: join(targetData, "artifact_repos"),
        trashDir: join(targetData, "trash"),
      },
      deletedAgent,
      "Notes-def456",
      "",
    );
    const merged = await importInstance({ ...options, apply: true, log });
    expect(merged.applied).toBe(true);
    expect(lines).toContain(
      `Skipped Artifact ${deletedAgent}/Notes-def456: it was deleted here, so it stays deleted.`,
    );
    expect(await Bun.file(join(orphan, "index.md")).exists()).toBe(false);

    const settingsOnly = join(target.root, "settings-only");
    await mkdir(join(settingsOnly, "settings"), { recursive: true });
    await writeFile(
      join(settingsOnly, "manifest.json"),
      JSON.stringify({
        format: "recurse-export",
        version: 1,
        source: { name: "Other", release: "test" },
        created: 0,
        agents: [],
        counts: {},
      }),
    );
    await writeFile(join(settingsOnly, "settings", "themes.json"), "second");
    await run([
      "tar",
      "-cf",
      join(target.root, "settings.tar"),
      "-C",
      settingsOnly,
      "manifest.json",
      "settings",
    ]);
    await writeFile(join(targetData, "config", "themes.json"), "edited");
    await importInstance({
      ...options,
      archive: join(target.root, "settings.tar"),
      apply: true,
    });
    expect(
      await Promise.all(
        ["", ".before-import", ".before-import.2"].map((suffix) =>
          readFile(join(targetData, "config", `themes.json${suffix}`), "utf8"),
        ),
      ),
    ).toEqual(["second", "original", "edited"]);

    const crafted = join(target.root, "crafted");
    await mkdir(join(crafted, "memories"), { recursive: true });
    await symlink("/etc/passwd", join(crafted, "memories", "link.md"));
    await run([
      "tar",
      "-cf",
      join(target.root, "link.tar"),
      "-C",
      crafted,
      "memories",
    ]);
    await expect(
      importInstance({
        ...options,
        archive: join(target.root, "link.tar"),
        apply: true,
      }),
    ).rejects.toThrow("link or device");
    await writeFile(join(crafted, "memories", "note.md"), "note");
    const dotted = join(target.root, "dotted.tar");
    await run(["tar", "-cf", dotted, "-C", crafted, "memories/./note.md"]);
    await expect(
      importInstance({ ...options, archive: dotted, apply: true }),
    ).rejects.toThrow("Unexpected archive member");

    const reopened = await buildApp({
      env: { ...appWorld().env, CHAT_DATA_DIR: targetData },
      sink: new WebLogSink(() => {}),
    });
    try {
      await reopened.instance.start();
      await until(
        () => reopened.instance.lifecycle.readinessSnapshot().ready,
        30_000,
      );
      const row = reopened.instance.conversations.load(lead)!;
      expect(row.parent ?? null).toBeNull();
      expect(Object.keys(row.tags as object)).toContain("imported-laptop");
      expect(reopened.instance.conversations.load(child)!.parent).toBe(lead);
      expect(reopened.instance.durable.isRunning(lead)).toBe(false);
      const page = await reopened.instance.durable.transcript(lead, {
        limit: 50,
      });
      expect(JSON.stringify(page)).toContain("HOLD before export");
      expect(
        await readFile(
          join(targetData, "memories", "agents", lead, "note.md"),
          "utf8",
        ),
      ).toBe("lead note");
      expect(
        await readFile(
          join(targetData, "memories", "global", "shared.imported-laptop.md"),
          "utf8",
        ),
      ).toBe("source global");
      const imported = join(targetData, "artifact_repos", lead, "Plan-abc123");
      expect(await readFile(join(imported, "index.md"), "utf8")).toBe(
        "# Plan body",
      );
      expect(reopened.instance.conversations.agentExists(added)).toBe(true);
      expect(
        (await run(["git", "-C", imported, "config", "recurse.title"])).trim(),
      ).toBe("The plan");
    } finally {
      await reopened.instance.shutdown();
    }
  } finally {
    await rm(source.root, { recursive: true, force: true });
    await rm(target.root, { recursive: true, force: true });
  }
});
