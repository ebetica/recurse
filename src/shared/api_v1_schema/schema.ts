// The v1 schema is served directly and snapshotted by the contract test.
import { Type, type Static } from "typebox";
import { EFFORT_MAX_LEVEL, EFFORT_MIN_LEVEL } from "../effort_levels";
import { ENVIRONMENT_LABEL_PATTERN } from "../environment_label";

import { agentRoutes, restoreRequest } from "./agents";
import { eventRoutes } from "./events";
import { messageRoutes } from "./messages";
import { accountRoutes } from "./account";
import { settingsRoutes } from "./settings";

export const API_MAJOR = 1;
export const API_REVISION = 20;

const TagSchema = Type.Object({
  at: Type.Number(),
  by: Type.String(),
  until: Type.Optional(Type.Number()),
});

const status = Type.Union([
  Type.Literal("idle"),
  Type.Literal("running"),
  Type.Literal("stopping"),
  Type.Literal("interrupted"),
  Type.Literal("error"),
  Type.Literal("deleting"),
  Type.Literal("unknown"),
]);
const AgentSchema = Type.Object({
  id: Type.String(),
  parent: Type.Union([Type.String(), Type.Null()]),
  title: Type.String(),
  status,
  status_reason: Type.Union([Type.String(), Type.Null()]),
  queued: Type.Integer({ minimum: 0 }),
  background_shells: Type.Integer({ minimum: 0 }),
  monitor_shells: Type.Integer({ minimum: 0 }),
  taken_over: Type.Boolean(),
  side_of: Type.Optional(Type.String()),
  workdir: Type.Union([Type.String(), Type.Null()], {
    description:
      "Configured initial work directory; not the current chdir directory.",
  }),
  environment: Type.Optional(
    Type.String({
      description:
        "The agent's current environment (where its tools run); absent when local.",
    }),
  ),
  updated: Type.Number(),
  tags: Type.Optional(Type.Record(Type.String(), TagSchema)),
  operator_message_at: Type.Optional(Type.Union([Type.Number(), Type.Null()])),
  replied_at: Type.Optional(Type.Union([Type.Number(), Type.Null()])),
  permissions: Type.Optional(
    Type.Object(
      { name: Type.String(), narrowed: Type.Boolean() },
      {
        description:
          "The permission set copied at creation; narrowed when the creator's set removed parts of the one asked for.",
      },
    ),
  ),
});
export type Agent = Static<typeof AgentSchema>;
const AgentStatusSchema = Type.Object({
  ...AgentSchema.properties,
  context: Type.Union(
    [
      Type.Object({
        tokens: Type.Integer({ minimum: 0 }),
        window: Type.Union([Type.Integer({ minimum: 1 }), Type.Null()]),
        session: Type.Optional(
          Type.String({
            description: "History identity matching /view session.",
          }),
        ),
      }),
      Type.Null(),
    ],
    {
      description:
        "Last measured prompt usage committed while live; null when cold or unknown. No store is opened by status reads.",
    },
  ),
  running_hooks: Type.Optional(
    Type.Array(
      Type.Object({
        label: Type.String({ description: "File name and scope." }),
        at: Type.Number({ description: "Start time, epoch milliseconds." }),
      }),
      {
        description: "Hook files running now, oldest first; absent when none.",
      },
    ),
  ),
});
export type AgentStatus = Static<typeof AgentStatusSchema>;
const ShellSchema = Type.Object({
  id: Type.String(),
  mode: Type.Union([Type.Literal("background"), Type.Literal("monitor")]),
  command: Type.String(),
  elapsed_seconds: Type.Number({ minimum: 0 }),
});
const ShellOutput = Type.Object({
  id: Type.String(),
  running: Type.Boolean(),
  exit_code: Type.Union([Type.Integer(), Type.Null()]),
  output: Type.String({ description: "Output so far, trimmed like bash." }),
});
const place = {
  in: Type.Optional(
    Type.Literal("attachments", {
      description:
        "Use an attachment id to read or delete, a filename to upload. Omit for paths on the agent's environment.",
    }),
  ),
};
const ok = Type.Object({ ok: Type.Literal(true) });
const EnvironmentSchema = Type.Object({
  label: Type.String(),
  address: Type.String(),
  fingerprint: Type.Union([Type.String(), Type.Null()]),
  status: Type.Union([
    Type.Literal("connected"),
    Type.Literal("connecting"),
    Type.Literal("unreachable"),
    Type.Literal("incompatible"),
    Type.Literal("unknown"),
  ]),
  reason: Type.Optional(Type.String()),
  release: Type.Optional(Type.String()),
  launcher: Type.Optional(
    Type.String({ description: "The launcher that started it, if any." }),
  ),
});
const LaunchedSchema = Type.Object({
  label: Type.String(),
  launcher: Type.String(),
  agent: Type.String({ description: "The agent it was started for." }),
  state: Type.Union([
    Type.Literal("placed"),
    Type.Literal("starting"),
    Type.Literal("running"),
    Type.Literal("suspended"),
    Type.Literal("stopping"),
  ]),
  error: Type.Optional(
    Type.String({ description: "The launcher's last failure." }),
  ),
});
const MessageSchema = Type.Object({
  cursor: Type.Integer({ minimum: 0 }),
  at: Type.Union([Type.Number(), Type.Null()]),
  kind: Type.Union([
    Type.Literal("user"),
    Type.Literal("assistant"),
    Type.Literal("tool_call"),
    Type.Literal("tool_result"),
  ]),
  text: Type.Optional(Type.String()),
  tool: Type.Optional(Type.String()),
  args: Type.Optional(Type.String()),
  truncated: Type.Optional(Type.Boolean()),
});
const ErrorSchema = Type.Object({
  detail: Type.String(),
  code: Type.Union([
    Type.Literal("not_found"),
    Type.Literal("invalid_request"),
    Type.Literal("forbidden"),
    Type.Literal("unauthorized"),
    Type.Literal("not_ready"),
    Type.Literal("conflict"),
    Type.Literal("too_large"),
    Type.Literal("rate_limited"),
    Type.Literal("guest_link_invalid"),
    Type.Literal("guest_refused"),
    Type.Literal("refused"),
    Type.Literal("unreachable"),
  ]),
});
export const apiSchema = {
  api: API_MAJOR,
  revision: API_REVISION,
  routes: {
    ...agentRoutes,
    ...messageRoutes,
    ...eventRoutes,
    "POST /api/v1/agents/{id}/restore": {
      request: restoreRequest,
      response: Type.Object({ agent: AgentStatusSchema }),
    },
    ...accountRoutes,
    "POST /api/v1/plugins/{name}/{function}": {
      request: Type.Record(Type.String(), Type.Unknown()),
      response: Type.Unknown(),
    },
    ...settingsRoutes,
    "GET /api/v1/version": {
      response: Type.Object({
        api: Type.Literal(API_MAJOR),
        revision: Type.Integer(),
        release: Type.String(),
        display_name: Type.String(),
        scope: Type.Optional(
          Type.Object(
            { root: Type.String() },
            {
              description:
                "Present for an API key: the top-level agent whose subtree it may reach.",
            },
          ),
        ),
      }),
    },
    "GET /api/v1/schema": { response: { type: "object" } },
    "GET /api/v1/environment/hello": {
      response: Type.Object({
        api: Type.Object({ major: Type.Integer(), revision: Type.Integer() }),
        piEnv: Type.Object({ protocol: Type.Integer() }),
      }),
    },
    "GET /api/v1/environment/tunnel": {
      response: Type.Object({
        websocket: Type.Literal("binary tunnel frames"),
      }),
    },
    "GET /api/v1/environments": {
      query: Type.Object({
        viewer: Type.Optional(
          Type.String({
            description:
              "Show only launchers’ machines visible from this environment.",
          }),
        ),
      }),
      response: Type.Object({
        environments: Type.Array(EnvironmentSchema),
        launchers: Type.Array(Type.String(), {
          description: "Launcher names agents may be created on as new:<name>.",
        }),
        launched: Type.Array(LaunchedSchema),
      }),
    },
    "POST /api/v1/environments": {
      request: Type.Object({
        label: Type.String({ pattern: ENVIRONMENT_LABEL_PATTERN }),
        address: Type.String({
          description:
            "https://host:port#sha256=FINGERPRINT, as serve prints it.",
        }),
        token: Type.String({ description: "Used once; never stored." }),
      }),
      response: EnvironmentSchema,
    },
    "DELETE /api/v1/environments/{label}": {
      response: Type.Object({
        label: Type.String(),
        forgotten: Type.Boolean({
          description: "Whether the environment heard and forgot this server.",
        }),
        stopping: Type.Optional(
          Type.Boolean({
            description:
              "True for an environment a launcher started: it is forgotten and stopped in the background, so forgotten is false here; absent otherwise.",
          }),
        ),
        agents: Type.Optional(
          Type.Array(Type.String(), {
            description:
              "Live agents still placed on the removed environment; absent from older servers.",
          }),
        ),
      }),
    },
    "POST /api/v1/agents/tags": {
      request: Type.Object({
        ids: Type.Array(Type.String(), { minItems: 1, maxItems: 500 }),
        set: Type.Record(
          Type.String(),
          Type.Union([Type.Number(), Type.Null()]),
        ),
        clear: Type.Array(Type.String()),
      }),
      response: Type.Object({ missing: Type.Array(Type.String()) }),
    },
    "POST /api/v1/agents": {
      request: Type.Object({
        parent: Type.Optional(
          Type.String({ description: "Required for API keys; in scope." }),
        ),
        title: Type.String({ minLength: 1 }),
        prompt: Type.Optional(Type.String()),
        effort: Type.Optional(
          Type.Integer({
            minimum: EFFORT_MIN_LEVEL,
            maximum: EFFORT_MAX_LEVEL,
          }),
        ),
        permissions: Type.Optional(
          Type.String({ description: "A named permission set." }),
        ),
        permissions_json: Type.Optional(
          Type.Unknown({ description: "An inline permission set." }),
        ),
        environment: Type.Optional(Type.String()),
        id: Type.Optional(
          Type.String({
            pattern: "^[a-f0-9]{12}$",
            description: "Makes retries idempotent.",
          }),
        ),
      }),
      response: Type.Union([
        Type.Object(
          {
            agent: AgentStatusSchema,
            narrowed: Type.Union([Type.Array(Type.String()), Type.Null()]),
          },
          { description: "201: created." },
        ),
        Type.Object(
          {
            id: Type.String(),
            queued: Type.Literal(true),
            narrowed: Type.Union([Type.Array(Type.String()), Type.Null()]),
          },
          { description: "202: still queued after about 20 s; retry with id." },
        ),
      ]),
    },
    "GET /api/v1/agents": {
      query: Type.Object({ root: Type.Optional(Type.String()) }),
      response: Type.Object({ agents: Type.Array(AgentStatusSchema) }),
    },
    "GET /api/v1/agents/{id}": {
      response: Type.Intersect([
        AgentStatusSchema,
        Type.Object({ shells: Type.Array(ShellSchema) }),
      ]),
    },
    "POST /api/v1/agents/{id}/compact": {
      response: Type.Object({
        id: Type.String(),
        action: Type.Literal("compact"),
        queued: Type.Boolean(),
      }),
    },
    "GET /api/v1/agents/{id}/messages": {
      query: Type.Object({
        limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
        before: Type.Optional(Type.Integer({ minimum: 0 })),
        after: Type.Optional(Type.Integer({ minimum: 0 })),
        full: Type.Optional(Type.Boolean()),
      }),
      response: Type.Object({
        messages: Type.Array(MessageSchema),
        prev: Type.Integer(),
        next: Type.Integer(),
      }),
    },
    "POST /api/v1/agents/{id}/messages": {
      request: Type.Object({
        text: Type.String({ minLength: 1 }),
        interrupt: Type.Optional(Type.Boolean()),
        client_message_id: Type.Optional(
          Type.String({ pattern: "^[A-Za-z0-9._-]{1,64}$" }),
        ),
      }),
      response: Type.Object({
        message_id: Type.String(),
        status,
        steer: Type.Boolean(),
        interrupted: Type.Optional(Type.Boolean()),
      }),
    },
    "GET /api/v1/agents/{id}/files": {
      query: Type.Object({
        ...place,
        path: Type.Optional(Type.String()),
        q: Type.Optional(Type.String()),
        cursor: Type.Optional(Type.String()),
        limit: Type.Optional(Type.Integer()),
        generation: Type.Optional(Type.Integer()),
      }),
      response: Type.Object({
        files: Type.Array(
          Type.Object({
            name: Type.String(),
            path: Type.String(),
            type: Type.Optional(Type.String()),
            size: Type.Optional(Type.Number()),
            ignored: Type.Optional(Type.Boolean()),
          }),
        ),
        cursor: Type.Union([Type.String(), Type.Null()]),
        generation: Type.Optional(Type.Integer()),
        stale: Type.Optional(Type.Boolean()),
        root: Type.Optional(Type.String()),
      }),
    },
    "GET /api/v1/agents/{id}/files/{path}": {
      query: Type.Object(place),
      raw: true as const,
      response: Type.String({ format: "binary" }),
    },
    "PUT /api/v1/agents/{id}/files/{path}": {
      query: Type.Object({
        ...place,
        upload: Type.Optional(
          Type.String({
            pattern: "^[a-f0-9]{32}$",
            description:
              "Send parts with this random id and total size; omit offset to ask how many bytes arrived.",
          }),
        ),
        size: Type.Optional(Type.Integer({ minimum: 1 })),
        offset: Type.Optional(Type.Integer({ minimum: 0 })),
        version: Type.Optional(Type.String()),
        canonical_path: Type.Optional(Type.String()),
        overwrite: Type.Optional(Type.Boolean()),
      }),
      bytes: true as const,
      request: Type.String({ format: "binary" }),
      response: Type.Union([
        Type.Object({
          id: Type.String(),
          url: Type.String(),
          filename: Type.String(),
          is_image: Type.Boolean(),
        }),
        Type.Object({ received: Type.Integer() }),
        ok,
      ]),
    },
    "DELETE /api/v1/agents/{id}/files/{path}": {
      query: Type.Object(place),
      response: ok,
    },
    "POST /api/v1/agents/{id}/files/show": {
      request: Type.Object({
        paths: Type.Array(Type.String(), { minItems: 1 }),
        name: Type.Optional(Type.String()),
        call: Type.Optional(Type.String()),
        publication: Type.Optional(Type.String({ pattern: "^[0-9a-f]{32}$" })),
      }),
      response: Type.Object({
        files: Type.Array(
          Type.Object({
            path: Type.String(),
            name: Type.String(),
            inline: Type.Optional(Type.Literal(true)),
            error: Type.Optional(Type.String()),
          }),
        ),
      }),
    },
    "GET /api/v1/agents/{id}/shells": {
      response: Type.Object({ shells: Type.Array(ShellSchema) }),
    },
    "POST /api/v1/agents/{id}/shells": {
      request: Type.Object({ command: Type.String({ minLength: 1 }) }),
      response: ShellOutput,
    },
    "GET /api/v1/agents/{id}/shells/{shell}": { response: ShellOutput },
    "DELETE /api/v1/agents/{id}/shells/{shell}": { response: ok },
    "GET /api/v1/agents/{id}/idle": {
      response: Type.Object({
        idle: Type.Boolean(),
        busy: Type.Array(
          Type.Object({
            id: Type.String(),
            reason: Type.Union([
              Type.Literal("running"),
              Type.Literal("stopping"),
              Type.Literal("queued"),
              Type.Literal("shell"),
            ]),
          }),
        ),
      }),
    },
  },
  error: ErrorSchema,
};
