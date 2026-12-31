// The sidebar tree's rows and its reply envelopes; no runtime server imports.
import type { Tags } from "./agent_metadata/tags";
import type { Agent, AgentStatus } from "./api_v1_schema/index";
import type { PermissionSet } from "./api/index";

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
  /** It has an open question for the user. */
  question?: true;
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
  safety_plugin_off?: boolean;
  safety_rev: number | null;
  skill_context: string | null;
  side_of?: string;
  permissions?: {
    name: string;
    narrowed: string[];
    /** Absent for visitors: folders are paths on the owner's computer. */
    set?: PermissionSet;
  };
  promoting?: true;
  promotion_error?: string;
}

export interface ServedTreeRow extends TreeRow {
  agent: Agent & { context: AgentStatus["context"] };
  artifacts_revision: string | null;
  revisions?: Record<string, string | null>;
}

export interface TreeDelta<Row> {
  base: string;
  changed: Row[];
  deleted: string[];
  order?: string[];
}

export type TreeUpdate<Row> = TreeDelta<Row> | { unchanged: true };
