// Immutable ConversationView rows and bounded windows served by /view.
import type {
  ViewPage as SharedViewPage,
  ViewRow,
} from "../../src/shared/conversation_view.js";
import type { LiveActivityRow } from "../thread-render/tool_activity.js";
import type { CodemodeCall } from "../thread-render/turn-view.js";
import type {
  AgentAttachment,
  ModelResponse,
  ToolStat,
  TurnUsage,
  TurnSummary,
} from "../types.js";

export interface ViewBlock extends Omit<
  ViewRow,
  | "usage"
  | "meta"
  | "safety_usage"
  | "model_response"
  | "stat"
  | "attachment"
  | "files"
  | "pr_links"
  | "calls"
> {
  usage?: TurnUsage | UsageRow | null;
  meta?: ShellRowState | ShellNoticeState | null;
  safety_usage?: TurnSummary["safety_usage"] | null;
  model_response?: ModelResponse;
  stat?: ToolStat | null;
  attachment?: AgentAttachment | null;
  files?: AgentAttachment[];
  pr_links?: TurnSummary["pr_links"];
  calls?: CodemodeCall[] | null;
}

export interface ViewPage extends Omit<
  SharedViewPage,
  "blocks" | "latest_thinking"
> {
  blocks: ViewBlock[];
  latest_thinking?: {
    run_start: number | null;
    row: LiveActivityRow | null;
    recovering?: boolean;
  };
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
