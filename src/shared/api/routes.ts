// Core server routes the browser calls, keyed "METHOD /path/{param}". Each
// entry names its query, request body and reply. Types only: nothing here
// reaches the browser bundle, and revisions/ snapshots the shapes.

import type { Static, TSchema } from "typebox";
import type { accountRoutes, apiSchema } from "../api_v1_schema";
import type { agentRoutes } from "../api_v1_schema/agents";
import type { messageRoutes } from "../api_v1_schema/messages";
import type { settingsRoutes } from "../api_v1_schema/settings";
import type { PersonHere } from "../presence";
import type { ThinkingText, TokenUsage, TurnPrompt } from "../inspector_types";
import type {
  DiffCandidates,
  DiffState,
  DiffUnavailable,
  FileDiff,
  PullRequestDiff,
  PullRequestFileDiff,
} from "../diff_types";
import type { FilePage, TextSnippet } from "../session_files";
import type { ConversationRead } from "../conversation_read";
import type { ViewPage } from "../conversation_view";
import type { ExplorerListing, ExplorerPreview } from "../explorer_types";
import type { ServedTreeRow, TreeUpdate } from "../tree_protocol";

interface ModelChoice {
  id: string;
  label: string;
  route?: string;
}

interface Switch {
  enabled: boolean;
}

interface CustomTheme {
  name: string;
  background: string;
  foreground: string;
  palette: string[];
  css?: string;
}

export interface ThemeSettings {
  theme: string;
  appearance: string;
  css: string;
  version: string;
  customCss?: string;
  custom: CustomTheme[];
  problems: string[];
  themes: {
    name: string;
    css: string;
    customCss?: string;
    appearance: string;
    family: string;
    label: string;
    swatches: string[];
  }[];
}

interface Branding {
  name: string;
  custom_name: boolean;
  icon: string | null;
  icon_type: string | null;
}

interface PickedModel {
  model: string;
  reasoning: string;
}

interface ListedModel {
  id: string;
  label: string;
  route: string;
  context_window: number | null;
  reasoning_levels: string[] | null;
}

export interface EffortLevels {
  default_level: number;
  levels: Record<string, PickedModel>;
  reachability: Record<
    string,
    PickedModel & { reachable: boolean; reason: string }
  >;
  models: { id: string; label: string; context_window: number | null }[];
  reasoning: string[];
}

interface ModelListUpdate {
  updating: boolean;
  updated_at: number | null;
  count: number | null;
  error: string | null;
}

export interface UpdateStatus {
  release: { version: string; commit: string | null };
  skipped: string | null;
  checking: boolean;
  channel: string | null;
  installed: string | null;
  available: string | null;
  checked_at: number | null;
  error: string | null;
  update: { state: string; detail: string | null } | null;
}

interface HookFile {
  name: string;
  source: string;
  events?: string[];
  unsupported?: string[];
  failure?: { at: number; error: string };
}

interface Hooks {
  enabled: boolean;
  files: HookFile[];
}

interface Plugins {
  own: Plugins["plugins"];
  signIn?: "password" | "none";
  plugins: {
    shipped: boolean;
    installed: boolean;
    nameTaken?: true;
    icon?: string;
    parts?: string[];
    name: string;
    title: string;
    description: string;
    on: boolean;
    /** The Git address or folder it was installed from. */
    from: string | null;
    /** What last went wrong. */
    error: string | null;
    skipped: boolean;
    settings?: boolean;
    stops?: string[];
  }[];
}

export interface PermissionSet {
  tools?: string[];
  environments?: string[];
  messages?: "family" | "tree" | "all";
  subagents?: "none" | { maxEffort?: number; remote?: boolean };
  settings?: string[];
  /** Folders beyond an agent's own that it may write to; missing: none. */
  folders?: string[];
  /** Limits on its commands while the sandbox plugin is on. */
  websites?: string[];
  memory?: string;
  processes?: number;
  cores?: number;
}

export interface PermissionSets {
  default: string;
  sets: { name: string; built_in: boolean; set: PermissionSet }[];
}

export interface SidebarScriptState {
  script: string | null;
  default: string;
  history: { at: number; by: string; script: string | null }[];
}

