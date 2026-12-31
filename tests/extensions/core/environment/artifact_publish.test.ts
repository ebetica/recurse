import { afterEach, expect, test } from "bun:test";
import {
  cpSync,
  readFileSync,
  rmSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  fauxAssistantMessage,
  fauxToolCall,
  type FauxResponseFactory,
} from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT, withCancel } from "@earendil-works/chord/context";
import { LiveDoc } from "@earendil-works/pi-durable";
import { publishedFiles } from "../../../../src/agents/runtime/attachments/published";
import * as artifacts from "../../../../src/extensions/plugins/artifacts";
import {
  addComment,
  listComments,
} from "../../../../src/extensions/plugins/artifacts/artifacts/index";
import { held, until } from "../../../backend/fixtures/durable_host/host";
import { conversationEvents } from "../../../../src/web/conversation_events";
import {
  build,
  buildFaux,
  ready,
  repositories,
  reviewOff,
  world,
  closeInstances,
} from "../../../backend/fixtures/instance/world";

afterEach(closeInstances);

// Feature: #4512 Agents start threads on unique passages of published Docs.
test("agent quotes match the published page, not Markdown syntax or unpublished edits", async () => {
  const { instance, faux } = await buildFaux(world().env);
  await ready(instance);
  const owner = String((await instance.create.create({ title: "Editor" })).id);
  const doc = await artifacts.create(repositories(instance), {
    owner,
    title: "Plan",
  });
  const id = String(doc.id);
  const repo = String(doc.repo_path);
  writeFileSync(
    join(repo, "index.md"),
    "# **Travel** plan\n\n[Schedule](dates.md)\n\n# Alpha\n\nBeta\n\nThe AlphaBeta release\n\n| City | State |\n| --- | --- |\n| New | York |\n\nNewYork\n\nSee this[^foo]\n\n[^foo]: Details",
  );
  writeFileSync(
    join(repo, "dates.md"),
    "- [Travel](https://example.org) **dates**\n- Next week\n- Next month\n\n```\nGamma\n```\n\nDelta\n\nThe GammaDelta release\n\n```\nfoo\n```\n\nbar\n\nWeek end and Weekend",
  );
  const { version } = await artifacts.publish(
    repositories(instance),
    owner,
    id,
  );
  writeFileSync(join(repo, "dates.md"), "Unpublished");
  let result = "";
  const code = `
for (const quote of ["Travel plan", "Travel  dates", "Travel", "Next", "AlphaBeta", "NewYork", "GammaDelta", "foo bar", "Weekend", "See this1", "Details", "Travel planScheduleAlphaBetaThe AlphaBeta releaseCityStateNewYorkNewYorkSee this11 Details", "example.org", "Unpublished", "x".repeat(2001)]) {
  text(await tools.artifact({action:"comments", id:${JSON.stringify(id)},quote,reply:"Please check"}).catch(error => error.message));
}`;
  const record: FauxResponseFactory = (request) => {
    result = JSON.stringify(request.messages.at(-1)?.content);
    return fauxAssistantMessage("Done.");
  };
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("codemode", { code }), {
      stopReason: "toolUse",
    }),
    record,
    record,
  ]);
  const opened = await reviewOff(instance, owner);
  await instance.delivery.deliver(owner, "Comment on the plan", {
    origin: "operator",
  });
  await opened.conversation.waitForIdle(BACKGROUND_CONTEXT);
  await until(() => result.includes("up to 2000 characters"));
  expect(result.match(/Give a longer quote/g)).toHaveLength(6);
  expect(result.match(/Text not found/g)).toHaveLength(3);
  const comments = await listComments(repositories(instance), owner, id, {
    id: null,
  });
  expect(comments.map(({ quote, page }) => [quote, page])).toEqual([
    ["Travel plan", undefined],
    ["Travel dates", "dates.md"],
    ["See this1", undefined],
    ["Details", undefined],
    [
      "Travel planScheduleAlphaBetaThe AlphaBeta releaseCityStateNewYorkNewYorkSee this11 Details",
      undefined,
    ],
  ]);
  expect(comments[1]).toMatchObject({
    version,
    status: "sent",
    text: "Please check",
    author: { kind: "agent", name: "Editor" },
  });
});

