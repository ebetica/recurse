import { describe, expect, test } from "bun:test";
import { stripInternalNoticeLines } from "../../web/thread-render/turn-view";

const REMINDER = [
  "Background shells still running (2):",
  "- abc123 (running, 4m12s) npm run dev",
  "- def456 (stopping, 30s) python server.py",
  "… and 1 more",
].join("\n");

const REAP_SPLIT = [
  "[recurse-origin-quoted: agent]",
  '[Subagent "review-pr666" (id abc123def456) was deleted.]',
].join("\n");

const REAP_SINGLE =
  "[recurse-origin-quoted: agent]" +
  ' [Subagent "review-pr666" (id abc123def456) was deleted.]';

describe("internal notice filter", () => {
  // test-check-allow: T9 Recorded screenshot reminder/reap envelopes.
  test("strips marker lines but keeps operator prose in mixed rows", () => {
    expect(stripInternalNoticeLines(`please continue\n${REMINDER}`)).toBe(
      "please continue",
    );
    expect(stripInternalNoticeLines(`${REAP_SPLIT}\nrun the tests next`)).toBe(
      "run the tests next",
    );
    expect(stripInternalNoticeLines(REAP_SINGLE)).toBe("");
    expect(stripInternalNoticeLines(REMINDER)).toBe("");
  });
});
