import { afterEach, expect, test } from "bun:test";
import { rmSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { LiveDoc } from "@earendil-works/pi-durable";
import { publishedFiles } from "../../../../src/agents/runtime/attachments/published";
import * as artifacts from "../../../../src/artifacts";
import {
  addComment,
  listComments,
  updateComment,
} from "../../../../src/artifacts/index";
import { held, until } from "../../../backend/fixtures/durable_host/host";
import { conversationEvents } from "../../../../src/web/conversation_events";
import {
  build,
  buildFaux,
  ready,
  reviewOff,
  world,
  closeInstances,
} from "../../../backend/fixtures/instance/world";

afterEach(closeInstances);

// Feature: #2853 native Artifact operations work through codemode and file tools.
test("native Artifact actions expose editable paths through codemode", async () => {
  const { root, env } = world();
  const { instance, faux } = await buildFaux(env);
  await ready(instance);
  const artifactContext = {
    artifactsDir: instance.config.paths.ARTIFACTS_DIR,
    trashDir: instance.config.paths.TRASH_DIR,
  };
  const other = await artifacts.create(artifactContext, {
    owner: "another-agent",
    title: "Another report",
  });
  const otherRepo = join(
    artifactContext.artifactsDir,
    "another-agent",
    String(other.id),
  );
  writeFileSync(join(otherRepo, "index.md"), "# Another report\n");
  const { version } = await artifacts.publish(
    { ...artifactContext, anyKind: true },
    "another-agent",
    String(other.id),
  );
  const operator = {
    id: "operator",
    kind: "operator",
    name: "Operator",
    moderator: true,
  } as const;
  const asked = await addComment(
    artifactContext,
    "another-agent",
    String(other.id),
    operator,
    {
      version,
      quote: "Another report",
      text_range: { start: 2, end: 16 },
      text: "Name the owner",
    },
  );
  await updateComment(
    artifactContext,
    "another-agent",
    String(other.id),
    asked.id,
    operator,
    { rev: 1, status: "sent" },
  );
  await addComment(
    artifactContext,
    "another-agent",
    String(other.id),
    operator,
    { version, quote: "report", text: "Unsent thought" },
  );
  const conv = await instance.create.create({ title: "Native Artifact" });
  const cid = String(conv.id);
  const source = join(root, "target", "artifact-source.md");
  writeFileSync(source, "# Initial report\n");
  let result = "";
  const code = `
const missing = await tools.artifact({action:"create",title:"Missing",from_file:${JSON.stringify(join(root, "target", "missing.md"))}}).catch(error => "refused: " + error.message);
text(missing);
const empty = JSON.parse(await tools.artifact({action:"create",title:"Empty"}));
text(await tools.artifact({action:"delete",id:empty.id}));
const created = JSON.parse(await tools.artifact({action:"create",title:"Report",from_file:${JSON.stringify(source)}}));
text(created);
const listed = JSON.parse(await tools.artifact({action:"list"}));
if (listed.id !== created.id || listed.path !== created.path) throw new Error("Own Artifact listing differs from creation");
text(listed);
const all = (await tools.artifact({action:"list",all:true})).split("\\n").map(JSON.parse);
if (!all.some(row => row.id === ${JSON.stringify(other.id)} && row.path.includes("/another-agent/"))) throw new Error("All Artifact listing omitted another agent");
text(all);
text(await tools.read({path:created.path+"/index.md"}));
text(await tools.write({path:created.path+"/index.md",content:"# Revised report\\n"}));
text(await tools.bash({command:'git -C "'+created.path+'" add --all && git -C "'+created.path+'" commit -m "Revise report"'}));
text(await tools.artifact({action:"rename",id:created.id,title:"Revised report"}));
text(await tools.env_vars({action:"set",name:"ARTIFACT_SCRIPT",value:"present"}));
text(await tools.bash({command:'printf "%s" "$ARTIFACT_SCRIPT"'}));
text(await tools.recurse_settings({action:"themes"}));
text(await tools.publish({paths:[${JSON.stringify(source)}]}));
const open = await tools.artifact({action:"comments",id:${JSON.stringify(other.id)}});
text("open: " + open);
const comment = JSON.parse(open).comment;
text("bad: " + await tools.artifact({action:"comments",id:${JSON.stringify(other.id)},comment:"0000000000000000",resolve:true}).catch(error => error.message));
await tools.artifact({action:"comments",id:${JSON.stringify(other.id)},comment,resolve:true});
const resolved = JSON.parse(await tools.artifact({action:"comments",id:${JSON.stringify(other.id)},all:true}));
text("answered: " + await tools.artifact({action:"comments",id:${JSON.stringify(other.id)},comment:resolved.comment,reply:"Another agent owns it.",resolve:true}));
text("after: " + await tools.artifact({action:"comments",id:${JSON.stringify(other.id)}}));
`;
  faux.setResponses([
    fauxAssistantMessage(
      fauxToolCall("codemode", { code }, { id: "artifact-script" }),
      { stopReason: "toolUse" },
    ),
    (request) => {
      result = JSON.stringify(request.messages.at(-1));
      return fauxAssistantMessage("Artifact is ready.");
    },
  ]);
  const opened = await reviewOff(instance, cid);
  await instance.delivery.deliver(
    cid,
    "Create a report Artifact and revise it",
    { origin: "operator", messageId: "artifact" },
  );
  await opened.conversation.waitForIdle(BACKGROUND_CONTEXT);
  const rows = (await artifacts.listArtifacts(artifactContext, cid)).artifacts;
  expect(rows).toHaveLength(1);
  expect(rows[0]!.title).toBe("Revised report");
  expect(result).toContain("refused: file not found: ");
  expect(result).toContain("Deleted Artifact");
  const path = `$CHAT_DATA_DIR/artifact_repos/${cid}/${rows[0]!.id}`;
  expect(result).toContain(path);
  expect(result).toContain("Initial report");
  expect(result).toContain('command\\\": \\\"publish');
  expect(result).toContain("present");
  expect(result).toContain("Published artifact-source.md");
  const view = await instance.durable.view(cid);
  const script = (view.blocks as any[]).find((row) => row.name === "codemode");
  expect(script.files.map((file: any) => file.name)).toEqual([
    "artifact-source.md",
  ]);
  expect(
    (
      await publishedFiles(
        instance.agentTemp.uploadsDir(
          String(instance.conversations.load(cid)!.tmp_key),
        ),
        cid,
      )
    ).map((file) => file.name),
  ).toEqual(["artifact-source.md"]);
  const [, bytes] = await artifacts.fileBytes(
    artifactContext,
    cid,
    String(rows[0]!.id),
    "index.md",
  );
  expect(bytes.toString()).toBe("# Revised report\n");
  expect(result).toContain(
    "open: " +
      JSON.stringify(
        JSON.stringify({
          comment: asked.id,
          status: "sent",
          author: { kind: "operator", name: "Operator" },
          version,
          quote: "Another report",
          text_range: { start: 2, end: 16 },
          text: "Name the owner",
        }),
      ).slice(1, -1),
  );
  expect(result).not.toContain("Unsent thought");
  expect(result).toContain("bad: comment not found: 0000000000000000");
  expect(result).toContain("after: No open comments.");
  expect(
    (
      await listComments(artifactContext, "another-agent", String(other.id), {
        id: null,
      })
    ).map(({ status, author, text_range, text }) => [
      status,
      author,
      text_range,
      text,
    ]),
  ).toEqual([
    [
      "resolved",
      { kind: "operator", name: "Operator" },
      { start: 2, end: 16 },
      "Name the owner",
    ],
    [
      "sent",
      { kind: "agent", name: "Native Artifact" },
      { start: 2, end: 16 },
      "Another agent owns it.",
    ],
  ]);
  const capture = await instance.durable.prompt(cid);
  expect(JSON.stringify(capture.system_messages)).not.toContain(
    "<name>artifact</name>",
  );
});

// Regression: #2852 publications persist; #2951 unreadable lookups recover.
test("native publications remain in Files after scratch removal and restart", async () => {
  const { root, env } = world();
  const { instance, faux, rebuild } = await buildFaux(env);
  await ready(instance);
  const conv = await instance.create.create({
    title: "Persistent publication",
  });
  const cid = String(conv.id);
  const source = join(root, "target", "report.txt");
  writeFileSync(source, "persistent publication\n");
  faux.setResponses([
    fauxAssistantMessage(
      fauxToolCall("publish", { paths: [source] }, { id: "__proto__" }),
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage("Published the report."),
  ]);
  const opened = await reviewOff(instance, cid);
  await instance.delivery.deliver(cid, "Publish the report", {
    origin: "operator",
    messageId: "publish",
  });
  await opened.conversation.waitForIdle(BACKGROUND_CONTEXT);
  const saved = instance.conversations.load(cid)!;
  const collection = instance.agentTemp.uploadsDir(String(saved.tmp_key));
  const stored = await publishedFiles(collection, cid);
  expect(stored.map((file) => file.name)).toEqual(["report.txt"]);
  const parkedCollection = `${collection}.held`;
  renameSync(collection, parkedCollection);
  const abort = new AbortController();
  let reader:
    | { read(): Promise<{ value?: Uint8Array }>; cancel(): Promise<void> }
    | undefined;
  try {
    const response = await conversationEvents(
      null,
      (cursor) => instance.reads.readViewEvents(cid, cursor),
      () => instance.durable.subscribeView(cid, () => {}),
      abort.signal,
    );
    reader = response.body!.getReader();
    expect(new TextDecoder().decode((await reader!.read()).value)).toContain(
      '"files_pending":true',
    );
  } finally {
    renameSync(parkedCollection, collection);
  }
  const invalid = join(collection, `${"f".repeat(32)}.json`);
  writeFileSync(invalid, "{");
  try {
    const partialFrame = new TextDecoder().decode((await reader!.read()).value);
    expect(partialFrame).toContain('"files_pending":true');
    expect(partialFrame).toContain("report.txt");
  } finally {
    unlinkSync(invalid);
  }
  try {
    const recoveredFrame = new TextDecoder().decode(
      (await reader!.read()).value,
    );
    expect(recoveredFrame).toContain('"files_pending":false');
  } finally {
    abort.abort();
    await reader?.cancel();
  }
  const recovered = await instance.durable.view(cid);
  const recoveredRow = (recovered.blocks as any[]).find(
    (block) => block.name === "publish",
  );
  expect(recoveredRow.files.map((file: any) => file.name)).toEqual([
    "report.txt",
  ]);
  const scratch = await instance.agentTemp.agentTempPath(saved);
  await instance.shutdown();
  rmSync(scratch, { recursive: true, force: true });
  const resumed = await rebuild();
  await ready(resumed);
  const page = await resumed.durable.view(cid);
  const row = (page.blocks as any[]).find((block) => block.name === "publish");
  expect(row.files.map((file: any) => file.name)).toEqual(["report.txt"]);
});

// Regression: #2951 a failed publication is not rescanned on every view.
test("failed publication scans once and delayed views use current run state", async () => {
  const { root, env } = world();
  const { instance, faux } = await buildFaux(env);
  const continuation = held(fauxAssistantMessage("Finished."));
  const existing = join(root, "existing.txt");
  const nestedFirst = join(root, "nested-first.txt");
  const nestedLast = join(root, "nested-last.txt");
  const gates = ["one", "two", "finish"].map((name) => join(root, name));
  const wait = (path: string) =>
    `while [ ! -e ${JSON.stringify(path)} ]; do sleep 0.05; done`;
  for (const path of [existing, nestedFirst, nestedLast])
    writeFileSync(path, "existing publication");
  const command = `printf ready; ${wait(gates[0]!)}; printf step1; ${wait(gates[1]!)}; printf step2; ${wait(gates[2]!)}`;
  faux.setResponses([
    fauxAssistantMessage(
      [
        fauxToolCall("publish", { paths: [existing] }, { id: "constructor" }),
        fauxToolCall(
          "publish",
          { paths: [join(root, "missing.txt")] },
          { id: "__proto__" },
        ),
      ],
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage(
      fauxToolCall(
        "codemode",
        {
          code: `await tools.publish({paths:[${JSON.stringify(nestedFirst)}]}); await tools.bash({command:${JSON.stringify(command)}}); await tools.publish({paths:[${JSON.stringify(nestedLast)}]});`,
        },
        { id: "held-script" },
      ),
      { stopReason: "toolUse" },
    ),
    continuation.step,
  ]);
  await ready(instance);
  const cid = String(
    (await instance.create.create({ title: "Failed publication" })).id,
  );
  const opened = await reviewOff(instance, cid);
  const host = instance.durable as any;
  const scan = host.publishedFiles;
  let attempts = 0;
  host.publishedFiles = async (...args: any[]) => {
    if (args[1].includes("__proto__")) attempts++;
    return scan.apply(host, args);
  };
  try {
    await instance.delivery.deliver(cid, "Publish a missing file.", {
      origin: "operator",
    });
    const liveTool = async () =>
      (
        await opened.harness.snapshot(
          LiveDoc,
          opened.conversation.id,
          BACKGROUND_CONTEXT,
        )
      )?.nestedTools?.find((slot) => slot.name === "bash");
    await until(
      async () => (await liveTool())?.output?.includes("ready") === true,
    );
    const collection = instance.agentTemp.uploadsDir(
      String(instance.conversations.load(cid)!.tmp_key),
    );
    const invalid = join(collection, `${"f".repeat(32)}.json`);
    writeFileSync(invalid, "{");
    try {
      const first = await instance.durable.view(cid);
      const good = (first.blocks as any[]).find((block) =>
        block.files?.some((file: any) => file.name === "existing.txt"),
      );
      expect(good.files.map((file: any) => file.name)).toEqual([
        "existing.txt",
      ]);
      for (const [index, marker] of ["step1", "step2"].entries()) {
        writeFileSync(gates[index]!, "go");
        await until(
          async () => (await liveTool())?.output?.includes(marker) === true,
        );
        await instance.durable.view(cid);
      }
      expect(attempts).toBe(1);
      writeFileSync(gates[2]!, "go");
      await continuation.started;
      const finished = await instance.durable.view(cid);
      expect(
        (finished.blocks as any[]).some((block) =>
          block.files?.some((file: any) => file.name === "nested-last.txt"),
        ),
      ).toBeTrue();
      expect(attempts).toBe(2);
    } finally {
      unlinkSync(invalid);
      for (const gate of gates) writeFileSync(gate, "go");
    }
    await until(
      async () => (await instance.durable.view(cid)).files_pending === false,
      20_000,
    );
    const completedAttempts = attempts;
    for (let i = 0; i < 3; i++) await instance.durable.view(cid);
    expect(attempts).toBe(completedAttempts);
    const views = host.views;
    const page = views.page;
    let sampled!: () => void;
    let unblock!: () => void;
    const sampledPage = new Promise<void>((resolve) => (sampled = resolve));
    const blockedPage = new Promise<void>((resolve) => (unblock = resolve));
    views.page = async (...args: any[]) => {
      const result = await page.apply(views, args);
      sampled();
      await blockedPage;
      return result;
    };
    try {
      const inFlight = instance.durable.view(cid);
      await sampledPage;
      expect(instance.durable.metadata(cid).status).toBe("running");
      continuation.release();
      await opened.conversation.waitForIdle(BACKGROUND_CONTEXT);
      const settled = instance.durable.metadata(cid);
      expect(settled.status).toBe("idle");
      unblock();
      const result = await inFlight;
      expect(result.turn_status).toBe("idle");
      expect(
        (result.run_state_clock as [string, number])[1],
      ).toBeGreaterThanOrEqual(settled.run_state_clock[1]);
    } finally {
      unblock();
      views.page = page;
    }
  } finally {
    continuation.release();
    host.publishedFiles = scan;
  }
});

test("cancelling native Artifact deletion before the storage lease leaves it published", async () => {
  const { env } = world();
  const instance = await build(env);
  await ready(instance);
  const owner = String((await instance.create.create({ title: "Owner" })).id);
  const created = await artifacts.create(instance.artifacts, {
    owner,
    title: "Keep this document",
  });
  const id = String(created.id);
  const path = join(String(created.repo_path), "index.md");
  await Bun.write(path, "# Keep this document\n");
  await artifacts.publish(instance.artifacts, owner, id);

  const controller = new AbortController();
  let deletion!: Promise<{ complete: boolean }>;
  await instance.lease.guardAsync(
    "hold_before_artifact_delete",
    owner,
    async () => {
      deletion = instance.durable.deps.removeArtifact!(
        id,
        owner,
        controller.signal,
      );
      controller.abort();
    },
  );
  await expect(deletion).rejects.toThrow("artifact deletion cancelled");
  expect(
    await artifacts.hasDeletionReceipt(instance.artifacts, owner, id),
  ).toBe(false);
  expect(await Bun.file(path).text()).toBe("# Keep this document\n");
  expect(await artifacts.resolveOwner(instance.artifacts, id)).toBe(owner);
});
