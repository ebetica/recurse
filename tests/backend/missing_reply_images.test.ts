import { expect, test } from "bun:test";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
} from "@earendil-works/pi-ai";
import { buildInstance } from "../../src/agents/instance";
import { Config } from "../../src/config";
import { until } from "./fixtures/durable_host/host";
import { seedPiModelList } from "./pi_model_list_fixture";
import { appWorld } from "./web_app_support";

// Feature: #3690 tell the agent about a missing image; #3821 repair it in one reviewed turn.
test("a missing reply image starts one reviewed repair turn", async () => {
  const { root, env } = appWorld();
  seedPiModelList(join(root, "data", "config"));
  const listed = (path: string) =>
    `Images in your last reply could not be opened: "${path}".`;
  const repairFor = (path: string) =>
    `${listed(path)} Fix each path or publish the file, or remove the reference, then reply with the corrected message.`;
  const noteFor = (path: string) =>
    `${listed(path)} Check the path, publish the file, or remove the reference.`;
  const stamp = (text: string) => `[recurse-origin: platform]\n${text}`;
  const stillMissing = "![Still](missing.png)";
  const outdated = "![Outdated](outdated.png)";
  const offAnswer = "![Off](off.png)";
  const initial = [
    "![Missing](missing.png)",
    "![Local][plot]",
    "![Web](https://example.invalid/plot.svg)",
    "![Inline](data:image/gif;base64,R0lGODlhAQABAAAAACw=)",
    "`![Example](example.png)`",
    "\\(![TeX](math.png)\\)",
    "![Blocked](<java&#9;script:alert>)",
    "",
    "[plot]: <&#32;valid%20plot&amp;legend.svg&#32;>",
  ].join("\n");
  const repairs: string[] = [];
  const faux = fauxProvider({ tokensPerSecond: 20_000 });
  faux.setResponses(
    Array.from({ length: 40 }, () => (request) => {
      const input = request.messages.at(-1)?.content;
      if (typeof input !== "string") return fauxAssistantMessage("Unexpected");
      if (input.includes("Show the plots"))
        return fauxAssistantMessage(
          input.startsWith("[recurse-origin: user]")
            ? initial
            : "Unexpected origin",
        );
      if (input.includes("then reply with the corrected message")) {
        repairs.push(input);
        return fauxAssistantMessage(stillMissing);
      }
      if (input.includes("turn started"))
        return fauxAssistantMessage("Report received");
      if (input.includes("Show the old plot"))
        return fauxAssistantMessage(outdated);
      if (input.includes("Describe it instead"))
        return fauxAssistantMessage("A described plot");
      if (input.includes("Draw without review"))
        return fauxAssistantMessage(offAnswer);
      return fauxAssistantMessage("Unexpected turn");
    }),
  );
  const boot = async () => {
    const instance = await buildInstance({
      config: new Config({ env }),
      sink: { write() {} },
    });
    const models = createModels();
    models.setProvider(faux.provider);
    instance.durable.deps.models = models;
    instance.durable.deps.settings = () => ["faux/faux-1", "off"];
    await instance.start();
    await until(() => instance.lifecycle.readinessSnapshot().ready);
    return instance;
  };
  let instance = await boot();
  const staleReady = Promise.withResolvers<void>();
  const releaseStale = Promise.withResolvers<void>();
  try {
    const { create, delivery } = instance;
    const replyFinished = instance.durable.deps.replyFinished!;
    instance.durable.deps.replyFinished = (cid, text, current, report) =>
      replyFinished(cid, text, current, async (missing) => {
        if (missing.includes("outdated.png")) {
          staleReady.resolve();
          await releaseStale.promise;
        }
        await report(missing);
      });
    const workdir = join(root, "target");
    await writeFile(
      join(workdir, "valid plot&legend.svg"),
      '<svg xmlns="http://www.w3.org/2000/svg"/>',
    );
    const parent = String((await create.create({ title: "Parent" })).id);
    const child = String(
      (await create.create({ title: "Plot maker", parent, workdir })).id,
    );
    const rows = async (cid: string) =>
      (await instance.durable.view(cid)).blocks as {
        text: string;
        role: string;
        origin: string;
      }[];
    const platform = async (cid: string) =>
      (await rows(cid))
        .filter((row) => row.origin === "platform")
        .map((row) => row.text);
    const settled = async (cid: string) =>
      !instance.durable.isRunning(cid) &&
      !instance.tasks.names().includes("reply_image_notice");
    await delivery.deliver(child, "Show the plots", { origin: "operator" });
    const firstChain = [
      stamp(repairFor("missing.png")),
      stamp(noteFor("missing.png")),
    ];
    await until(
      async () =>
        (await platform(child)).length === 2 && (await settled(child)),
    );
    expect(await platform(child)).toEqual(firstChain);
    expect(repairs).toHaveLength(1);
    expect(repairs[0]!.startsWith(stamp(repairFor("missing.png")))).toBe(true);
    expect(
      (await rows(child))
        .filter((row) => row.role === "assistant")
        .map((row) => row.text),
    ).toEqual([initial, stillMissing]);
    const transcript = await instance.durable.transcript(child, { limit: 50 });
    expect(JSON.stringify(transcript)).toContain(
      JSON.stringify(stamp(repairFor("missing.png"))),
    );
    const parentInputs = (await rows(parent)).filter(
      (row) => row.role === "user",
    );
    expect(
      parentInputs.some((row) => row.text.includes(listed("missing.png"))),
    ).toBe(false);

    await delivery.deliver(child, "Show the old plot", { origin: "operator" });
    await staleReady.promise;
    await delivery.deliver(child, "Describe it instead", {
      origin: "operator",
    });
    await until(async () =>
      (await rows(child)).some((row) => row.text === "A described plot"),
    );
    releaseStale.resolve();
    await until(() => settled(child));
    expect(await platform(child)).toEqual(firstChain);
    expect(repairs).toHaveLength(1);

    const off = String(
      (
        await create.create({
          title: "Unreviewed",
          parent,
          workdir,
          permissions: { name: "custom", set: { tools: ["read"] } },
        })
      ).id,
    );
    await instance.nodes.node(off).setSafety(true, () => {});
    await delivery.deliver(off, "Draw without review", { origin: "operator" });
    await until(async () => (await platform(off)).length === 2);
    await until(() => settled(off));
    expect((await platform(off))[1]).toBe(
      stamp(`${listed("off.png")} Check the path or remove the reference.`),
    );
    expect(repairs).toHaveLength(1);

    await instance.shutdown();
    instance = await boot();
    await until(() => settled(child));
    expect(await platform(child)).toEqual(firstChain);
    expect(repairs).toHaveLength(1);
  } finally {
    releaseStale.resolve();
    await instance.shutdown();
    await rm(root, { recursive: true, force: true });
  }
});
