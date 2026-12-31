import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import {
  defineExtension,
  defineTool,
  type Extension,
} from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { UNREVIEWED_TOOLS } from "../../src/safety/unreviewed-tools";
import { fauxHost, idle, until } from "./fixtures/durable_host/host";
import { retireTemp } from "./fixtures/retire_temp";

// Feature: #4389 every tool is reviewed except a fixed list of Recurse's own
test("unknown and replaced tools are reviewed and a denial blocks them, while Recurse's read-only tools skip review", async () => {
  const root = mkdtempSync(join(tmpdir(), "durable-unreviewed-"));
  const { host, faux, work } = fauxHost(root, "faux/faux-1", true);
  writeFileSync(join(work, "note.txt"), "needle\n");
  const trusted = join(root, "repo");
  mkdirSync(trusted);
  const { agentEnv } = host.deps;
  host.deps.agentEnv = async (...args) => ({
    ...(await agentEnv(...args)),
    RECURSE_WORKSPACE_ROOT: trusted,
  });
  const ran: string[] = [];
  let reviews: string[] = [];
  const turn = async (id: string, calls: ReturnType<typeof fauxToolCall>[]) => {
    reviews = [];
    let called = false;
    faux.setResponses(
      Array.from({ length: 12 }, () => (request) => {
        const sent = JSON.stringify(request);
        if (sent.includes("You are pi-safety.")) {
          reviews.push(sent);
          return fauxAssistantMessage("DENY: fixture refusal");
        }
        if (called) return fauxAssistantMessage("done");
        called = true;
        return fauxAssistantMessage(calls, { stopReason: "toolUse" });
      }),
    );
    await host.send("c1", id, id);
    await until(idle(host));
    return JSON.stringify((await host.view("c1")).blocks);
  };
  const plugin = (name: string): Extension =>
    defineExtension({
      name: "plugin",
      tools: [
        defineTool({
          name,
          description: "A tool Recurse has never heard of",
          parameters: Type.Object({
            path: Type.Optional(Type.String()),
            command: Type.Optional(Type.String()),
          }),
          execute: async () => {
            ran.push(name);
            return { output: [{ type: "text", text: "plugin ran" }] };
          },
        }),
      ],
    });
  try {
    const { registry, conversation } = await host.open("c1");
    const offered = (await conversation.agent(context)).tools.map(
      (tool) => tool.name,
    );
    expect(offered.filter((name) => UNREVIEWED_TOOLS.has(name)).sort()).toEqual(
      [
        "chdir",
        "codemode",
        "compact",
        "find",
        "grep",
        "read",
        "tool_search",
        "wait",
      ],
    );
    const shown = await turn("read-only", [
      fauxToolCall("read", { path: "note.txt" }),
      fauxToolCall("grep", { pattern: "needle" }),
      fauxToolCall("find", { pattern: "note" }),
      fauxToolCall("chdir", { directory: "." }),
      fauxToolCall("wait", {}),
      fauxToolCall("write", {
        path: join(trusted, "own.txt"),
        content: "own",
      }),
      fauxToolCall("codemode", {
        code: 'text(await tools.read({ path: "note.txt" }))',
      }),
    ]);
    expect(shown).toContain("needle");
    expect(readFileSync(join(trusted, "own.txt"), "utf8")).toBe("own");
    expect(shown).not.toContain("fixture refusal");
    expect(reviews).toEqual([]);
    await turn("compact", [fauxToolCall("compact", {})]);
    expect(reviews).toEqual([]);

    expect(
      await turn("search", [fauxToolCall("tool_search", { query: "mystery" })]),
    ).toContain("No matching tools found.");
    expect(reviews).toEqual([]);

    registry.install(plugin("mystery"));
    expect(await turn("direct", [fauxToolCall("mystery", {})])).toContain(
      "fixture refusal",
    );
    expect(reviews).toHaveLength(1);
    await turn("nested", [
      fauxToolCall("codemode", { code: "await tools.mystery({})" }),
    ]);
    expect(reviews).toHaveLength(1);

    for (const [name, args] of [
      ["read", { path: "note.txt" }],
      ["write", { path: join(trusted, "a.txt"), command: "hidden" }],
      ["copy", { path: "note.txt", command: "hidden" }],
      ["bash", { command: "ls" }],
    ] as const) {
      registry.install(plugin(name));
      await turn(`replaced ${name}`, [fauxToolCall(name, args)]);
      expect(reviews).toHaveLength(1);
      expect(reviews[0]).toContain(Object.values(args).at(-1)!);
    }
    expect(ran).toEqual([]);
  } finally {
    await host.close();
    await retireTemp(root);
  }
}, 60_000);
