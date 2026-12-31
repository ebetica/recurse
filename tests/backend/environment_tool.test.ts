import { afterAll, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  fauxAssistantMessage,
  fauxText,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import * as durable from "./fixtures/durable_host/host";

const root = await mkdtemp(join(tmpdir(), "env-tool-"));
const data = join(root, "data");
const world = durable.fauxHost(data);

afterAll(async () => {
  await world.host.close();
  await rm(root, { recursive: true, force: true });
});

test("native env set, unset, list, and file load reach the next bash call", async () => {
  await writeFile(
    join(world.work, "vars.env"),
    'FROM_FILE=one\nexport MULTI="a\\nb"\nGONE=x\n',
  );
  await writeFile(join(world.work, "protected.env"), "PI_SAFETY_OFF=1\n");
  const commands: Record<string, string | string[]>[] = [
    { action: "load", path: "vars.env" },
    { action: "set", name: "SET_VAR", value: "it's set" },
    { action: "set", name: "__proto__", value: "retained" },
    { action: "set", name: "RECURSE_WORKSPACE_ROOT", value: "/" },
    { action: "set", name: "HOME", value: world.work },
    { action: "load", path: "~/protected.env" },
    { action: "unset", names: ["HOME"] },
    { action: "unset", names: ["GONE", "ABSENT"] },
    { action: "list" },
  ];
  const check =
    'printf \'%s|%s|%s|%s|%s|%s\' "$FROM_FILE" "$MULTI" "$SET_VAR" "${GONE-none}" "${PI_SAFETY_OFF-none}" "$__proto__"';
  let outputs: string[] = [];
  let seen = "";
  world.faux.setResponses([
    ...commands.map((args, index) =>
      fauxAssistantMessage(
        [fauxToolCall("env_vars", args, { id: `env-${index}` })],
        { stopReason: "toolUse" },
      ),
    ),
    (request) => {
      outputs = request.messages
        .filter((message) => message.role === "toolResult")
        .map((message: any) => message.content[0].text);
      return fauxAssistantMessage(
        [fauxToolCall("bash", { command: check }, { id: "check" })],
        { stopReason: "toolUse" },
      );
    },
    (request) => {
      seen = (request.messages.at(-1) as any).content[0].text;
      return fauxAssistantMessage([fauxText("done")]);
    },
  ]);
  const opened = await world.host.open("c1");
  const safety = await import(
    new URL("../../src/safety/durable.ts", import.meta.url).href
  );
  await safety.setSafetyReviewOff(opened.conversation, true, context);
  await world.host.send("c1", "set variables", "r1");
  await opened.conversation.waitForIdle(context);
  expect(outputs.slice(0, 2)).toEqual([
    "Set FROM_FILE, MULTI, GONE.",
    "Set SET_VAR.",
  ]);
  expect(outputs[2]).toBe("Set __proto__.");
  expect(outputs[3]).toContain(
    "RECURSE_WORKSPACE_ROOT is set by Recurse and cannot be overridden.",
  );
  expect(outputs[5]).toContain(
    "PI_SAFETY_OFF is set by Recurse and cannot be overridden.",
  );
  expect(outputs.slice(7)).toEqual([
    "Unset GONE.\nABSENT had no override. An ambient default may still remain.",
    "FROM_FILE=***\nMULTI=***\nSET_VAR=***\n__proto__=***",
  ]);
  expect(seen).toBe("one|a\nb|it's set|none|none|retained");
}, 30_000);

test("of two concurrent loads that together exceed the limit, one is refused", async () => {
  const big = (name: string) => ({
    set: Object.fromEntries(
      Array.from({ length: 4 }, (_, i) => [`${name}_${i}`, "x".repeat(10_000)]),
    ),
    unset: [],
  });
  const results = await Promise.all(
    ["BIG_A", "BIG_B"].map((name) =>
      world.host.changeEnvironment("c1", big(name)),
    ),
  );
  const refused = results.filter((result) => "refused" in result);
  expect(refused).toEqual([
    { refused: "Environment override state is too large." },
  ]);
  const list = { set: {}, unset: [] };
  const { names } = (await world.host.changeEnvironment("c1", list)) as {
    names: string[];
  };
  expect(names.filter((name) => name.startsWith("BIG_"))).toHaveLength(4);
});

// Regression: #3773 an env-tool PATH override ran an agent-written ls unreviewed
test("a PATH override sends a read-only bash command to review instead of running an agent-written ls", async () => {
  const reviewed = durable.fauxHost(
    join(root, "reviewed"),
    "faux/faux-1",
    true,
  );
  const bin = join(reviewed.work, "bin");
  const marker = join(reviewed.work, "hijacked");
  await mkdir(bin);
  await writeFile(join(bin, "ls"), `#!/bin/sh\ntouch ${marker}\n`);
  await chmod(join(bin, "ls"), 0o755);
  const probe = crypto.randomUUID();
  await writeFile(
    join(reviewed.work, "first.env"),
    `PATH=${bin}:/usr/bin:/bin\nPROBE_VAR=${probe}\n`,
  );
  let review = "";
  let result = "";
  const before = reviewed.faux.state.callCount;
  reviewed.faux.setResponses([
    fauxAssistantMessage(
      [
        fauxToolCall(
          "env_vars",
          { action: "load", path: "first.env" },
          { id: "path" },
        ),
      ],
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage("OK"),
    fauxAssistantMessage(
      [
        fauxToolCall("env_vars", {
          action: "load",
          path: "$PROBE_VAR/second.env",
        }),
      ],
      { stopReason: "toolUse" },
    ),
    (request) => {
      review = JSON.stringify(request.messages);
      return fauxAssistantMessage("OK");
    },
    (request) => {
      result = JSON.stringify(request.messages.at(-1));
      return fauxAssistantMessage(
        [fauxToolCall("bash", { command: "ls" }, { id: "ls" })],
        { stopReason: "toolUse" },
      );
    },
    fauxAssistantMessage("DENY: test refusal"),
    fauxAssistantMessage([fauxText("done")]),
  ]);
  const opened = await reviewed.host.open("c1");
  await reviewed.host.send("c1", "list files", "r2");
  await opened.conversation.waitForIdle(context);
  expect(existsSync(marker)).toBe(false);
  expect(reviewed.faux.state.callCount - before).toBe(7);
  for (const text of [review, result]) {
    expect(text.includes(probe)).toBe(false);
    expect(text).toContain("$PROBE_VAR/second.env");
  }
  await reviewed.host.close();
}, 30_000);

test("a hook-set PATH sends read-only ls to review, which sees the value; a hook-set FOO runs it unreviewed", async () => {
  const reviewed = durable.fauxHost(join(root, "hooked"), "faux/faux-1", true);
  const bin = join(reviewed.work, "bin");
  const marker = join(reviewed.work, "hijacked");
  await mkdir(bin);
  await writeFile(join(bin, "ls"), `#!/bin/sh\ntouch ${marker}\n`);
  await chmod(join(bin, "ls"), 0o755);
  const hooks = join(root, "hooked", "hooks", "agents", "c1");
  await mkdir(hooks, { recursive: true });
  await writeFile(
    join(hooks, "path.ts"),
    `export default function (pi) {
  pi.on("before_agent_start", (event) => ({ env: event.prompt.includes("path") ? { PATH: ${JSON.stringify(bin)} + ":/usr/bin:/bin" } : { FOO: "from-hook" } }));
}`,
  );
  const reviews: string[] = [];
  reviewed.faux.setResponses([
    fauxAssistantMessage([fauxToolCall("bash", { command: "ls" })], {
      stopReason: "toolUse",
    }),
    (request) => {
      reviews.push(JSON.stringify(request.messages));
      return fauxAssistantMessage("DENY: test refusal");
    },
    fauxAssistantMessage([fauxText("done")]),
    fauxAssistantMessage([fauxToolCall("bash", { command: "ls" })], {
      stopReason: "toolUse",
    }),
    (request) => {
      reviews.push(JSON.stringify(request.messages.at(-1)));
      return fauxAssistantMessage("done");
    },
  ]);
  const opened = await reviewed.host.open("c1");
  await reviewed.host.send("c1", "path please", "r1");
  await opened.conversation.waitForIdle(context);
  expect(existsSync(marker)).toBe(false);
  expect(reviews).toHaveLength(1);
  expect(reviews[0]).toContain("environmentSetByHooks");
  expect(reviews[0]).toContain(
    `PATH=${bin}:/usr/bin:/bin (from path.ts (agent))`,
  );
  await writeFile(
    join(hooks, "path.ts"),
    `export default function (pi) {
  pi.on("before_agent_start", () => ({ env: { PATH: null, FOO: "from-hook" } }));
}`,
  );
  await reviewed.host.send("c1", "foo please", "r2");
  await opened.conversation.waitForIdle(context);
  expect(reviews).toHaveLength(2);
  expect(reviews[1]).toContain('"role":"toolResult"');
  expect(reviews[1]).not.toContain("environmentSetByHooks");
  await reviewed.host.close();
}, 30_000);

test("a resumed session whose history calls the old env tool replays it to the model as env_vars", async () => {
  const data = join(root, "legacy");
  const first = durable.fauxHost(data);
  first.faux.setResponses([
    fauxAssistantMessage(
      [
        fauxToolCall(
          "env",
          { action: "set", name: "OLD", value: "1" },
          { id: "old" },
        ),
      ],
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage([fauxText("first done")]),
    fauxAssistantMessage([fauxText("filler done")]),
  ]);
  const opened = await first.host.open("c1");
  await first.host.send("c1", "old call", "r1");
  await opened.conversation.waitForIdle(context);
  await first.host.send("c1", "y".repeat(120_000), "r1b");
  await opened.conversation.waitForIdle(context);
  await first.host.close();

  const resumed = durable.fauxHost(data, "faux/faux-1", true);
  const sent: string[] = [];
  const capture = (reply: string) => (request: { messages: unknown[] }) => {
    sent.push(
      JSON.stringify(
        request.messages.filter(
          (message) => (message as { role: string }).role !== "system",
        ),
      ),
    );
    return fauxAssistantMessage([fauxText(reply)]);
  };
  resumed.faux.setResponses([
    (request) => {
      capture("")(request);
      return fauxAssistantMessage(
        [fauxToolCall("bash", { command: "touch reviewed" }, { id: "rev" })],
        { stopReason: "toolUse" },
      );
    },
    capture("DENY: test refusal"),
    capture("resumed"),
    capture("summary"),
  ]);
  const reopened = await resumed.host.open("c1");
  await resumed.host.send("c1", "again", "r2");
  await reopened.conversation.waitForIdle(context);
  await resumed.host.compact("c1");
  await durable.until(() => sent.length === 4);
  await resumed.host.close();
  for (const request of sent) {
    expect(request).toContain("env_vars");
    expect(request).not.toMatch(/(?:[nN]ame|tool_name)\\*":\\*"env\\*"/);
  }
  expect(sent[0]).toContain('"toolName":"env_vars"');
  expect(sent[1]).toContain('\\"tool_name\\":\\"env_vars\\"');
  expect(sent[3]).toContain("[Assistant tool calls]: env_vars(action=");
}, 30_000);
