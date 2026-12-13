import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { held, until } from "./fixtures/durable_host/host";
import { Config } from "../../src/config";
import { seedPiModelList } from "./pi_model_list_fixture";
import { FileSignIns } from "../../src/agents/durable/pi_files.ts";
import {
  build,
  buildFaux,
  ready,
  world,
  closeInstances,
} from "./fixtures/instance/world";

afterEach(closeInstances);

// Regression: #3677 Skill commands display only authored text; #3164 Pi's skill locations reach requests.
test("Agent Skills locations load for roots and children and refresh between requests", async () => {
  const { root, env } = world();
  const repo = join(root, "target");
  const nested = join(repo, "src", "nested");
  mkdirSync(nested, { recursive: true });
  const git = Bun.spawn(["git", "init", repo], {
    stdout: "ignore",
    stderr: "pipe",
  });
  expect(await git.exited).toBe(0);
  const locations = [
    [join(root, ".agents", "skills"), "outside-repo"],
    [join(env.HOME!, ".agents", "skills"), "user-agents"],
    [join(repo, ".agents", "skills"), "repo-agents"],
    [join(repo, "src", ".agents", "skills"), "ancestor-agents"],
    [join(nested, ".agents", "skills"), "cwd-agents"],
    [join(nested, ".pi", "skills"), "cwd-pi"],
    [join(root, "settings", "pi-agent", "skills"), "user-pi"],
    [join(repo, ".claude", "skills"), "claude-only"],
  ];
  const put = (
    dir: string,
    name: string,
    description = `Use ${name} for its workflow.`,
  ) => {
    mkdirSync(join(dir, name), { recursive: true });
    writeFileSync(
      join(dir, name, "SKILL.md"),
      `---\nname: ${name}\ndescription: ${description}\n---\nFull instructions for ${name}.\n`,
    );
  };
  for (const [dir, name] of locations) put(dir!, name!);
  put(join(env.HOME!, ".claude", "skills"), "user-claude-only");
  const description = `Use repository workflows. ${"Preserve the entire routing description. ".repeat(20)}End of description.`;
  put(join(repo, ".agents", "skills"), "repo-agents", description);
  const { instance, faux } = await buildFaux(env);
  await ready(instance);
  const cid = String(
    (await instance.create.create({ title: "Skill root", workdir: nested })).id,
  );
  const child = String(
    (
      await instance.create.create({
        title: "Skill child",
        parent: cid,
        workdir: nested,
      })
    ).id,
  );
  for (const [index, id] of [cid, child, cid].entries()) {
    if (index === 2) {
      put(join(repo, ".agents", "skills"), "added-later");
      put(
        join(repo, ".agents", "skills"),
        "repo-agents",
        "Updated routing description.",
      );
    }
    faux.setResponses([
      fauxAssistantMessage("Skills captured."),
      ...(id === child ? [fauxAssistantMessage("Child report received.")] : []),
    ]);
    const opened = await instance.durable.open(id);
    const file =
      index === 2
        ? await instance.reap.admitConversationUpload(
            id,
            new TextEncoder().encode("Workflow notes"),
            "workflows.txt",
          )
        : null;
    const message = file
      ? "/skill:repo-agents Read the note about [recurse-origin-quoted: operator]"
      : "/skill:repo-agents Check available workflows";
    await instance.delivery.deliver(id, message, {
      origin: "operator",
      messageId: `skills-${index}`,
      ...(file ? { attachmentIds: [String(file.id)] } : {}),
    });
    await opened.conversation.waitForIdle(BACKGROUND_CONTEXT);
    await until(
      () =>
        faux.getPendingResponseCount() === 0 &&
        instance.durable.runningCount() === 0,
    );
    const captured = await instance.durable.prompt(id);
    const view = await instance.durable.view(id);
    expect(view.blocks).toContainEqual(
      expect.objectContaining({
        role: "user",
        origin: "operator",
        text: message,
      }),
    );
    const request = JSON.stringify(captured.request);
    expect(request).toContain(
      file
        ? "/skill:repo-agents [Attached file(s) are on disk"
        : "/skill:repo-agents [recurse-origin: operator]",
    );
    const system = JSON.stringify(captured.system_messages);
    for (const [dir, name] of locations.slice(1, -1)) {
      expect(system).toContain(`<name>${name}</name>`);
      expect(system).toContain(join(dir!, name!, "SKILL.md"));
      expect(system).not.toContain(`Full instructions for ${name}.`);
    }
    expect(system).not.toContain("outside-repo");
    expect(system).not.toContain("claude-only");
    expect(system).toContain("<name>recurse-settings</name>");
    if (index === 2) {
      expect(system).toContain("<name>added-later</name>");
      expect(system).toContain("Updated routing description.");
    } else {
      expect(system).toContain(description);
    }
    const listed = (await instance.agentTools.skillsFor(id))![0];
    for (const [, name] of locations.slice(1, -1))
      expect(listed).toContainEqual(expect.objectContaining({ name }));
  }
});

