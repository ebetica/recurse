// The Artifact records the server serves from /api/artifacts: the listed and
// restored record, its version history and a deletion's receipt.

export interface ArtifactRecord {
  schema: 1;
  id: string;
  owner: string;
  owner_agent_id: string;
  title: string;
  format: string;
  kind?: "slides";
  status: "ready" | "draft";
  entry: string | null;
  filename: string;
  created_at: string;
  updated_at: string;
  version: string | null;
  current_version: string | null;
  repo_path: string;
}

export interface ArtifactVersion {
  version: string;
  status: "ready";
  created_at: string;
  message: string;
  autosave?: boolean;
}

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
