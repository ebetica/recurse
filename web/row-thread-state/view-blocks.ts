// Immutable ConversationView rows and bounded windows served by /view.
import type { LiveActivityRow } from "../thread-render/tool_activity.js";
import type { CodemodeCall } from "../thread-render/turn-view.js";
import type {
  AgentAttachment,
  ModelResponse,
  ToolStat,
  TurnUsage,
  TurnSummary,
} from "../types.js";

export interface ViewBlock {
  id: string;
  order?: number;
  offset?: number;
  kind: string;
  role: string;
  text: string;
  /** The server already separated user text from delivery framing. */
  text_is_authored?: true;
  /** On a text-delta page: `text` follows this many held characters. */
  text_from?: number;
  /** With `text_from`: hash of the held text it follows (`textHash`). */
  text_hash?: number;
  thinking_title?: string | null;
  thinking_key?: string;
  has_thinking?: boolean;
  thinking_elapsed_ms?: number;
  live_thinking?: boolean;
  origin: string;
  name: string | null;
  args: string;
  result: string | null;
  result_truncated: boolean;
  live: boolean;
  error?: string | null;
  error_detail?: string | null;
  stop_reason?: string | null;
  running?: boolean;
  tool_elapsed_ms?: number;
  tool_output_tail?: string;
  artifact_id?: string;
  input?: string | null;
  usage?: TurnUsage | UsageRow | null;
  meta?: ShellRowState | ShellNoticeState | null;
  safety_usage?: TurnSummary["safety_usage"] | null;
  timing?: {
    total_ms?: number;
    safety_ms?: number;
    command_ms?: number;
  } | null;
  model_time_ms?: number | null;
  model_response?: ModelResponse;
  sender?: string | null;
  sender_name?: string | null;
  stat?: ToolStat | null;
  attachment?: AgentAttachment | null;
  /** Files a bash call published with the publish CLI. */
  files?: AgentAttachment[];
  pr_links?: TurnSummary["pr_links"];
  calls?: CodemodeCall[] | null;
  /** The arguments that ran, when a hook changed them. */
  ran_args?: string;
  /** The env changes `tool_result` hooks made, one `NAME=value` line each. */
  hook_env?: string;
}

export interface ViewPage {
  status: string;
  instance_id: string;
  revision: number;
  // Session rotates on Clear/reseed, not view rebuild or compaction.
  session?: string;
  retry_notice?: string | null;
  turn_status?: string;
  active_run?: string | null;
  active_run_start?: number | null;
  running_hooks?: { label: string; at: number }[];
  run_state_clock?: [string, number];
  latest_thinking?: {
    run_start: number | null;
    row: LiveActivityRow | null;
    recovering?: boolean;
  };
  blocks: unknown;
  older?: boolean;
  newer?: boolean;
  removed?: string[];
  reset?: boolean;
}

interface UsageRow {
  tokens: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
  };
  cost: { total: number };
  model?: string;
  partial: boolean;
  stopReason: string;
  at: number;
  costScope?: string;
  costSource?: "authoritative" | "unknown";
  costScopePartial?: boolean;
  // Steered-segment baseline makes cost an additive delta, not replacement.
  costScopeBase?: number;
}

interface ShellRowState {
  shellId: string;
  command: string;
  pid: number | null;
  pgid: number | null;
  logPath: string;
  startedAt: number;
}

interface ShellNoticeState {
  body: string;
}
