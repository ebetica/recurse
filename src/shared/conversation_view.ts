// The thread window the server serves from /view and the focused event
// stream: one row type and one page type for every producer.

type Json = Record<string, unknown>;

export type ToolStat = Record<string, number | string>;

interface ToolTiming {
  total_ms?: number;
  safety_ms?: number;
  command_ms?: number;
}

export interface ModelResponse {
  model?: string;
  provider?: string;
  responseModel?: string;
  thinkingLevel?: string;
  providerThinkingLevel?: string;
  inputTokens?: number;
  outputTokens?: number;
  timestamp?: number;
}

export interface ViewRow {
  id: string;
  artifact_id?: string;
  order: number;
  offset: number;
  kind: string;
  role: string;
  text: string;
  text_is_authored?: true;
  text_from?: number;
  text_hash?: number;
  thinking_title?: string;
  thinking_key?: string;
  has_thinking?: true;
  thinking_elapsed_ms?: number;
  live_thinking?: true;
  origin: string;
  name: string | null;
  args: string;
  ran_args?: string;
  hook_env?: string;
  /** No longer sent; the API list keeps it. */
  mcp_sign_ins?: string[];
  result: string | null;
  tool_output_tail?: string;
  tool_started_at_ms?: number;
  tool_elapsed_ms?: number;
  result_truncated: boolean;
  live: boolean;
  usage: Json | null;
  meta: Json | null;
  safety_usage: Json | null;
  timing?: ToolTiming;
  model_response?: ModelResponse;
  model_time_ms?: number;
  error: string | null;
  error_detail: string | null;
  stop_reason: string | null;
  running: boolean;
  input: string | null;
  sender: string | null;
  sender_name: string | null;
  stat: ToolStat | null;
  attachment: Json | null;
  pr_links: unknown[];
  calls?: readonly Json[];
  files?: readonly Json[];
}

export interface OpenQuestion {
  id: string;
  question: string;
  detail?: string;
  /** Why the agent asks, in its own words. */
  reason?: string;
  /** The MCP server this asks to sign in to; guests don't get the question. */
  signInTo?: string;
  answers: string[];
}

export interface ViewEnvelope {
  generation?: number;
  turn_status?: string;
  retry_notice?: string | null;
  active_run?: string | null;
  active_run_start?: number | null;
  run_state_clock?: [string, number];
  running_hooks?: { label: string; at: number }[];
  questions?: OpenQuestion[];
  pending?: Json[];
  /** `pending` lists every waiting message; older servers omit inbox rows. */
  pending_complete?: boolean;
  pending_actions?: string[];
  files_pending?: boolean;
  latest_thinking?: {
    run_start: number | null;
    row: Json | null;
    recovering?: true;
  };
}

export interface ViewPage extends ViewEnvelope {
  status: string;
  instance_id: string | null;
  revision: number;
  session?: string;
  blocks: ViewRow[];
  older: boolean;
  newer: boolean;
  removed?: readonly string[];
  reset?: boolean;
}
