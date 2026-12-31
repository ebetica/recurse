// The Artifact records the server serves from /api/artifacts: the listed and
// restored record, its version history and a deletion's receipt.

import type { Static } from "typebox";
import type { records } from "../methods.js";
export type ArtifactRecord = Static<ReturnType<typeof records>["record"]>;
export type ArtifactVersion = Static<
  ReturnType<typeof records>["versionRecord"]
>;

export type ArtifactEditReply =
  | { version: string; draft: string; files: Record<string, string> }
  | { blocked: true; draft: string }
  | {
      conflict: true;
      draft: string;
      head: string;
      files: Record<string, { base: string; ours: string; theirs: string }>;
    };

export interface ArtifactDeletion {
  id: string;
  owner_agent_id: string;
  title: unknown;
  version: string;
  deletion_id: string;
  deleted: true;
  already_deleted: boolean;
  notification_pending: boolean;
}

export function isFullVersion(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{40}$/i.test(value);
}
