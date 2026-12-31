import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  fauxAssistantMessage,
  fauxToolCall,
  type FauxResponseStep,
} from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { actions as permitted } from "../../../../src/permissions";
import { actions } from "../../../../src/extensions/plugins/settings/contract";
import { SETTINGS_SKILL } from "../../../../src/extensions/plugins/settings/server";
import {
  buildFaux,
  ready,
  reviewOff,
  world,
  closeInstances,
} from "../../../backend/fixtures/instance/world";

afterEach(closeInstances);

// Feature: #2892 settings and Artifacts remain discoverable and callable through Pi codemode.
test("settings and Artifacts are absent until an agent loads them, and callable from scripts at once", async () => {
  expect(Object.entries(actions)).toEqual(Object.entries(permitted));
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
          code: `text(await tools.read({path:${JSON.stringify(SETTINGS_SKILL)}})); text(await describeTool("recurse_settings")); text(await describeTool("artifact"));`,
        }),
        { stopReason: "toolUse" },
      );
    },
    (request) => {
      described = JSON.stringify(request.messages.at(-1));
      return fauxAssistantMessage(
        fauxToolCall("codemode", {
          code: 'text(await tools.recurse_settings({action:"levels"})); text(await tools.recurse_settings({action:"select_theme",name:"system"})); text(await tools.artifact({action:"list"})); for(const label of ["..",""]) { try { text(await tools.recurse_settings({action:"remove_environment",label})); } catch(error) { text(String(error)); } }',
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
  expect(initial).not.toContain("<name>recurse-settings</name>");
  expect(initial).toContain("- recurse_settings: view or change Recurse");
  expect((await instance.agentTools.skillsFor(cid))?.[0]).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ name: "recurse-settings" }),
      expect.objectContaining({ name: "slides" }),
    ]),
  );
  expect(initial).toContain('"name":"tool_search"');
  expect(initial).not.toContain('"name":"recurse_settings"');
  expect(initial).not.toContain("### `recurse_settings`");
  expect(initial).not.toContain('"name":"artifact"');
  expect(initial).not.toContain("### `artifact`");
  expect(initial).not.toContain("Ghostty palette file");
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
  expect(result).toContain("environment .. is not configured");
  expect(result).toContain("environment  is not configured");
  const parts = async () => {
    const { context } = (await instance.durable.prompt(cid)).request as {
      context: {
        messages: { role: string; toolsAdded?: { name: string }[] }[];
      };
    };
    return context.messages;
  };
  const before = await parts();
  faux.setResponses([
    fauxAssistantMessage(
      fauxToolCall("tool_search", { query: "slide deck Artifacts", limit: 1 }),
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage(fauxToolCall("artifact", { action: "list" }), {
      stopReason: "toolUse",
    }),
    fauxAssistantMessage("Listed."),
  ]);
  await instance.delivery.deliver(cid, "List my Artifacts", {
    origin: "operator",
    messageId: "artifact-load",
  });
  await opened.conversation.waitForIdle(BACKGROUND_CONTEXT);
  const after = await parts();
  expect(after.slice(0, before.length)).toEqual(before);
  const added = after.slice(before.length);
  expect(added.flatMap((message) => message.toolsAdded ?? [])).toEqual([
    expect.objectContaining({ name: "artifact" }),
  ]);
  expect(JSON.stringify(added.at(-1))).toContain("No Artifacts.");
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
