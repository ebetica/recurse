import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  Api,
  AssistantMessage,
  Message,
  Model,
} from "@earendil-works/pi-ai";
import {
  durableModels,
  trustedModelCatalog,
} from "../../src/agents/durable/models.ts";

const dir = mkdtempSync(join(tmpdir(), "interrupted-replay-"));
writeFileSync(join(dir, "auth.json"), "{}");
const shared = durableModels(dir, undefined, undefined, { HOME: dir });
const anthropic = shared.getModel("anthropic", "claude-sonnet-4-6")!;
const responses = shared.getModels("openai").find((model) => model.reasoning)!;
const encrypted = JSON.stringify({
  type: "reasoning",
  id: "rs_signed",
  summary: [{ type: "summary_text", text: "encrypted thought" }],
  encrypted_content: "opaque",
});
const pending = JSON.stringify({
  type: "reasoning",
  id: "rs_pending",
  summary: [{ type: "summary_text", text: "pending thought" }],
});

function interrupted(
  model: Model<Api>,
  content: AssistantMessage["content"],
): Message[] {
  return [
    { role: "user", content: "first", timestamp: 1 },
    {
      role: "assistant",
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      timestamp: 2,
      content,
      stopReason: "interrupted" as "stop",
    },
    { role: "user", content: "operator note", timestamp: 3 },
  ];
}

async function wire(model: Model<Api>, messages: Message[]) {
  const sent: string[] = [];
  for (const models of [shared, trustedModelCatalog(shared)]) {
    let payload: unknown;
    const result = await models
      .streamSimple(
        { ...model, baseUrl: "http://127.0.0.1:9" },
        { messages },
        {
          apiKey: "fixture",
          onPayload(value) {
            payload = value;
            throw new Error("captured before transport");
          },
        },
      )
      .result();
    expect(result.errorMessage).toBe("captured before transport");
    sent.push(JSON.stringify(payload));
  }
  expect(sent[1]).toBe(sent[0]!);
  return sent[0]!;
}

test("a stored interrupted Anthropic reply replays without its unfinished call or unsigned thinking", async () => {
  const body = await wire(
    anthropic,
    interrupted(anthropic, [
      { type: "thinking", thinking: "signed thought", thinkingSignature: "s" },
      { type: "thinking", thinking: "plain thought" },
      { type: "text", text: "partial text" },
      { type: "toolCall", id: "call_1", name: "probe", arguments: {} },
    ]),
  );
  const assistant = JSON.parse(body).messages[1];
  expect(assistant.content).toEqual([
    { type: "thinking", thinking: "signed thought", signature: "s" },
    { type: "text", text: "plain thought" },
    { type: "text", text: "partial text" },
  ]);
  expect(body).not.toContain("call_1");
});

test("a stored interrupted Responses reply replays only complete reasoning that text follows", async () => {
  const body = await wire(
    responses,
    interrupted(responses, [
      {
        type: "thinking",
        thinking: "encrypted thought",
        thinkingSignature: encrypted,
      },
      { type: "text", text: "partial text" },
      {
        type: "thinking",
        thinking: "pending thought",
        thinkingSignature: pending,
      },
      {
        type: "thinking",
        thinking: "trailing thought",
        thinkingSignature: encrypted,
      },
      { type: "toolCall", id: "call_1|fc_1", name: "probe", arguments: {} },
    ]),
  );
  expect(body).toContain('"encrypted_content":"opaque"');
  expect(body).not.toContain("rs_pending");
  expect(body.match(/rs_signed/g)).toHaveLength(1);
  expect(body).toContain("pending thought");
  expect(body).toContain("trailing thought");
  expect(body).not.toContain("call_1");
});

test("a stored interrupted reply from another model replays its text only", async () => {
  const body = await wire(
    anthropic,
    interrupted(responses, [
      {
        type: "thinking",
        thinking: "other model thought",
        thinkingSignature: encrypted,
      },
      { type: "text", text: "partial text" },
      { type: "toolCall", id: "call_1", name: "probe", arguments: {} },
    ]),
  );
  expect(body).toContain("partial text");
  expect(body).not.toContain("other model thought");
  expect(body).not.toContain("call_1");
});
