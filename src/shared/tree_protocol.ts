// The sidebar tree's rows and its reply envelopes; no runtime server imports.
import type { Tags } from "./agent_metadata/tags";
import type { Agent, AgentStatus } from "./api_v1_schema/index";

interface TreePullRequest {
  number: number;
  state: string;
  checks: string | null;
  merged: boolean;
}

export interface TreeRow {
  id: string;
  parent: string | null;
  title: string;
  status: string;
  status_reason: string | null;
  error: boolean;
  model: string | null;
  effort: number | null;
  workdir: string | null;
  cwd?: string;
  machine?: string;
  branch?: string;
  prs: TreePullRequest[];
  prs_revision?: string;
  updated: number;
  operator_message_at: number | null;
  children: number;
  queued: number;
  preview: string;
  muted: boolean;
  taken_over: boolean;
  pinned: boolean;
  replied_at: number | null;
  unread: boolean;
  tags: Tags;
  restart_parked: boolean;
  reap_deferred: boolean;
  reap_deferred_reason: string | null;
  safety_off: boolean;
  safety_off_active: boolean;
  safety_rev: number | null;
  skill_context: string | null;
  side_of?: string;
  permissions?: { name: string; narrowed: string[] };
  promoting?: true;
  promotion_error?: string;
}

export interface ServedTreeRow extends TreeRow {
  agent: Agent & { context: AgentStatus["context"] };
  artifacts_revision: string | null;
}

export interface TreeDelta<Row> {
  base: string;
  changed: Row[];
  deleted: string[];
  order?: string[];
}

export type TreeUpdate<Row> = TreeDelta<Row> | { unchanged: true };