// Regression: #4587 Concurrent Artifact opens rewrote an already configured hook path.
test("opening an Artifact restores its hook while another Git writer holds the config lock", async () => {
  const { root } = world();
  const ctx = {
    artifactsDir: join(root, "repos"),
    trashDir: join(root, "trash"),
  };
  const owner = "another-agent";
  const created = await artifacts.create(ctx, { owner, title: "Report" });
  const git = join(String(created.repo_path), ".git");
  const hook = join(git, "hooks", "post-commit");
  const expected = readFileSync(hook, "utf8");
  unlinkSync(hook);
  writeFileSync(join(git, "config.lock"), "pending", { flag: "wx" });
  const [opened] = await Promise.all([
    artifacts.get(ctx, owner, String(created.id)),
    artifacts.migrateCommitHooks(ctx),
  ]);
  expect(opened).toEqual(created);
  expect(readFileSync(hook, "utf8")).toBe(expected);
  expect(readFileSync(join(git, "config.lock"), "utf8")).toBe("pending");
});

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
  const owner = {
    id: "operator",
    kind: "operator",
    name: "Owner",
    moderator: true,
  } as const;
  const asked = await addComment(
    artifactContext,
    "another-agent",
    String(other.id),
    owner,
    {
      version,
      quote: "Another report",
      text_range: { start: 2, end: 16 },
      text: "Name the owner",
    },
  );
  const second = await addComment(
    artifactContext,
    "another-agent",
    String(other.id),
    owner,
    { version, quote: "report", text: "Add a date" },
  );
  const stored = join(otherRepo, ".git", "recurse-comments.json");
  const saved = JSON.parse(readFileSync(stored, "utf8"));
  saved.comments.push({
    ...saved.comments[0],
    id: "0123456789abcdef",
    status: "draft",
    text: "Unsent thought",
  });
  writeFileSync(stored, JSON.stringify(saved));
  for (let index = 0; index < 100; index++)
    cpSync(
      otherRepo,
      join(artifactContext.artifactsDir, "crowd", `copy-${index}`),
      { recursive: true },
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
const lines = (await tools.artifact({action:"list",all:true})).split("\\n");
const [, more, rest] = /^(\\d+) more: list with (.+)\\.$/.exec(lines.pop());
const all = [...lines, ...(await tools.artifact({action:"list",...JSON.parse("{" + rest.replace(/(\\w+):/g, '"$1":') + "}")})).split("\\n")].map(JSON.parse);
if (more !== "2" || all.length !== 102 || new Set(all.map(row => row.id)).size !== 102) throw new Error("The rest of the Artifacts is not reachable");
if (!all.some(row => row.id === ${JSON.stringify(other.id)} && row.path.includes("/another-agent/"))) throw new Error("All Artifact listing omitted another agent");
text(all);
text(await tools.read({path:created.path+"/index.md"}));
text(await tools.write({path:created.path+"/index.md",content:"# Revised report\\n"}));
text(await tools.bash({command:'git -C "'+created.path+'" add --all && git -C "'+created.path+'" commit -m "Revise report"'}));
text(await tools.artifact({action:"rename",id:created.id,title:"Revised report"}));
const revision = () => tools.read({path:"$CHAT_DATA_DIR/artifact_repos/another-agent/.revision"});
const before = await revision();
text("renamed: " + await tools.artifact({action:"rename",id:${JSON.stringify(other.id)},title:"Shared report"}).catch(error => JSON.stringify(error.message)));
text("revisions: " + JSON.stringify([before, await revision()]));
text(await tools.env_vars({action:"set",name:"ARTIFACT_SCRIPT",value:"present"}));
text(await tools.bash({command:'printf "%s" "$ARTIFACT_SCRIPT"'}));
text(await tools.recurse_settings({action:"themes"}));
text(await tools.publish({paths:[${JSON.stringify(source)}]}));
const open = await tools.artifact({action:"comments",id:${JSON.stringify(other.id)}});
text("open: " + open);
const comment = JSON.parse(open.split("\\n")[0]).comment;
text("bad: " + await tools.artifact({action:"comments",id:${JSON.stringify(other.id)},comment:"0000000000000000",resolve:true}).catch(error => error.message));
const replied = JSON.parse(await tools.artifact({action:"comments",id:${JSON.stringify(other.id)},comment,reply:"Another agent owns it."}));
text("thread: " + await tools.artifact({action:"comments",id:${JSON.stringify(other.id)}}));
await tools.artifact({action:"comments",id:${JSON.stringify(other.id)},comment:replied.comment,resolve:true});
text("answered: " + await tools.artifact({action:"comments",id:${JSON.stringify(other.id)},comment:${JSON.stringify(second.id)},reply:"Dated it.",resolve:true}));
text("after: " + await tools.artifact({action:"comments",id:${JSON.stringify(other.id)}}));
text("all: " + await tools.artifact({action:"comments",id:${JSON.stringify(other.id)},all:true}));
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
          version,
          quote: "Another report",
          text_range: { start: 2, end: 16 },
          author: { kind: "operator", name: "Owner" },
          text: "Name the owner",
        }),
      ).slice(1, -1),
  );
  expect(result).toContain("bad: comment not found: 0000000000000000");
  expect(result).toContain(
    JSON.stringify(
      `thread: ${JSON.stringify({ comment: asked.id, status: "sent" }).slice(0, -1)}`,
    ).slice(1, -1),
  );
  expect(result).toContain(
    JSON.stringify(
      JSON.stringify({ reply_to: asked.id, author: "you" }).slice(1, -1),
    ).slice(1, -1),
  );
  expect(result).toContain("after: No open comments.");
  const output = (JSON.parse(result).content as { text?: string }[])
    .map((part) => part.text ?? "")
    .join("");
  const printed = (label: string) =>
    output
      .split(`${label}: `)[1]!
      .split("\n==>")[0]!
      .split("\n")
      .map((row) => JSON.parse(row));
  expect(printed("renamed")).toEqual([
    {
      id: other.id,
      title: "Shared report",
      path: `$CHAT_DATA_DIR/artifact_repos/another-agent/${other.id}`,
      entry: "index.md",
      link: `[Shared report](#artifact=${other.id})`,
    },
  ]);
  expect(
    (await artifacts.get(artifactContext, "another-agent", String(other.id)))
      .title,
  ).toBe("Shared report");
  const [before, after] = printed("revisions")[0];
  expect(before).toMatch(/^[0-9a-f-]{36}/);
  expect(after).toMatch(/^[0-9a-f-]{36}/);
  expect(after).not.toBe(before);
  expect(printed("answered")).toMatchObject([
    { reply_to: second.id, author: "you", text: "Dated it." },
    { comment: second.id, status: "resolved" },
  ]);
  const all = printed("all");
  expect(output).not.toContain("Unsent thought");
  expect(all.map((row) => [row.status, row.text])).toEqual([
    ["resolved", "Name the owner"],
    ["resolved", "Add a date"],
    [undefined, "Another agent owns it."],
    [undefined, "Dated it."],
  ]);
  expect(
    (
      await listComments(artifactContext, "another-agent", String(other.id), {
        id: null,
      })
    ).map(({ status, author, text_range, text, reply_to }) => [
      status,
      author,
      text_range,
      text,
      reply_to,
    ]),
  ).toEqual([
    [
      "resolved",
      { kind: "operator", name: "Owner" },
      { start: 2, end: 16 },
      "Name the owner",
      undefined,
    ],
    [
      "resolved",
      { kind: "operator", name: "Owner" },
      undefined,
      "Add a date",
      undefined,
    ],
    [
      "sent",
      { kind: "agent", name: "Native Artifact" },
      { start: 2, end: 16 },
      "Another agent owns it.",
      asked.id,
    ],
    [
      "sent",
      { kind: "agent", name: "Native Artifact" },
      undefined,
      "Dated it.",
      second.id,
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
  const publish = (path: string) =>
    fauxAssistantMessage(
      fauxToolCall("publish", { paths: [path] }, { id: "__proto__" }),
      { stopReason: "toolUse" },
    );
  faux.setResponses([
    publish(source),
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
  const next = join(root, "target", "next.txt");
  writeFileSync(next, "next publication\n");
  faux.setResponses([
    publish(next),
    fauxAssistantMessage("Published the next file."),
  ]);
  await instance.delivery.deliver(cid, "Publish the next file", {
    origin: "operator",
  });
  await opened.conversation.waitForIdle(BACKGROUND_CONTEXT);
  const publications = async (host: typeof instance, owner: boolean) =>
    (await host.durable.view(cid, { owner })).blocks
      .filter((row) => row.name === "publish")
      .map((row) => row.files);
  const rows = await publications(instance, true);
  expect(rows.map((files) => files?.map((file) => file.name))).toEqual([
    ["report.txt"],
    ["next.txt"],
  ]);
  expect(rows[0]![0]!.id).toBe(stored[0]!.id);
  const scratch = await instance.agentTemp.agentTempPath(saved);
  await instance.shutdown();
  rmSync(scratch, { recursive: true, force: true });
  const resumed = await rebuild();
  await ready(resumed);
  expect(await publications(resumed, false)).toEqual(rows);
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
  const created = await artifacts.create(repositories(instance), {
    owner,
    title: "Keep this document",
  });
  const id = String(created.id);
  const path = join(String(created.repo_path), "index.md");
  await Bun.write(path, "# Keep this document\n");
  await artifacts.publish(repositories(instance), owner, id);

  const { registry } = await instance.durable.open(owner);
  const tool = registry
    .snapshot()
    .installed()
    .flatMap((ext) => ext.tools ?? [])
    .find((tool) => tool.name === "artifact")!;
  const { context, cancel } = withCancel(BACKGROUND_CONTEXT);
  let deletion!: Promise<unknown>;
  await instance.lease.guardAsync(
    "hold_before_artifact_delete",
    owner,
    async () => {
      deletion = Promise.resolve(
        tool.execute({ action: "delete", id }, undefined!, context),
      );
      cancel();
    },
  );
  await expect(deletion).rejects.toThrow("artifact deletion cancelled");
  expect(
    await artifacts.hasDeletionReceipt(repositories(instance), owner, id),
  ).toBe(false);
  expect(await Bun.file(path).text()).toBe("# Keep this document\n");
  expect(await artifacts.resolveOwner(repositories(instance), id)).toBe(owner);
});
