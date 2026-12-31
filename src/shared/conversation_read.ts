// The conversation controls GET /api/conversations/{cid} serves: the stored
// record without private keys, overlaid with live run, queue and safety
// state and the focused agent's background shells. Message content lives in
// the thread window (conversation_view.ts).

import type { OpenQuestion } from "./conversation_view";

type Json = Record<string, unknown>;

export interface ConversationRead {
  id: string;
  github_repo_url: string | null;
  title?: string;
  parent?: string | null;
  muted: boolean;
  taken_over?: boolean;
  // The name for taken_over on a backend older than the rename.
  pinned: boolean;
  // Desired review-off state, applies next turn.
  safety_off: boolean;
  // Effective launched review-off state for this in-flight turn.
  safety_off_active: boolean;
  safety_plugin_off?: boolean;
  // Revision of the newest safety request; a larger one is newer.
  safety_rev?: number | null;
  safety_unavailable?: string | null;
  status: string;
  // Restart-interrupted; active parked work may resume automatically.
  restart_parked: boolean;
  msg_count: number;
  // Persisted reasoning effort for the next turn.
  effort?: string;
  // Instance ladder level, matching stored model and effort.
  level?: number | null;
  // Composer selection to apply when the next user message is admitted.
  pending_model?: Json | null;
  // Unaccepted provider prompt's start time for visible cold-start status.
  provider_starting?: number | null;
  // Unaccepted prompt reused warm core or spawned cold; legacy rows omit it.
  core_reused?: boolean | null;
  pending?: Json[];
  model?: string | null;
  latest_context_usage?: Json | null;
  context_usage_estimate?: Json | null;
  backend?: string | null;
  description?: string | null;
  shells: Json;
  // "compact"/"clear" requested but not applied yet.
  pending_actions: string[];
  // Legacy clear reconciliation epoch.
  thread_generation?: string;
  // Active physical JSONL generation; advances on compact.
  message_log_generation: number;
  active_run: string | null;
  active_run_start?: number | null;
  running_hooks?: { label: string; at: number }[];
  questions?: OpenQuestion[];
  retry_notice?: string | null;
}
