// One SSE event replaces the previous reply snapshot, including on reconnect.
import { Type } from "typebox";
const ok = Type.Object({ ok: Type.Literal(true) });
export const messageRoutes = {
  "GET /api/v1/agents/{id}/events": {
    raw: true as const,
    response: Type.Object(
      {
        running: Type.Boolean(),
        replies: Type.Array(
          Type.Object({
            id: Type.String(),
            text: Type.String(),
            live: Type.Boolean(),
          }),
        ),
        calls: Type.Array(
          Type.Object({ id: Type.String(), tool: Type.String() }),
        ),
      },
      {
        description:
          "Server-sent events. Each reply event replaces the recent assistant texts and tool calls, including unfinished ones. Use call ids with /tool-calls/{call}. On reconnect the stream sends the latest state again and does not replay missed events.",
      },
    ),
  },
  "DELETE /api/v1/agents/{id}/messages/{message}": { response: ok },
  "POST /api/v1/agents/{id}/messages/{message}/retry": { response: ok },
  "GET /api/v1/agents/{id}/tool-calls/{call}": {
    response: Type.Object({
      id: Type.String(),
      tool: Type.String(),
      status: Type.String(),
      input: Type.Unknown(),
      result: Type.Unknown(),
      update: Type.Unknown(),
    }),
  },
};