interface UsageLimits {
  checked_at: number;
  windows: {
    minutes: number;
    used_percent: number;
    resets_at: number | null;
  }[];
}

export interface ProviderStatus {
  configured: boolean;
  type?: string;
  label?: string;
  usage_limits?: UsageLimits;
}

export interface OpenAIStatus {
  subscription: "signed_in" | "codex_cli" | null;
  api_key: "saved" | "environment" | null;
  usage_limits?: UsageLimits;
}

type LocalExchange = { fallback: "local"; command: string };
type CustomKeys = Record<
  string,
  { configured: boolean; link?: boolean; plugin?: string; signed_in?: boolean }
>;

export interface ConnectedRemote {
  label: string;
  url: string;
  has_key: boolean;
  requested_by: string | null;
  requested_by_title: string | null;
  state: string;
  reason: string | null;
  last_contact: number | null;
  compatibility: "compatible" | "older" | "incompatible" | "unknown";
  remote_api: number | null;
  remote_revision: number | null;
  remote_release: string | null;
}

export interface ApiKeyRow {
  id: string;
  name: string;
  agent: { id: string; title: string | null; exists: boolean };
  /** Why the key works for nothing now, or null. */
  inert: string | null;
  /** Live agents the key's subtree may hold before creates are refused. */
  max_agents: number;
  created: number;
  last_used: number | null;
  last_client: string | null;
}

export interface ShareLinkRow {
  id: string;
  label: string;
  kind: "tree";
  artifact?: string;
  version?: string;
  agent: { id: string; title: string | null; exists: boolean };
  can_message: boolean;
  /** Epoch seconds, or null for a link that never expires. */
  expires: number | null;
  /** Whether the link opens now: not expired and its agent still exists. */
  live: boolean;
  created: number;
  last_used: number | null;
}

export interface ConnectedHome {
  id: string;
  name: string;
  created: number;
  last_used: number | null;
  last_client: string | null;
  url: string | null;
  label: string;
}

interface SyncPreview {
  items: {
    item: string;
    before: unknown;
    after: unknown;
    status: "same" | "change" | "unusable" | "not synced";
    reason: string;
  }[];
  preview: string;
  signature: string;
}

interface ConfiguredEnvironment {
  label: string;
  address: string;
  fingerprint: string | null;
  status: "connected" | "connecting" | "unreachable" | "incompatible";
  reason?: string;
  release?: string;
  launcher?: string;
}

interface LaunchedEnvironment {
  label: string;
  launcher: string;
  agent: string;
  state: "placed" | "starting" | "running" | "suspended" | "stopping";
  error?: string;
}

interface TagChange {
  ids: string[];
  set: Record<string, number | null>;
  clear: string[];
}

export interface ConversationCreation {
  /** The new agent's id. Sent again, the create returns the same agent. */
  id?: string;
  parent?: string | null;
  tags?: string[];
  permissions?: string;
  environment?: string;
  model?: string;
  effort?: string;
  level?: number;
  attachment_draft?: string;
  muted?: boolean;
}

interface Delivery {
  content?: string;
  client_message_id?: string;
  attachment_ids?: string[];
  /** Who wrote it ("operator" or "guest.<id>"); refused with 412 if the request comes from someone else. */
  reader?: string;
  stop_id?: string;
  run_id?: string;
}

interface SafetyState {
  id: string;
  safety_off: boolean;
  safety_off_active: boolean;
  safety_rev: number | null;
  error?: string;
}

interface ModelCatalog {
  default: string | null;
  models: { id: string; label: string }[];
  backend: string;
  providers: {
    id: string;
    label: string;
    authed: boolean;
    custom?: boolean;
  }[];
}

export interface QueuedAction {
  id: string;
  action: string;
  queued: boolean;
}

export interface Moved {
  ok: true;
  from: string | null;
  to: string | null;
  moved: boolean;
}

export interface Delivered {
  ok: true;
  status: unknown;
  message_id: string;
  steer?: boolean;
  interrupted?: boolean;
}

export interface Download {
  download: true;
}

