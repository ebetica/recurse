import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  fauxAssistantMessage,
  fauxToolCall,
  type FauxResponseStep,
} from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { RECURSE_SETTINGS_SKILL } from "../../../../src/coding_backend/skills";
import {
  buildFaux,
  ready,
  reviewOff,
  world,
  closeInstances,
} from "../../../backend/fixtures/instance/world";

afterEach(closeInstances);

// Feature: #2892 settings and Artifacts remain discoverable and callable through Pi codemode.
test("settings and Artifacts have native schemas and remain discoverable and callable from scripts", async () => {
  const { env } = world();
  const { instance, faux } = await buildFaux(env);
  await ready(instance);
  const cid = String(
    (await instance.create.create({ title: "Settings discovery" })).id,
  );
  let initial = "";
  let discovered = "";
  let described = "";
  let result = "";
  faux.setResponses([
    async () => {
      initial = JSON.stringify((await instance.durable.prompt(cid)).request);
      return fauxAssistantMessage(
        fauxToolCall("codemode", {
          code: 'text(await searchTools("recurse_settings")); text(await searchTools("create Artifact"));',
        }),
        { stopReason: "toolUse" },
      );
    },
    (request) => {
      discovered = JSON.stringify(request.messages.at(-1));
      return fauxAssistantMessage(
        fauxToolCall("codemode", {
          code: `text(await tools.read({path:${JSON.stringify(RECURSE_SETTINGS_SKILL)}})); text(await describeTool("recurse_settings")); text(await describeTool("artifact"));`,
        }),
        { stopReason: "toolUse" },
      );
    },
    (request) => {
      described = JSON.stringify(request.messages.at(-1));
      return fauxAssistantMessage(
        fauxToolCall("codemode", {
          code: 'text(await tools.recurse_settings({action:"levels"})); text(await tools.recurse_settings({action:"select_theme",name:"system"})); text(await tools.artifact({action:"list"}));',
        }),
        { stopReason: "toolUse" },
      );
    },
    (request) => {
      result = JSON.stringify(request.messages.at(-1));
      return fauxAssistantMessage("Settings are available on demand.");
    },
  ]);
  const opened = await reviewOff(instance, cid);
  await instance.delivery.deliver(
    cid,
    "List effort levels and follow the device theme",
    {
      origin: "operator",
      messageId: "settings-discovery",
    },
  );
  await opened.conversation.waitForIdle(BACKGROUND_CONTEXT);
  expect(initial).toContain("api(");
  expect(initial).toContain("<name>recurse-settings</name>");
  expect(initial).toContain(RECURSE_SETTINGS_SKILL);
  expect((await instance.agentTools.skillsFor(cid))?.[0]).toContainEqual(
    expect.objectContaining({ name: "recurse-settings" }),
  );
  expect(initial).toContain('"name":"recurse_settings"');
  expect(initial).not.toContain("### `recurse_settings`");
  expect(initial).toContain('"name":"artifact"');
  expect(initial).not.toContain("### `artifact`");
  expect(initial).toContain("Ghostty palette file");
  expect(discovered).toContain("recurse_settings");
  expect(discovered).toContain("artifact");
  expect(described).toContain("Ghostty palette file");
  expect(described).toContain(
    "Existing agents keep their recorded model and reasoning. The level-1 safety reviewer and automatic naming still follow the current ladder.",
  );
  expect(described).toContain(
    "View or change Recurse settings. set_level applies to new agents and agents whose level is chosen again.",
  );
  expect(described).toContain("set_level");
  expect(described).toContain("from_file");
  expect(result).toContain("No Artifacts.");
  expect(result).toContain("default_level");
  expect(result).toContain("system");
  const capture = await instance.durable.prompt(cid);
  expect(JSON.stringify(capture.request)).toContain("api(");
});

// Regression: #3050 parallel native level edits must not overwrite another conversation's edit.
test("parallel native Settings level edits both persist", async () => {
  const { env } = world();
  const { instance, faux } = await buildFaux(env);
  await ready(instance);
  const edits = [1, 2].map((level) => {
    const entry = instance.config.levels.effortLevels()[level]!;
    return {
      level,
      model: entry.model,
      reasoning: entry.reasoning === "low" ? "high" : "low",
      marker: `PARALLEL-LEVEL-${level}`,
    };
  });
  const conversations = [];
  for (const edit of edits) {
    const cid = String(
      (await instance.create.create({ title: edit.marker })).id,
    );
    const opened = await reviewOff(instance, cid);
    conversations.push({ cid, opened, edit });
  }
  let release!: () => void;
  const together = new Promise<void>((resolve) => (release = resolve));
  let arrivals = 0;
  const respond: FauxResponseStep = async (request) => {
    const messages = JSON.stringify(request.messages);
    const edit = edits.find((entry) => messages.includes(entry.marker));
    if (!edit) throw new Error("missing parallel Settings intent");
    if (++arrivals === edits.length) release();
    await together;
    return fauxAssistantMessage(
      fauxToolCall("codemode", {
        code: `await describeTool("recurse_settings"); text(await tools.recurse_settings(${JSON.stringify({ action: "set_level", level: edit.level, model: edit.model, reasoning: edit.reasoning })}));`,
      }),
      { stopReason: "toolUse" },
    );
  };
  faux.setResponses([
    respond,
    respond,
    fauxAssistantMessage("First level saved."),
    fauxAssistantMessage("Second level saved."),
  ]);
  try {
    await Promise.all(
      conversations.map(({ cid, edit }) =>
        instance.delivery.deliver(cid, edit.marker, {
          origin: "operator",
          messageId: edit.marker,
        }),
      ),
    );
    await Promise.all(
      conversations.map(({ opened }) =>
        opened.conversation.waitForIdle(BACKGROUND_CONTEXT),
      ),
    );
    expect(arrivals).toBe(edits.length);
    const saved = JSON.parse(
      readFileSync(instance.config.paths.EFFORT_LEVELS_FILE, "utf8"),
    );
    for (const edit of edits) {
      expect(saved.levels[String(edit.level)]).toEqual({
        model: edit.model,
        reasoning: edit.reasoning,
      });
      expect(instance.config.levels.effortLevels()[edit.level]!.reasoning).toBe(
        edit.reasoning,
      );
    }
  } finally {
    release();
  }
});
