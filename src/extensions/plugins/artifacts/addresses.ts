// Browser requests and replies, including versions still used by connected pages.
import { APP_STATE_MAX_BYTES, ARTIFACT_EDIT_MAX_BYTES } from "./protocol";
import type {
  ArtifactDeletion,
  ArtifactRecord,
  ArtifactVersion,
  ArtifactEditReply,
  PageError,
  ArtifactComment,
  ArtifactCommentAnchor,
  ArtifactCommentStatus,
} from "./protocol";

export interface ApiRoutes {
  /** The newest Artifacts whose agent was deleted, how many `limit` (100) left out and how many couldn't be read. */
  "GET /api/settings/deleted-agents-artifacts": {
    query: { limit?: string };
    reply: {
      more?: number;
      artifacts: { id: string; owner: string; title: string }[];
      unreadable: number;
    };
  };
  "GET /api/artifacts": {
    query: { agent: string; status: string; selected: string; limit: string };
    /** Without `status`, only Artifacts with a saved version. `more`: how many older ones `limit` (100) left out. */
    reply: {
      artifacts: ArtifactRecord[];
      deleted_selected?: string;
      /** The agent whose Artifact `selected` is, when it has no saved version yet. */
      unsaved_selected?: string;
      more?: number;
    };
  };
  "GET /api/artifacts/revision": {
    query: { agent: string };
    reply: { revision: string | null };
  };
  "GET /api/artifacts/{artifact_id}/file": {
    query: { agent: string; version: string; path: string; download: string };
    reply: { download: true };
  };
  "GET /api/artifacts/{artifact_id}/page": {
    query: { agent: string; version: string };
    reply: { download: true };
  };
  "GET /api/artifacts/{artifact_id}/app-state": {
    query: { agent: string };
    reply: { download: true };
  };
  "PUT /api/artifacts/{artifact_id}/app-state": {
    query: { agent: string };
    reply: null;
  };
  "POST /api/artifacts/{artifact_id}/message": {
    query: { agent: string };
    /** `version` is the running App's; only the current one may send. */
    body: { content: string; version: string; client_message_id: string };
    reply: {
      ok: true;
      status: unknown;
      message_id: string;
      steer?: boolean;
      interrupted?: boolean;
    };
  };
  "POST /api/artifacts/{artifact_id}/errors": {
    query: { agent: string };
    /** Uncaught errors in the current version, sent to its agent once each. */
    body: { version: string; errors: PageError[] };
    /** False once the agent has had its automatic reports for this user message. */
    reply: { sent: boolean };
  };
  "GET /api/artifacts/{artifact_id}/comments": {
    query: { agent: string; reader?: string };
    /** `drafts` is true where comments may be saved unsent; older servers omit it. */
    reply: { comments: ArtifactComment[]; drafts?: boolean };
  };
  "POST /api/artifacts/{artifact_id}/comments": {
    query: { agent: string; reader?: string };
    /** `id` (16 hex digits) makes a repeated request return the existing comment; a reply names `reply_to` instead of an anchor. */
    body: Partial<ArtifactCommentAnchor> & {
      reply_to?: string;
      text: string;
      id?: string;
      /** Saved unsent, shown only to its author until sent. */
      status?: "draft";
    };
    reply: ArtifactComment;
  };
  "POST /api/artifacts/{artifact_id}/comments/send": {
    query: { agent: string; reader?: string };
    /** The caller's drafts with the rev last read; all are sent or none. Repeating a `batch` is safe. */
    body: { batch: string; comments: { id: string; rev: number }[] };
    reply: { comments: ArtifactComment[] };
  };
  "PUT /api/artifacts/{artifact_id}/comments/{comment_id}": {
    query: { agent: string; reader?: string };
    body: { rev: number; text?: string; status?: ArtifactCommentStatus };
    reply: ArtifactComment;
  };
  "DELETE /api/artifacts/{artifact_id}/comments/{comment_id}": {
    query: { agent: string; reader?: string; rev: string };
    reply: null;
  };
  "PUT /api/artifacts/{artifact_id}/edit": {
    body: {
      agent: string;
      base: string;
      key: string;
      files: Record<string, string>;
      images?: string[];
    };
    reply: ArtifactEditReply;
  };
  "GET /api/artifacts/{artifact_id}/versions": {
    query: { agent: string; limit: string };
    reply: { versions: ArtifactVersion[] };
  };
  "POST /api/artifacts/{artifact_id}/restore": {
    body: { agent: string; version: string; expected_version?: string | null };
    reply: ArtifactRecord;
  };
  "DELETE /api/artifacts/{artifact_id}": {
    body: { agent: string; expected_version: string };
    reply: ArtifactDeletion;
  };
}

const string = { type: "str" } as const;
const agent = { ...string, required: true };
const limit = { type: "int", default: 100 } as const;
const named = { query: { agent } };
const selected = { agent, version: string };
const comments = { query: { agent, reader: string }, reader: true };
const write = { ...comments, comment: true };
const message = {
  ...named,
  owner: "only the instance owner can send messages from an App",
};
const state = {
  ...named,
  owner: "only the instance owner can access saved App state",
};
export const addresses = {
  "GET /api/artifacts": {
    query: { agent, status: string, selected: string, limit },
  },
  "GET /api/settings/deleted-agents-artifacts": { query: { limit } },
  "GET /api/artifacts/revision": named,
  "GET /api/artifacts/{artifact_id}/file": {
    query: { ...selected, path: agent, download: { type: "int", default: 0 } },
  },
  "GET /api/artifacts/{artifact_id}/page": { query: selected },
  "PUT /api/artifacts/{artifact_id}/edit": {
    owner: "only the instance owner can edit documents",
    longRunning: true,
    limit: ARTIFACT_EDIT_MAX_BYTES,
  },
  "GET /api/artifacts/{artifact_id}/comments": comments,
  "POST /api/artifacts/{artifact_id}/comments": write,
  "POST /api/artifacts/{artifact_id}/comments/send": write,
  "PUT /api/artifacts/{artifact_id}/comments/{comment_id}": write,
  "DELETE /api/artifacts/{artifact_id}/comments/{comment_id}": {
    ...write,
    query: { ...write.query, rev: { type: "int", required: true } },
  },
  "GET /api/artifacts/{artifact_id}/app-state": state,
  "PUT /api/artifacts/{artifact_id}/app-state": {
    ...state,
    limit: APP_STATE_MAX_BYTES,
  },
  "GET /api/artifacts/{artifact_id}/versions": { query: { agent, limit } },
  "POST /api/artifacts/{artifact_id}/restore": { longRunning: true },
  "DELETE /api/artifacts/{artifact_id}": { longRunning: true },
  "POST /api/artifacts/{artifact_id}/message": message,
  "POST /api/artifacts/{artifact_id}/errors": message,
} as const satisfies Record<keyof ApiRoutes, object>;
