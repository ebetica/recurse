import { Type } from "typebox";
import { expect, test } from "bun:test";
import { mkdir, mkdtemp, writeFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import {
  createModels,
  fauxProvider,
  fauxAssistantMessage,
  fauxText,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import {
  Harness,
  MemoryStorage,
  createRegistry,
  defineExtension,
  defineTool,
  hook,
  ToolTask,
} from "@earendil-works/pi-durable";

import { rtkExtension } from "../../src/extensions/extra/rtk/rtk.ts";

test("RTK advisory rewriting follows safety and runs only the pinned binary; denial never reaches rewriting, an agent PATH rtk never runs, and missing/disabled RTK passes through", async () => {
  const command = "git status --short";
  const root = await mkdtemp(join(tmpdir(), "durable-rtk-"));
  const observed = `'${join(root, "rtk")}' git status --short`;
  const marker = join(root, "agent-rtk-ran");
  await mkdir(join(root, "agent"));
  await writeFile(
    join(root, "agent", "rtk"),
    `#!/bin/sh\ntouch '${marker}'\nprintf '%s' 'rtk git status --short'\nexit 3\n`,
    { mode: 0o700 },
  );
  await writeFile(
    join(root, "rtk"),
    `#!/bin/sh\n[ "$1" = rewrite ] && [ "$2" = '${command}' ] || exit 1\nprintf "\${RTK_OUT:-rtk git status --short}"\nexit 3\n`,
    { mode: 0o700 },
  );
  try {
    for (const mode of [
      "rewrite",
      "multiline",
      "denied",
      "missing",
      "disabled",
      "unmanaged",
    ]) {
      const denied = mode === "denied";
      const faux = fauxProvider();
      const models = createModels();
      models.setProvider(faux.provider);
      const registry = createRegistry();
      const executed: string[] = [],
        reviewed: string[] = [];
      let rewrites = 0;
      registry.install(
        defineExtension({
          name: "fixture",
          tools: [
            defineTool({
              name: "bash",
              description: "capture",
              parameters: Type.Object({ command: Type.String() }),
              execute: async (args) => {
                executed.push(args.command);
                return { output: [{ type: "text", text: "ok" }] };
              },
            }),
          ],
          hooks: [
            hook(ToolTask, {
              beforeTool: (call) => {
                reviewed.push(String(call.arguments.command));
                return denied ? { block: "denied fixture" } : undefined;
              },
            }),
          ],
        }),
      );
      registry.install(
        rtkExtension(
          async () => {
            rewrites++;
            return {
              cwd: root,
              env: {
                PATH: join(root, "agent"),
                RTK_DISABLED: mode === "disabled" ? "1" : "0",
              },
            };
          },
          mode === "unmanaged"
            ? undefined
            : join(root, mode === "missing" ? "missing" : "", "rtk"),
          {
            PATH: "/usr/bin:/bin",
            ...(mode === "multiline" && {
              RTK_OUT: "rtk git status --short\\nrtk ls",
            }),
          },
        ),
      );
      faux.setResponses([
        fauxAssistantMessage(fauxToolCall("bash", { command }), {
          stopReason: "toolUse",
        }),
        fauxAssistantMessage(fauxText("done")),
      ]);
      const harness = await Harness.open(
        new MemoryStorage(),
        { models, registry },
        context,
      );
      try {
        const conversation = await harness.root(context, {
          agent: { model: { provider: "faux", modelId: "faux-1" } },
        });
        await conversation.submit({ type: "input", content: "run" }, context);
        await conversation.waitForIdle(context);
        expect(reviewed).toEqual([command]);
        expect(rewrites).toBe(denied || mode === "unmanaged" ? 0 : 1);
        expect(executed).toEqual(
          denied ? [] : [mode === "rewrite" ? observed : command],
        );
        expect(existsSync(marker)).toBe(false);
      } finally {
        await harness.close(context);
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