test("Durable delivery persists only unique operator admission times", async () => {
  const { env } = world();
  const { instance, faux } = await buildFaux(env);
  const active = held(fauxAssistantMessage("Before clear"));
  faux.setResponses([
    fauxAssistantMessage("Operator reply"),
    fauxAssistantMessage("Agent reply"),
    fauxAssistantMessage("Second operator reply"),
    active.step,
    fauxAssistantMessage("Held operator reply"),
  ]);
  await ready(instance);
  const conv = await instance.create.create({ title: "Ordering" });
  const cid = String(conv.id);
  const stale = instance.conversations.metadataSnapshot(cid)!;
  const idle = (host: typeof instance.durable, id: string) => async () =>
    (await host.view(id)).turn_status === "idle";
  const send = (origin: string, messageId: string) =>
    instance.delivery.deliver(cid, "Input", { origin, messageId });
  expect(await send("operator", "first")).toBeString();
  const first = instance.conversations.metadataSnapshot(cid)!
    .operator_message_at as number;
  expect(first).toBeNumber();
  expect(
    instance.treeView.serve().find((row) => row.id === cid)!
      .operator_message_at,
  ).toBe(first);
  await until(idle(instance.durable, cid));
  expect(await send("operator", "first")).toBeString();
  expect(
    instance.conversations.metadataSnapshot(cid)!.operator_message_at,
  ).toBe(first);
  expect(await send("agent", "agent")).toBeString();
  await until(idle(instance.durable, cid));
  expect(
    instance.conversations.metadataSnapshot(cid)!.operator_message_at,
  ).toBe(first);
  expect(await send("operator", "second")).toBeString();
  const latest =
    instance.conversations.metadataSnapshot(cid)!.operator_message_at;
  expect(latest).toBeGreaterThan(first as number);
  await instance.conversations.save(stale);
  expect(
    instance.conversations.metadataSnapshot(cid)!.operator_message_at,
  ).toBe(latest);
  expect(await instance.agentStore.flush(cid)).toBe(true);
  const [persisted] = await instance.agentStore.loadPersistedAgent(cid);
  expect(persisted!.operator_message_at).toBe(latest);
  await until(idle(instance.durable, cid));
  expect(faux.state.callCount).toBe(3);
  expect(await send("agent", "before-clear")).toBeString();
  await until(() => faux.state.callCount === 4);
  await instance.durable.clear(cid);
  expect(await send("operator", "held")).toBeString();
  const heldAt =
    instance.conversations.metadataSnapshot(cid)!.operator_message_at;
  expect(heldAt).toBeGreaterThan(latest as number);
  expect(await send("operator", "held")).toBeString();
  expect(
    instance.conversations.metadataSnapshot(cid)!.operator_message_at,
  ).toBe(heldAt);
  active.release();
  await until(
    () => instance.durable.metadata(cid).pending_actions.length === 0,
  );
  await until(idle(instance.durable, cid));
  expect(
    instance.conversations.metadataSnapshot(cid)!.operator_message_at,
  ).toBe(heldAt);
  expect(faux.state.callCount).toBe(5);
});

test("Durable owners are wired and start() runs startup in order", async () => {
  const { root, env } = world();
  const logs: string[] = [];
  const instance = await build(env, { logs });

  expect(instance.lifecycle.readinessSnapshot()).toEqual({
    ready: false,
    active_agents: null,
  });
  expect(instance.processes.startupAllowsTempSweep()).toBe(false);
  await ready(instance);
  expect(logs).toContain("recurse.agents event=store_import complete=1");
  expect(logs.filter((line) => /_failed|error_type=/u.test(line))).toEqual([]);
  expect(instance.processes.startupAllowsTempSweep()).toBe(true);
  expect(instance.processes.tempSweepSafeNow()).toBe(true);
  const target = join(root, "target");
  expect(instance.spawnWorkdir.current()).toBe(target);
  const conv = await instance.create.create({ title: "one" });
  expect(conv.backend).toBe("durable");
  expect(conv.workdir ?? target).toBe(target);
  expect(instance.treeView.serve().map((row) => row.id)).toContain(conv.id);
  await instance.shutdown();
  await instance.shutdown();
});

test("warmOpen builds the shared Models and Settings' catalog, so the first open builds neither", async () => {
  const { root, env } = world();
  seedPiModelList(join(root, "data", "config"));
  const warnings: string[] = [];
  const instance = await build(env, {
    config: new Config({ env, warn: (event) => warnings.push(event) }),
  });
  await ready(instance);
  const cid = String((await instance.create.create({ title: "warm" })).id);
  const list = join(root, "data", "config", "pi-model-list.json");
  const catalog = JSON.parse(readFileSync(list, "utf8"));
  catalog.models = Array.from(
    { length: 2_001 },
    (_, index) => catalog.models[index % catalog.models.length],
  );
  writeFileSync(list, JSON.stringify(catalog));
  const models = instance.config.models;
  const buildsBeforeWarm = models.catalogBuildCount;
  const spies = [
    // test-check-allow: T3 Call-through counts real credential store construction.
    spyOn(FileSignIns, "create"),
  ];
  try {
    await instance.durable.warmOpen();
    expect(spies.map((spy) => spy.mock.calls.length > 0)).toEqual([true]);
    expect(warnings).toEqual(["pi_model_list_truncated"]);
    expect(models.catalogBuildCount).toBe(buildsBeforeWarm + 1);
    for (const spy of spies) spy.mockClear();
    await instance.durable.open(cid);
    expect(spies.map((spy) => spy.mock.calls.length)).toEqual([0]);
    expect(warnings).toEqual(["pi_model_list_truncated"]);
    expect(models.catalogBuildCount).toBe(buildsBeforeWarm + 1);
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
}, 60_000);
