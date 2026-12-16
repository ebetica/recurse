// The v1 schema is served directly and snapshotted by the contract test.
import { Type, type Static } from "typebox";
import { EFFORT_MAX_LEVEL, EFFORT_MIN_LEVEL } from "../effort_levels";
import { ENVIRONMENT_LABEL_PATTERN } from "../environment_label";

export const API_MAJOR = 1;
export const API_REVISION = 19;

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
  ]),
});
export const apiSchema = {
  api: API_MAJOR,
  revision: API_REVISION,
  routes: {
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
        text: Type.String({ minLength: 1, maxLength: 32768 }),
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
