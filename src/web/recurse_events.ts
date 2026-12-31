// Live notices only: refresh replaces replay on connect and backpressure.
import { sessionFingerprint, type OwnerAuth } from "../auth";
import type { RecurseEvents } from "../events";
import type { RecurseEvent } from "../shared/api_v1_schema/events";
import { anyAbortSignal } from "../utils";
import { conversationEvents } from "./conversation_events";
import { readableBy } from "./permission_checks";
import { authMethod, callerAgent } from "./request";
import { requireCurrentSession, sessionCookie } from "./request_auth";
import { HttpError, type Handler } from "./router";

export function recurseEvents(deps: {
  events: RecurseEvents;
  owner: OwnerAuth;
  eventRow(id: string): Record<string, unknown> | null;
  requireReady(): void;
}): Handler {
  return (ex) => {
    deps.requireReady();
    const roots = ex.url.searchParams.getAll("agent");
    const root = roots[0];
    if (roots.length > 1 || root === "")
      throw new HttpError(422, "Provide one agent id");
    const caller = callerAgent(ex);
    if (
      root &&
      (!deps.eventRow(root) || readableBy(ex, deps.eventRow)?.(root) === false)
    )
      throw new HttpError(404, "agent not found");
    const stop = new AbortController();
    const close = () => stop.abort();
    const session =
      authMethod(ex) === "cookie" && sessionFingerprint(sessionCookie(ex));
    const inScope = (agent: string, load: typeof deps.eventRow) => {
      if (readableBy(ex, load)?.(agent) === false) return false;
      if (!root) return true;
      const seen = new Set<string>();
      let id: unknown = agent;
      while (typeof id === "string" && !seen.has(id)) {
        if (id === root) return true;
        seen.add(id);
        id = load(id)?.parent;
      }
      return false;
    };
    const visible = (event: RecurseEvent, previousParent?: string) => {
      if (!("agent" in event)) return !root;
      if (event.type === "agent.deleted" && event.agent === caller) {
        close();
        return false;
      }
      if (inScope(event.agent, deps.eventRow)) return true;
      // A move out invalidates the old subtree too. Never send either parent.
      return (
        previousParent !== undefined &&
        inScope(event.agent, (id) =>
          id === event.agent
            ? { ...deps.eventRow(id), parent: previousParent }
            : deps.eventRow(id),
        )
      );
    };
    const refresh = 'data: {"type":"refresh"}\n\n';
    let pending = refresh;
    let revision = 0;
    return conversationEvents(
      null,
      async () => {
        const frames = pending;
        pending = "";
        await requireCurrentSession(ex, deps.owner);
        return [200, new TextEncoder().encode(`id: ${++revision}\n${frames}`)];
      },
      (wake) => {
        if (session) deps.owner.signedOut.addEventListener(session, close);
        const unsubscribe = deps.events.subscribe((event) => {
          if (!wake()) pending = refresh;
          else if (pending !== refresh)
            pending += `data: ${JSON.stringify(event)}\n\n`;
        }, visible);
        return () => {
          if (session) deps.owner.signedOut.removeEventListener(session, close);
          unsubscribe();
        };
      },
      anyAbortSignal([ex.request.signal, stop.signal]),
      0,
      300_000,
    );
  };
}
