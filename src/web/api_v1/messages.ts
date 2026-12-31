// Reply snapshots use the same subscription and bounded view as the page.
import type { ApiReply } from "../../shared/api";
import { SSE_PAGE_LIMIT } from "../../agents/view";
import { HttpError, type Router, type Exchange } from "../router";
import { v1, type AgentDeps } from "./agents";
import { endpoint } from "./endpoint";

type Reply = ApiReply<"GET /api/v1/agents/{id}/events">["frame"];
export function registerMessageRoutes(
  router: Router,
  {
    reads,
    readToolDetail,
    changeMessage,
    readAgent,
    act,
    owner,
    events,
  }: AgentDeps["conversationRoutes"],
) {
  const change = (ex: Exchange, retry: boolean) => {
    const id = act(ex);
    return changeMessage(id, ex.params.message!, retry);
  };
  router.api(
    "DELETE /api/v1/agents/{id}/messages/{message}",
    v1((ex) => change(ex, false)),
  );
  router.api(
    "POST /api/v1/agents/{id}/messages/{message}/retry",
    v1((ex) => change(ex, true)),
  );
  router.api(
    "GET /api/v1/agents/{id}/tool-calls/{call}",
    v1(async (ex) => {
      const id = ex.params.call!;
      const detail = await readToolDetail(readAgent(ex), id, owner(ex));
      const value = (event: unknown) =>
        (event as { payload: { value: unknown } } | null)?.payload.value ??
        null;
      return {
        id,
        tool: String(detail.tool_name),
        status: String(detail.status),
        input: value(detail.input),
        result: value(detail.result),
        update: value(detail.latest_update),
        ...(detail.safety_review_failure
          ? { safety_review_failure: detail.safety_review_failure }
          : {}),
      };
    }),
  );
  router.raw(
    "GET /api/v1/agents/{id}/events",
    endpoint(async (ex) => {
      const id = readAgent(ex);
      return events(ex, id, async () => {
        readAgent(ex);
        const page = await reads.readViewWindow(id, {
          after: null,
          before: null,
          limit: SSE_PAGE_LIMIT,
          since: null,
          instance: null,
          textDeltas: false,
          owner: false,
        });
        if (page.status !== "ready")
          throw new HttpError(503, "conversation not ready");
        const reply: Reply = {
          running: !!page.active_run,
          replies: [],
          calls: [],
        };
        for (const row of page.blocks) {
          if (row.role === "assistant" && row.kind === "text")
            reply.replies.push({
              id: row.id,
              text: row.text,
              live: row.live,
            });
          if (row.artifact_id && row.name)
            reply.calls.push({ id: row.artifact_id, tool: row.name });
        }
        return [
          200,
          new TextEncoder().encode(
            `event: reply\ndata: ${JSON.stringify(reply)}\n\n`,
          ),
        ];
      });
    }),
    { longRunning: true },
  );
}
