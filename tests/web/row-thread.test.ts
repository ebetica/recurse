import { describe, expect, test } from "bun:test";
import { stampMessage } from "../../src/agents/runtime/prompt_stamp";
import { rowsToTurns } from "../../web/row-thread-state/row-thread";
import type { ViewBlock } from "../../web/row-thread-state/view-blocks";
import warming from "./fixtures/row-thread/cache-warm.json";
import thinkingRows from "../mobile_browser/fixtures/activity-thinking.json";

const row = (over: Partial<ViewBlock> & { id: string }): ViewBlock => ({
  kind: "text",
  role: "user",
  text: "hello",
  origin: "operator",
  name: null,
  args: "",
  result: null,
  result_truncated: false,
  live: false,
  order: 0,
  offset: 0,
  error: null,
  error_detail: null,
  stop_reason: null,
  running: false,
  input: null,
  sender: null,
  sender_name: null,
  ...over,
});

describe("rowsToTurns", () => {
  test("recorded tool-only GPT requests collate without losing request metadata", () => {
    const [turn] = rowsToTurns(
      thinkingRows.map((entry) =>
        row(entry as Partial<ViewBlock> & { id: string }),
      ),
    );
    const warmed = rowsToTurns(warming.rows as unknown as ViewBlock[])[0]!
      .summary!.usage!;
    const warm = warming.rows.find((entry) => entry.role === "usage")!.usage!;
    expect(warmed.cacheRead).toBe(
      warming.priorUsage.cacheRead +
        (warm as { tokens: { cacheRead: number } }).tokens.cacheRead,
    );
    expect(warmed.replies).toBe(warming.priorUsage.replies);
    expect(warmed.calls).toBe(warming.priorUsage.calls + 1);
    expect(turn?.segments).toHaveLength(1);
    const tools = turn?.segments[0]?.tools ?? [];
    expect(tools.map((tool) => tool.name)).toEqual([
      "wait",
      "wait",
      "read",
      "grep",
      "edit",
    ]);
    expect(tools.map((tool) => tool.model_time_ms)).toEqual([
      5518, 6487, 7077, 7405, 10488,
    ]);
    expect(tools.map((tool) => tool.thinking)).toEqual([
      "Planning the sample task",
      undefined,
      undefined,
      "Checking the sample output",
      undefined,
    ]);
  });
});

test("a side question shows without its stamp", () => {
  const text = stampMessage(
    { content: "what is x?", origin: "operator" },
    "side",
    true,
  );
  expect(text).toContain("[recurse-side-question: ");
  const [turn] = rowsToTurns([row({ id: "1", text })]);
  expect(turn?.segments[0]?.user[0]?.content).toBe("what is x?");
});