export interface EventStream<Frame = unknown> {
  events: true;
  frame: Frame;
}

export interface Uploaded {
  id: string;
  url: string;
  filename: string;
  is_image: boolean;
}

interface FileLocation {
  in: "attachments";
}
interface AttachmentOwner {
  owner: string;
  draft: string;
}

interface TreeQuery {
  path: string;
  machine: string;
}

type AgentKeys =
  | keyof typeof settingsRoutes
  | keyof typeof agentRoutes
  | keyof typeof messageRoutes
  | "GET /api/v1/events"
  | "POST /api/v1/agents/{id}/files/show"
  | "GET /api/v1/agents/{id}/shells"
  | "POST /api/v1/agents/{id}/shells"
  | "GET /api/v1/agents/{id}/shells/{shell}"
  | "DELETE /api/v1/agents/{id}/shells/{shell}"
  | "POST /api/v1/agents/{id}/restore";
type SchemaRoutes<T extends Record<string, { response: TSchema }>> = {
  [K in keyof T]: {
    reply: K extends "GET /api/v1/agents/{id}/events" | "GET /api/v1/events"
      ? EventStream<Static<T[K]["response"]>>
      : Static<T[K]["response"]>;
  } & (T[K] extends { request: infer B extends TSchema }
    ? { body: Static<B> }
    : unknown) &
    (T[K] extends { query: infer Q extends TSchema }
      ? { query: Static<Q> }
      : unknown);
};
export interface ApiRoutes extends SchemaRoutes<
  typeof accountRoutes & Pick<typeof apiSchema.routes, AgentKeys>
