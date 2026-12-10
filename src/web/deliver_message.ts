// @tla specs/tla/conversation/ConversationRun.tla: Admit deduplicates before interrupt.
// One content delivery path for the composer, remote sends and API v1.
// Startup rejects admission with a retryable response before resolving ids.
import type { Delivered } from "../shared/api/index";
import { pyStrip } from "../auth";
import { deliverRelayed, CLIENT_KEY_RE } from "../agents/supervisor/delivery";
import { pyTruthy } from "../agents/runtime";
import { agentMarked, authMethod, callerAgent } from "./request_auth";
import { guestOf, scopedSender } from "./request";
import { guestUnsafeReason } from "../auth";
import { requireActReach, traceMessage } from "./permission_checks";
import { HttpError, type Exchange } from "./router";
import type { ConversationsRoutesDeps } from "./conversations";

type Rec = Record<string, unknown>;
type Relay = { sender: string; title: string | null } | null;

export interface LiveSteerDeps {
  readonly nodes: { node(cid: string): { piStatus(): string | null } };
  liveRunId(cid: string): string | null;
}

/**
 * Why a scoped caller may not act on an agent: safety review is off, or, for a
 * guest (`permissions` given), it isn't guest-safe. Guest saves use this too.
 */
export function scopedRefusal(
  safety: { safety_off?: unknown; safety_off_active?: unknown } | null,
  permissions?: unknown,
): string | null {
  if (safety?.safety_off || safety?.safety_off_active)
    return "safety review is off for this agent";
  return permissions === undefined ? null : guestUnsafeReason(permissions);
}

/** Read the live run state before admitting a message. */
export function createLiveSteerCheck(deps: LiveSteerDeps) {
  const messageIsLiveSteer = (cid: string): boolean => {
    if (deps.liveRunId(cid) === null) return false;
    try {
      const status = deps.nodes.node(cid).piStatus();
      return status !== null && status !== "interrupting";
    } catch {
      return false;
    }
  };
  return messageIsLiveSteer;
}

/** Reuse the same admission, interrupt and sender rules on both HTTP routes. */
export function createMessageSender(
  deps: ConversationsRoutesDeps,
  uploadsAvailable: (cid: string, ids: string[]) => Promise<boolean>,
  messageIsLiveSteer: (cid: string) => boolean,
) {
  return async (
    cid: string,
    body: Rec,
    ex: Exchange,
    relayed: Relay = null,
  ): Promise<Delivered> => {
    deps.requireActionReady();
    const { store } = deps;
    // Invariant: reach is refused before existence, so a narrowed caller
    // cannot tell an out-of-reach agent from a missing one.
    if (relayed === null)
      requireActReach(ex, cid, (id) => store.load(id, { withPending: false }));
    const conv = store.load(cid);
    if (!pyTruthy(conv)) throw new HttpError(404);
    const content = pyStrip(body.content as string);
    const rawIds = body.attachment_ids ?? [];
    if (
      !Array.isArray(rawIds) ||
      rawIds.length > 50_000 ||
      rawIds.some((value) => typeof value !== "string")
    )
      throw new HttpError(422, "invalid attachment references");
    const attachmentIds = [...new Set(rawIds as string[])];
    if (attachmentIds.length && !(await uploadsAvailable(cid, attachmentIds)))
      throw new HttpError(422, "attachment is unavailable");
    // Invariant: A retry with the same client key replays its first ack.
    const clientMessageId = body.client_message_id ?? null;
    if (
      clientMessageId !== null &&
      (typeof clientMessageId !== "string" ||
        !CLIENT_KEY_RE.test(clientMessageId))
    )
      throw new HttpError(422, "invalid client_message_id");
    let interrupted = false;
    const interrupt = pyTruthy(body.interrupt)
      ? {
          interrupt: true,
          onInterrupt: (stopped: boolean) => {
            interrupted = stopped;
          },
        }
      : {};
    const relay =
      relayed ??
      (typeof ex.state.backend_agent === "string"
        ? { sender: ex.state.backend_agent, title: null }
        : null);
    const sender = callerAgent(ex);
    // Invariant: a scoped caller's (API key or guest) message is service
    // input, never the operator's, and is refused while the agent's safety
    // review is off. A guest may message only an agent that is guest-safe now.
    const scoped = scopedSender(ex);
    const refusal = scoped
      ? scopedRefusal(
          deps.nodes.node(cid).safetyState(),
          guestOf(ex) ? (conv!.permissions ?? {}) : undefined,
        )
      : null;
    if (refusal !== null) throw new HttpError(403, refusal);
    // Invariant: Unresolved agent provenance never becomes operator input.
    if (
      !relay &&
      !scoped &&
      agentMarked(ex) &&
      (authMethod(ex) === "backend-key" ||
        !sender ||
        store.load(sender) === null)
    )
      throw new HttpError(403, "sender agent is unavailable");
    if (!relay)
      traceMessage(ex, cid, (id) => store.load(id, { withPending: false }));
    const send = () =>
      relay
        ? deliverRelayed(
            deps.delivery,
            cid,
            content,
            relay,
            clientMessageId as string | null,
            pyTruthy(body.interrupt),
          )
        : deps.delivery.deliver(cid, content, {
            requestLegacyRun: false,
            ...interrupt,
            attachmentIds,
            clientMessageId: clientMessageId as string | null,
            ...(scoped
              ? { origin: "service", ...scoped }
              : sender !== null
                ? { source: "spawn", sender }
                : { origin: "operator" }),
          });
    const statusOf = () => (store.load(cid) ?? conv!).status;
    if (pyTruthy(body.interrupt)) {
      // Invariant: Serialized admission deduplicates before stopping any run.
      const mid = await send();
      if (mid === null) throw new HttpError(404);
      deps.delivery.requestRun(cid);
      return {
        ok: true,
        status: statusOf(),
        message_id: mid,
        ...(!relay ? { interrupted } : {}),
      };
    }
    const steer = messageIsLiveSteer(cid);
    const mid = await send();
    if (mid === null) throw new HttpError(404);
    deps.delivery.requestRun(cid);
    return { ok: true, status: statusOf(), message_id: mid, steer };
  };
}
