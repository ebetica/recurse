// Sign-in, model choices, updates and connections in API v1.
import { Type } from "typebox";
import { pluginRoutes } from "./plugins";

const text = Type.String();
const flag = Type.Boolean();
const number = Type.Number();
const nullable = Type.Union([text, Type.Null()]);
const time = Type.Union([number, Type.Null()]);
const ok = Type.Object({ ok: flag });
const agent = Type.Object({ id: text, title: nullable, exists: flag });
const key = { id: text, name: text, agent, max_agents: Type.Integer() };
const used = { created: number, last_used: time };
const link = {
  id: text,
  label: text,
  agent,
  kind: Type.Literal("tree"),
  artifact: Type.Optional(text),
  version: Type.Optional(text),
  can_message: flag,
  expires: time,
  live: flag,
  ...used,
};
const update = Type.Object({
  release: Type.Object({ version: text, commit: nullable }),
  skipped: nullable,
  checking: flag,
  channel: nullable,
  installed: nullable,
  available: nullable,
  checked_at: time,
  error: nullable,
  update: Type.Union([
    Type.Null(),
    Type.Object({ state: text, detail: nullable }),
  ]),
});
const provider = Type.Object({
  name: text,
  signed_in: flag,
  methods: Type.Array(text),
  plugin: Type.Optional(text),
  usage_limits: Type.Optional(
    Type.Object({
      checked_at: number,
      windows: Type.Array(
        Type.Object({ minutes: number, used_percent: number, resets_at: time }),
      ),
    }),
  ),
});
const remote = Type.Object({
  label: text,
  url: text,
  has_key: flag,
  requested_by: nullable,
  requested_by_title: nullable,
  state: text,
  reason: nullable,
  last_contact: time,
  compatibility: text,
  remote_api: time,
  remote_revision: time,
  remote_release: nullable,
});
const confirmation = { preview: text, signature: text };
export const accountRoutes = {
  ...pluginRoutes,
  "GET /api/v1/access": {
    response: Type.Object({ proxy_login: nullable, two_factor: flag }),
  },
  "PUT /api/v1/access/password": {
    request: Type.Object({ current: text, new: text }),
    response: ok,
  },
  "PUT /api/v1/access/two-factor": {
    request: Type.Object({
      action: Type.Union([
        Type.Literal("setup"),
        Type.Literal("enable"),
        Type.Literal("disable"),
      ]),
      password: text,
      code: Type.Optional(text),
    }),
    response: Type.Union([
      Type.Object({ secret: text, url: text }),
      Type.Object({
        enabled: flag,
        recovery_codes: Type.Optional(Type.Array(text)),
      }),
    ]),
  },
  "GET /api/v1/access/api-keys": {
    response: Type.Object({
      api_keys: Type.Array(
        Type.Object({
          ...key,
          ...used,
          last_client: nullable,
          inert: nullable,
        }),
      ),
    }),
  },
  "POST /api/v1/access/api-keys": {
    request: Type.Object({
      name: text,
      agent: text,
      max_agents: Type.Optional(Type.Integer()),
    }),
    response: Type.Object({ ...key, key: text }),
  },
  "DELETE /api/v1/access/api-keys/{id}": { response: ok },
  "GET /api/v1/access/share-links": {
    response: Type.Object({ share_links: Type.Array(Type.Object(link)) }),
  },
  "POST /api/v1/access/share-links": {
    request: Type.Object({
      label: text,
      agent: text,
      artifact: Type.Optional(text),
      version: Type.Optional(text),
      can_message: Type.Optional(flag),
      expires_days: Type.Optional(Type.Union([number, Type.Null()])),
    }),
    response: Type.Object({ ...link, path: text }),
  },
  "DELETE /api/v1/access/share-links/{id}": { response: ok },
  "GET /api/v1/access/connections": {
    response: Type.Object({
      connections: Type.Array(
        Type.Object({
          ...used,
          id: text,
          name: text,
          last_client: nullable,
          url: nullable,
          label: text,
        }),
      ),
    }),
  },
  "DELETE /api/v1/access/connections/{id}": { response: ok },
  "GET /api/v1/models": {
    response: Type.Object({
      models: Type.Array(
        Type.Object({
          id: text,
          label: text,
          route: text,
          context_window: time,
          reasoning_levels: Type.Union([Type.Array(text), Type.Null()]),
        }),
      ),
      reasoning: Type.Array(text),
      default: nullable,
    }),
  },
  "GET /api/v1/update": { response: update },
  "POST /api/v1/update": { response: update },
  "GET /api/v1/providers": {
    response: Type.Object({ providers: Type.Array(provider) }),
  },
  "POST /api/v1/providers/{name}/sign-in": {
    query: Type.Object({
      attempt: Type.Optional(text),
      plugin: Type.Optional(text),
    }),
    request: Type.Object(
      {
        key: Type.Optional(text),
        code: Type.Optional(text),
        token: Type.Optional(text),
        poll: Type.Optional(Type.Literal(true)),
        cancel: Type.Optional(text),
      },
      {
        additionalProperties: false,
        maxProperties: 1,
        description:
          "Send {} to start a link or device sign-in, then code, token or poll to continue. When given an attempt, include it in the query to continue or send {cancel: attempt} to stop. Send key alone for an API key.",
      },
    ),
    response: Type.Union([
      provider,
      Type.Object({
        url: text,
        redirect_url: Type.Optional(text),
        attempt: Type.Optional(text),
        user_code: Type.Optional(text),
        interval: Type.Optional(number),
        expires_in: Type.Optional(number),
      }),
      Type.Object({ status: text, interval: number, expires_in: number }),
    ]),
  },
  "DELETE /api/v1/providers/{name}/sign-in": {
    query: Type.Object({ plugin: Type.Optional(text) }),
    response: provider,
  },
  "GET /api/v1/remotes": {
    response: Type.Object({ remotes: Type.Array(remote) }),
  },
  "POST /api/v1/remotes": {
    request: Type.Object({
      label: text,
      url: text,
      requested_by: Type.Optional(
        Type.String({ description: "Agent requesting sign-in by the owner." }),
      ),
      password: Type.Optional(text),
      code: Type.Optional(text),
    }),
    response: ok,
  },
  "POST /api/v1/remotes/{label}/sign-in": {
    request: Type.Object({
      url: text,
      password: Type.Optional(text),
      code: Type.Optional(text),
    }),
    response: ok,
  },
  "DELETE /api/v1/remotes/{label}": {
    response: Type.Object({ ok: flag, warning: nullable }),
  },
  "POST /api/v1/remotes/{label}/sync": {
    request: Type.Object(
      { preview: Type.Optional(text), signature: Type.Optional(text) },
      {
        additionalProperties: false,
        description: "Send {} to preview, then preview and signature to apply.",
      },
    ),
    response: Type.Union([
      Type.Object({
        ...confirmation,
        items: Type.Array(
          Type.Object({
            item: text,
            before: Type.Unknown(),
            after: Type.Unknown(),
            status: text,
            reason: text,
          }),
        ),
      }),
      Type.Object({
        results: Type.Array(Type.Object({ item: text, status: text })),
      }),
    ]),
  },
};
