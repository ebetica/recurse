// Agent changes, conversation inspection and literal transcript searches.
import { Type } from "typebox";
import { EFFORT_MAX_LEVEL, EFFORT_MIN_LEVEL } from "../effort_levels";

const parent = Type.Union([Type.String({ minLength: 1 }), Type.Null()]);
const id = Type.String();
const text = Type.Optional(Type.String());
const flag = Type.Optional(Type.Boolean());
const count = Type.Union([Type.Number(), Type.Null()]);
const counts = Type.Object({
  input: Type.Number(),
  output: Type.Number(),
  cache_read: Type.Number(),
  cache_write: Type.Number(),
});
const role = Type.Union([
  Type.Literal("user"),
  Type.Literal("assistant"),
  Type.Literal("agent"),
  Type.Literal("tool"),
  Type.Literal("tool-result"),
]);
export const agentRoutes = {
  "PATCH /api/v1/agents/{id}": {
    request: Type.Object(
      {
        title: text,
        model: Type.Optional(
          Type.String({
            minLength: 1,
            description:
              "Model for the next message. Choose either model or effort.",
          }),
        ),
        effort: Type.Optional(
          Type.Integer({
            minimum: EFFORT_MIN_LEVEL,
            maximum: EFFORT_MAX_LEVEL,
          }),
        ),
        permissions: Type.Optional(
          Type.Union([
            Type.String({
              minLength: 1,
              description: "A named permission set.",
            }),
            Type.Object(
              {
                remove: Type.Object(
                  {
                    field: Type.Union([
                      Type.Literal("tools"),
                      Type.Literal("environments"),
                      Type.Literal("folders"),
                      Type.Literal("messages"),
                      Type.Literal("websites"),
                    ]),
                    entry: text,
                  },
                  { additionalProperties: false },
                ),
              },
              { additionalProperties: false },
            ),
          ]),
        ),
        safety_review: flag,
        parent: Type.Optional(parent),
        taken_over: flag,
      },
      { minProperties: 1, additionalProperties: false },
    ),
    response: Type.Object({ id }),
  },
  "DELETE /api/v1/agents/{id}": {
    response: Type.Object({ id, deleting: Type.Literal(true) }),
  },
  "POST /api/v1/agents/{id}/stop": {
    request: Type.Object(
      {
        run_id: Type.Optional(
          Type.String({
            minLength: 1,
            description:
              "Stop only this run. Omit for the current run or idle background processes.",
          }),
        ),
      },
      { additionalProperties: false },
    ),
    response: Type.Object({ id, stopped: Type.Boolean() }),
  },
  "POST /api/v1/agents/{id}/clear": {
    response: Type.Object({
      id,
      action: Type.Literal("clear"),
      queued: Type.Boolean(),
    }),
  },
  "POST /api/v1/agents/{id}/side-conversations": {
    request: Type.Object({ question: text }),
    response: Type.Object({
      id,
      message_id: Type.Union([Type.String(), Type.Null()]),
    }),
  },
  "POST /api/v1/agents/{id}/promote": {
    response: Type.Object({ id, promoting: Type.Literal(true) }),
  },
  "GET /api/v1/agents/{id}/prompt": {
    query: Type.Object({
      offset: Type.Optional(
        Type.Integer({
          minimum: 0,
          description: "Message cursor. Omit for the latest model request.",
        }),
      ),
    }),
    response: Type.Object({
      system: Type.String(),
      request: Type.Optional(Type.Unknown()),
      capture_status: text,
      model: Type.Optional(Type.Union([Type.String(), Type.Null()])),
      message: text,
      driving: text,
    }),
  },
  "GET /api/v1/agents/{id}/usage": {
    response: Type.Object({
      context: Type.Object({
        model: Type.String(),
        used_tokens: count,
        context_window: count,
        unused_tokens: count,
      }),
      tokens: Type.Object({
        own: counts,
        live_subagents: counts,
        deleted_subagents: counts,
        total: counts,
        since: Type.Union([Type.Number(), Type.Null()]),
      }),
    }),
  },
  "GET /api/v1/search": {
    query: Type.Object({
      q: Type.String(),
      or: Type.Optional(
        Type.Array(Type.String(), {
          description: "Repeat or for each alternative.",
        }),
      ),
      target: Type.Optional(
        Type.String({
          description: "Agent to search. Set all=true instead for all agents.",
        }),
      ),
      tree: flag,
      all: flag,
      deleted: flag,
      conversation: flag,
      role: Type.Optional(role),
      since: text,
      until: text,
      cursor: text,
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
    }),
    response: Type.Object({
      hits: Type.Array(
        Type.Object({
          agent: Type.String(),
          cid: Type.String(),
          entry: Type.Number(),
          time: Type.Number(),
          role,
          snippet: Type.String(),
          path: Type.String(),
          line: Type.Number(),
        }),
      ),
      truncated: Type.Boolean(),
      next_cursor: text,
    }),
  },
};
export const restoreRequest = Type.Object(
  { parent: Type.Optional(parent) },
  { additionalProperties: false },
);
