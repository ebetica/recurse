import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { mkdtemp, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { setSafetyReviewOff } from "../../src/safety/durable";
import { buildApp, WebLogSink } from "../../src/web/app";
import * as artifacts from "../../src/extensions/plugins/artifacts";
import { retire, sweep } from "../../src/utils/trash";
import { until } from "./fixtures/durable_host/host";
import { seedPiModelList } from "./pi_model_list_fixture";
import { appWorld } from "./web_app_support";

// Regression: #4210 creating a large Markdown Artifact stalled the server
test("the server answers requests while an Artifact's Markdown is checked, with the same verdicts", async () => {
  const { root, env } = appWorld();
  const trash = await mkdtemp(join(tmpdir(), "artifact-create-loop-trash-"));
  seedPiModelList(join(root, "data", "config"));
  const app = await buildApp({ env, sink: new WebLogSink(() => {}) });
  const faux = fauxProvider({ tokensPerSecond: 1_000_000 });
  const models = createModels();
  models.setProvider(faux.provider);
  app.instance.durable.deps.models = models;
  app.instance.durable.deps.settings = () => ["faux/faux-1", "off"];
  app.instance.durable.deps.markdownCheckWorker = join(
    import.meta.dir,
    "fixtures/artifacts/held_markdown_check.worker.ts",
  );
  const running = await app.serve({ port: 0 });
  const events: string[] = [];
  const gate = new BroadcastChannel("markdown-check-gate");
  gate.onmessage = async () => {
    const status = await fetch(`${running.url}/api/status`);
    events.push(`check held; /api/status answered ${status.status}`);
    gate.postMessage("release");
  };
  try {
    await until(() => app.instance.lifecycle.readinessSnapshot().ready);
    const doc = join(root, "target", "doc.md");
    writeFileSync(doc, "# Survey\n\nOrdinary prose with **bold**.\n");
    const costly = join(root, "target", "costly.md");
    writeFileSync(costly, "!".repeat(100_000));
    const cid = String(
      (await app.instance.create.create({ title: "Check", muted: true })).id,
    );
    const opened = await app.instance.durable.open(cid);
    await setSafetyReviewOff(opened.conversation, true, BACKGROUND_CONTEXT);
    let refusal = "";
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("tool_search", { query: "artifact" }), {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage(
        fauxToolCall("artifact", {
          action: "create",
          title: "Doc",
          from_file: doc,
        }),
        { stopReason: "toolUse" },
      ),
      () => {
        events.push("Doc created");
        return fauxAssistantMessage(
          fauxToolCall("artifact", {
            action: "create",
            title: "Costly",
            from_file: costly,
          }),
          { stopReason: "toolUse" },
        );
      },
      (request) => {
        events.push("Costly answered");
        refusal = JSON.stringify(request.messages.at(-1));
        return fauxAssistantMessage("done");
      },
    ]);
    await app.instance.delivery.deliver(cid, "Create both Artifacts", {
      origin: "operator",
      messageId: "create",
    });
    await opened.conversation.waitForIdle(BACKGROUND_CONTEXT);
    expect(events).toEqual([
      "check held; /api/status answered 200",
      "Doc created",
      "check held; /api/status answered 200",
      "Costly answered",
    ]);
    const rows = (
      await artifacts.listArtifacts(
        {
          artifactsDir: app.instance.config.paths.ARTIFACTS_DIR,
          trashDir: app.instance.config.paths.TRASH_DIR,
        },
        cid,
      )
    ).artifacts;
    expect(rows.map((row) => [row.title, row.entry])).toEqual([
      ["Doc", "index.md"],
    ]);
    expect(refusal).toContain("index.md: Too complex to format; ");
    expect(refusal).toContain("paragraph");
  } finally {
    gate.close();
    await running.close();
    await app.instance.shutdown();
    retire(root, trash);
    sweep(trash, 1);
    await rmdir(trash);
  }
}, 60_000);
