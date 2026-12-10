// The thread inspectors' replies: lifetime token usage, a reply's full
// thinking text, and the model input or reply of one turn.

import type { ModelResponse } from "./conversation_view";

export type TokenCounts = Record<
  "input" | "output" | "cache_read" | "cache_write",
  number
>;

export interface TokenUsage {
  own: TokenCounts;
  live_subagents: TokenCounts;
  deleted_subagents: TokenCounts;
  total: TokenCounts;
  since: number | null;
}

export interface ThinkingText {
  text: string | null;
  live?: boolean;
}

export interface TurnPrompt {
  driving: string;
  message: string;
  system: string;
  role: "user" | "assistant";
  steering: boolean;
  empty: boolean;
  input_source?: "stored";
  usage?: Record<string, unknown> | null;
  model_response?: ModelResponse;
}
