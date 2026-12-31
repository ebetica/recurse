// The same notices reach server subscribers and HTTP streams.
import { Type, type Static } from "typebox";

const agent = Type.String();
const run = {
  agent,
  conversation: Type.String(),
  run: Type.Optional(Type.String()),
};
const notice = Type.Union([
  Type.Object({ type: Type.Literal("agent.started"), ...run }),
  Type.Object({
    type: Type.Literal("agent.finished"),
    ...run,
    aborted: Type.Boolean(),
  }),
  Type.Object({
    type: Type.Union([
      Type.Literal("agent.created"),
      Type.Literal("agent.deleted"),
      Type.Literal("agent.restored"),
      Type.Literal("agent.renamed"),
      Type.Literal("agent.moved"),
      Type.Literal("message.arrived"),
    ]),
    agent,
  }),
  Type.Object({ type: Type.Literal("setting.changed") }),
]);
export type RecurseEvent = Static<typeof notice>;

export const eventRoutes = {
  "GET /api/v1/events": {
    raw: true as const,
    query: Type.Object({ agent: Type.Optional(agent) }),
    response: Type.Union(
      [Type.Object({ type: Type.Literal("refresh") }), notice],
      {
        description:
          "Server-sent events. Each connection starts with refresh: read the current lists again, since missed events (including deletions) are not replayed. A slow reader can also receive refresh instead of pending events. The agent filter includes descendants and excludes settings. Read the affected agent or settings for current values.",
      },
    ),
  },
};