> {
  "GET /api/settings/safety-review-model": {
    reply: {
      model: string | null;
      invalid: boolean;
      route?: string;
      level_one_unusable?: string;
      models: ModelChoice[];
    };
  };
  "POST /api/settings/safety-review-model": {
    body: { model: string | null };
    reply: { model: string | null };
  };
  "GET /api/settings/prompt-cache-warming": { reply: Switch };
  "POST /api/settings/prompt-cache-warming": { body: Switch; reply: Switch };
  "GET /api/settings/idle-compaction": {
    reply: Switch & { minimum_tokens: number };
  };
  "POST /api/settings/idle-compaction": {
    body: Switch & { minimum_tokens?: number };
    reply: Switch & { minimum_tokens: number };
  };
  "GET /api/settings/maximum-context-window": {
    reply: { maximum_context_window: number };
  };
  "POST /api/settings/maximum-context-window": {
    body: { maximum_context_window: number };
    reply: { maximum_context_window: number };
  };
  "GET /api/settings/deleted-agent-history": { reply: { days: number } };
  "POST /api/settings/deleted-agent-history": {
    body: { days: number };
    reply: { days: number };
  };
  "GET /api/settings/slide-themes": {
    reply: {
      name: string;
      slideColors: {
        background: string;
        surface: string;
        text: string;
        muted: string;
        accent: string;
      };
    }[];
  };
  "GET /api/settings/theme": { reply: ThemeSettings };
  "POST /api/settings/theme": {
    body: {
      theme?: string;
      appearance?: string;
      custom?: CustomTheme[];
    };
    reply: ThemeSettings;
  };
  "GET /api/settings/branding": { reply: Branding };
  "POST /api/settings/branding": {
    body: { name?: string | null; icon?: null };
    reply: Branding;
  };
  "GET /api/settings/model-list": {
    reply: { models: ListedModel[]; reasoning: string[] };
  };
  "GET /api/settings/effort-levels": { reply: EffortLevels };
  "POST /api/settings/effort-levels": {
    body: {
      levels: Record<string, PickedModel>;
      default_level?: number;
    };
    reply: { levels: Record<string, unknown> };
  };
  "GET /api/settings/model-list-update": { reply: ModelListUpdate };
  "POST /api/settings/model-list-update": { reply: ModelListUpdate };
  "GET /api/settings/update": { reply: UpdateStatus };
  "POST /api/settings/update": { reply: UpdateStatus };
  "POST /api/settings/update/check": { reply: UpdateStatus };
  "POST /api/settings/hooks/enabled": {
    body: { enabled: boolean };
    reply: Hooks;
  };
  "GET /api/settings/plugins": { reply: Plugins };
  "POST /api/settings/plugins": {
    body: {
      name: string;
      action: "on" | "off" | "update" | "remove";
      /** "remove": also what it saved; "update": changes here, or false: build them. */
      discard?: boolean;
    };
    /** For "update": what was `changed` here, which stopped it. */
    reply: Plugins & { newer?: boolean; changed?: string };
  };
  "POST /api/settings/plugins/install": {
    body: { from: string };
    reply: Plugins;
  };
  /** A page's report that a plugin's web.ts failed there. */
  "POST /api/settings/plugins/own/error": {
    body: { name: string; build: string; error: string; stack?: string };
    reply: null;
  };
  "GET /api/settings/permissions": { reply: PermissionSets };
  "POST /api/settings/permissions/set": {
    body: { name: string; set: PermissionSet };
    reply: PermissionSets;
  };
  "POST /api/settings/permissions/delete": {
    body: { name: string };
    reply: PermissionSets;
  };
  "POST /api/settings/permissions/default": {
    body: { name: string };
    reply: PermissionSets;
  };
  "GET /api/settings/notifications": { reply: { public_key: string } };
  "POST /api/settings/notifications/devices": {
    body: { subscription: unknown };
    reply: { subscribed: boolean };
  };
  "POST /api/settings/notifications/devices/remove": {
    body: { endpoint: string };
    reply: { subscribed: boolean };
  };
  "GET /api/settings/sign-in": { reply: { proxy_login: string | null } };
  "GET /api/settings/two-factor": { reply: { enabled: boolean } };
  "POST /api/settings/two-factor": {
    body: {
      action: "setup" | "enable" | "disable";
      password: string;
      code: string;
    };
    reply:
      | { secret: string; url: string }
      | {
          enabled: boolean;
          recovery_codes?: string[];
        };
  };
  "POST /api/password": {
    body: { current: string; new: string };
    reply: { ok: boolean };
  };
  "GET /api/sidebar/script": { reply: SidebarScriptState };
  "POST /api/sidebar/script": {
    body: { action: "undo" | "reset" };
    reply: SidebarScriptState;
  };
  "GET /api/pi/auth": { reply: ProviderStatus };
  "POST /api/pi/auth/login-url": {
    reply: { url: string; redirectUrl: string };
  };
  "POST /api/pi/auth/code": {
    body: { code: string };
    reply: ProviderStatus | LocalExchange;
  };
  "POST /api/pi/auth/token-json": {
    body: { token: string };
    reply: ProviderStatus;
  };
  "POST /api/pi/auth/logout": { reply: ProviderStatus };
  "POST /api/pi/auth/api-key": { body: { key: string }; reply: ProviderStatus };
  "GET /api/pi/codex-auth": { reply: OpenAIStatus };
  "POST /api/pi/codex-auth/login-url": {
    reply: { url: string; redirectUrl: string };
  };
  "POST /api/pi/codex-auth/code": {
    body: { code: string };
    reply: OpenAIStatus | LocalExchange;
  };
  "POST /api/pi/codex-auth/token-json": {
    body: { token: string };
    reply: OpenAIStatus;
  };
  "POST /api/pi/codex-auth/logout": { reply: OpenAIStatus };
  "POST /api/pi/codex-auth/api-key": {
    body: { key: string };
    reply: OpenAIStatus;
  };
  "POST /api/pi/codex-auth/api-key/remove": { reply: OpenAIStatus };
  "GET /api/pi/muse-auth": { reply: ProviderStatus };
  "POST /api/pi/muse-auth/start": { reply: Record<string, unknown> };
  "POST /api/pi/muse-auth/poll": { reply: Record<string, unknown> };
  "POST /api/pi/muse-auth/logout": { reply: ProviderStatus };
  "GET /api/pi/gemini-auth": { reply: { configured: boolean } };
  "POST /api/pi/gemini-auth/api-key": {
    body: { key: string };
    reply: { configured: boolean };
  };
  "POST /api/pi/gemini-auth/logout": { reply: { configured: boolean } };
  "GET /api/pi/openrouter-auth": { reply: ProviderStatus };
  "POST /api/pi/openrouter-auth/api-key": {
    body: { key: string };
    reply: ProviderStatus;
  };
  "POST /api/pi/openrouter-auth/logout": { reply: ProviderStatus };
  "GET /api/pi/custom-provider-auth": { reply: CustomKeys };
  "POST /api/pi/custom-provider-auth/{name}/api-key": {
    query: { plugin?: string };
    body: { key: string };
    reply: CustomKeys;
  };
  "POST /api/pi/custom-provider-auth/{name}/logout": {
    query: { plugin?: string };
    reply: CustomKeys;
  };
  "GET /api/backends": { reply: ConnectedRemote[] };
  "POST /api/backends": {
    body: { label: string; url: string; password: string; code: string };
    reply: { ok: boolean };
  };
  "POST /api/backends/{label}/sign-in": {
    body: { url: string; password: string; code: string };
    reply: { ok: boolean };
  };
  "DELETE /api/backends/{label}": {
    reply: { ok: boolean; warning: string | null };
  };
  "GET /api/backends/{label}/settings-sync": { reply: SyncPreview };
  "POST /api/backends/{label}/settings-sync": {
    body: { preview: string; signature: string };
    reply: { results: { item: string; status: string }[] };
  };
  "GET /api/backend-keys": { reply: ConnectedHome[] };
  "DELETE /api/backend-keys/{id}": { reply: { ok: boolean } };
  "GET /api/settings/api-keys": { reply: ApiKeyRow[] };
  "GET /api/settings/api-keys/agents": {
    reply: { id: string; title: string | null }[];
  };
  "POST /api/settings/api-keys": {
    body: { name: string; agent: string; max_agents?: number };
    reply: {
      id: string;
      name: string;
      key: string;
      agent: ApiKeyRow["agent"];
      max_agents: number;
    };
  };
  "DELETE /api/settings/api-keys/{id}": { reply: { ok: boolean } };
  "GET /api/settings/share-links": { reply: ShareLinkRow[] };
  "POST /api/settings/share-links": {
    body: {
      label: string;
      agent: string;
      artifact?: string;
      version?: string;
      can_message?: boolean;
      expires_days?: number | null;
    };
    reply: ShareLinkRow & { path: string };
  };
  "DELETE /api/settings/share-links/{id}": { reply: { ok: boolean } };
  "GET /api/access": {
    reply:
      | { role: "operator" }
      | {
          role: "guest";
          /** Tells apart the guests who use one browser. */
          id: string;
          name: string;
          link: {
            label: string;
            kind: "tree";
            artifact?: string;
            version?: string;
            root: string;
            can_message: boolean;
            expires: number | null;
          };
        };
  };
  "POST /api/conversations/{cid}/rename": {
    body: { title: string; title_order?: string };
    reply: { id: string; title: string; superseded: boolean; pending: boolean };
  };
  "POST /api/conversations/{cid}/unread": {
    body: { unread: boolean };
    reply: { unread: boolean };
  };
  "POST /api/conversations/{cid}/remove-blocked-prompt": {
    body: { session: string; reply: number };
    reply: { removed: number };
  };
  "POST /api/conversations/{cid}/answer": {
    /** Older pages also send `reader`; it is ignored. */
    body: { question: string; answer: string; reader?: string };
    reply: { ok: true };
  };
  /** Remove an entry from the agent's own permission set, or lower messages. */
  "POST /api/conversations/{cid}/remove-permission": {
    body: {
      field: "tools" | "environments" | "folders" | "messages" | "websites";
      entry?: string;
    };
    reply: {
      permissions: { name: string; narrowed: string[]; set?: PermissionSet };
    };
  };
  "POST /api/conversations/{cid}/reparent": {
    body: { parent: string | null };
    reply: Moved;
  };
  "DELETE /api/conversations/{cid}": { reply: Record<string, unknown> };
  "POST /api/sidebar/tags": { body: TagChange; reply: { missing: string[] } };
  "POST /api/v1/plugins/{name}/{function}": {
    body: Record<string, unknown>;
    reply: unknown;
  };
  "POST /api/v1/agents/tags": {
    body: TagChange;
    reply: { missing: string[] };
  };
  "GET /api/v1/agents/{id}/files": {
    query: FileLocation & {
      path: string;
      q: string;
      cursor: string;
      limit: string;
      generation: string;
    };
    reply: Static<
      (typeof apiSchema.routes)["GET /api/v1/agents/{id}/files"]["response"]
    >;
  };
  "GET /api/v1/agents/{id}/files/{path:path}": {
    query: FileLocation;
    reply: Download;
  };
  "PUT /api/v1/agents/{id}/files/{path:path}": {
    query: FileLocation & {
      upload: string;
      size: string;
      offset: string;
      version: string;
      canonical_path: string;
      overwrite: string;
    };
    reply: Uploaded | { received: number } | { ok: true };
  };
  "DELETE /api/v1/agents/{id}/files/{path:path}": {
    query: FileLocation;
    reply: { ok: true };
  };
  "GET /api/v1/environments": {
    query: { viewer?: string };
    reply: {
      environments: ConfiguredEnvironment[];
      launchers: string[];
      launched: LaunchedEnvironment[];
    };
  };
  "POST /api/v1/environments": {
    body: { label: string; address: string; token: string };
    reply: ConfiguredEnvironment;
  };
  "DELETE /api/v1/environments/{label}": {
    reply: {
      label: string;
      forgotten: boolean;
      stopping?: boolean;
      agents: string[];
    };
  };
  "POST /api/conversations": {
    body: ConversationCreation;
    reply: { id: string };
  };
  "POST /api/conversations/{cid}/deliver": {
    body: Delivery;
    reply: Delivered;
  };
  "DELETE /api/conversations/{cid}/messages/{mid}": { reply: { ok: boolean } };
  "POST /api/conversations/{cid}/messages/{mid}/retry": {
    reply: { ok: boolean };
  };
  "POST /api/conversations/{cid}/model": {
    body: { level: number };
    reply: {
      id: string;
      model: unknown;
      effort: unknown;
      level: unknown;
      pending_model: unknown;
      backend: unknown;
    };
  };
  "POST /api/conversations/{cid}/safety": {
    body: { off: boolean };
    reply: SafetyState;
  };
  "POST /api/conversations/{cid}/take-over": {
    body: { taken_over: boolean };
    reply: { id: string; taken_over: boolean };
  };
  "POST /api/conversations/{cid}/compact": { reply: QueuedAction };
  "POST /api/conversations/{cid}/clear": { reply: QueuedAction };
  "POST /api/conversations/{cid}/side": {
    body: { question?: string };
    reply: { id: string; message_id: string | null };
  };
  "POST /api/conversations/{cid}/promote": {
    body: Record<string, unknown>;
    reply: { id: string; promoting: boolean };
  };
  "GET /api/version": {
    reply: {
      version: string;
      api: number;
      api_revision: number;
      /** Whether POST /api/conversations takes an `id`; older servers omit it. */
      create_takes_id?: boolean;
      display_name: string;
      release: { version: string; commit: string | null };
      theme: string;
      check_url?: string;
      people?: PersonHere[];
    };
  };
  "GET /api/models": { reply: ModelCatalog };
  "GET /api/conversations/{cid}/skills": {
    reply: { skills: unknown[]; context: string };
  };
  "GET /api/conversations/{cid}/context-usage": { reply: unknown };
  "GET /api/conversations/{cid}/token-usage": { reply: TokenUsage };
  "GET /api/conversations/{cid}/prompt": { reply: unknown };
  "GET /api/conversations/{cid}/turn-prompt": {
    query: { offset: number };
    reply: TurnPrompt;
  };
  "GET /api/conversations/{cid}/thinking": {
    query: { offset: number; live_row?: string };
    reply: ThinkingText;
  };
  "GET /api/conversations/{cid}/prs": {
    query: { refresh: string };
    reply: { prs: unknown[] };
  };
  "GET /api/conversations/{cid}/diff": {
    query: { base: string; pr: string; untracked: string };
    reply: DiffState | PullRequestDiff | PullRequestFileDiff | DiffUnavailable;
  };
  "PATCH /api/conversations/{cid}/diff/base": {
    body: { base: string | null };
    reply: { id: string; diff_base_ref: string | null };
  };
  "GET /api/conversations/{cid}/diff/files": {
    query: {
      path: string;
      pr: string;
      base: string;
      contents: string;
      snapshot: string;
    };
    reply: FileDiff | PullRequestDiff | PullRequestFileDiff | DiffUnavailable;
  };
  "GET /api/conversations/{cid}/diff/candidates": {
    reply: DiffCandidates;
  };
  "GET /api/conversations/{cid}/tree": {
    query: TreeQuery & { cursor: string };
    reply: ExplorerListing;
  };
  "GET /api/conversations/{cid}/tree/file": {
    query: TreeQuery & { offset: string; version: string };
    reply: ExplorerPreview;
  };
  "PUT /api/conversations/{cid}/tree/file": {
    query: TreeQuery & {
      version: string;
      overwrite: string;
      canonicalPath: string;
    };
    reply: ExplorerPreview;
  };
  "GET /api/conversations/{cid}/tree/raw": {
    query: TreeQuery & { media: string };
    reply: Download;
  };
  "GET /api/conversations/{cid}/tree/search": {
    query: TreeQuery & { q: string };
    reply: { results: string[] };
  };
  "POST /api/attachment-drafts": { reply: { id: string } };
  "DELETE /api/attachment-drafts/{token}": { reply: { ok: true } };
  "GET /api/attachment-drafts/{token}/{aid}": { reply: Download };
  "POST /api/attachments": {
    query: AttachmentOwner & { filename: string };
    reply: Uploaded;
  };
  "PUT /api/attachments/{name}": {
    query: AttachmentOwner & { filename: string; size: string; offset: string };
    reply: Uploaded | { received: number };
  };
  "DELETE /api/attachments/{name}": {
    query: AttachmentOwner;
    reply: { ok: true };
  };
  "GET /api/conversations/{cid}/attachment-crops": {
    reply: { idempotent: true; now: number };
  };
  "DELETE /api/conversations/{cid}/attachment-crops/{key}": {
    query: { expires: string };
    reply: { ok: true };
  };
  "GET /api/conversations/{cid}/attachments/{attachment_id}": {
    reply: Download;
  };
  "DELETE /api/conversations/{cid}/attachments/{attachment_id}": {
    reply: { ok: true };
  };
  "GET /api/conversations/{cid}/attachments/{attachment_id}/preview": {
    reply: Download;
  };
  "GET /api/conversations/{cid}/attachments/{attachment_id}/thumbnail": {
    reply: Download;
  };
  "GET /api/conversations/{cid}/path-image": {
    query: {
      path: string;
      machine?: string;
      v?: string;
      document: string;
      thumbnail: string;
      download: string;
    };
    reply: Download;
  };
  "GET /api/tree": { reply: ServedTreeRow[] | TreeUpdate<ServedTreeRow> };
  "GET /api/tree/events": {
    query: { backend: string[]; version?: string };
    reply: EventStream;
  };
  "GET /api/conversations/{cid}/files": {
    query: { cursor: string; generation: string; limit: string };
    reply: FilePage;
  };
  "GET /api/conversations/{cid}/files/{storage}/{attachment_id}/preview": {
    query: { offset: string };
    reply: TextSnippet;
  };
  "GET /api/conversations/{cid}": {
    query: { focused: string; purpose: "stop" };
    reply: ConversationRead;
  };
  "GET /api/conversations/{cid}/view": {
    query: {
      after: string;
      before: string;
      since: string;
      instance: string;
      limit: string;
      text_deltas: string;
    };
    reply: ViewPage;
  };
  "GET /api/conversations/{cid}/events": {
    query: { text_deltas: string; viewing: string };
    reply: EventStream<ViewPage>;
  };
  "GET /api/conversations/{cid}/tool-details/{artifact_id}": {
    reply: Record<string, unknown>;
  };
  "GET /api/conversations/{cid}/tool-details/{artifact_id}/raw": {
    reply: Download;
  };
}
