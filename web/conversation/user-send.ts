// Foreground user messages start here so enqueueing always applies the
// thread scroll policy supplied by the app. Retries and restored outbox entries
// use the transport directly, without starting another viewport jump.
import { backendFor } from "../backends/backend.js";
import { parseConversationId } from "../backends/conversation-id/index.js";

let applySendScroll: (recipient: string | null) => void;

export function configureUserSendScroll(
  prepare: (recipient: string | null) => void,
): void {
  applySendScroll = prepare;
}

type DeliveryOptions = Parameters<ReturnType<typeof backendFor>["jpost"]>[2];
type UserMessage = {
  content: string;
  client_message_id?: string;
  attachment_ids?: string[];
};

/** Start foreground work only after applying the recipient's scroll policy. */
export function startUserSend<T>(
  recipient: string | null,
  enqueue: () => T,
): T {
  applySendScroll(recipient);
  return enqueue();
}

/** Deliver a new foreground message without a browser-side outbox. */
export function sendUserMessage(
  recipient: string,
  body: UserMessage,
  options?: DeliveryOptions,
): Promise<Response> {
  return startUserSend(recipient, () =>
    deliverQueuedUserMessage(recipient, body, options),
  );
}

/** Transport for existing composer jobs and persisted comment attempts only. */
export function deliverQueuedUserMessage(
  recipient: string,
  body: UserMessage,
  options?: DeliveryOptions,
): Promise<Response> {
  return backendFor(recipient).call(
    "POST /api/conversations/{cid}/deliver",
    {
      params: { cid: parseConversationId(recipient).cid },
      body,
      ...(options?.timeoutMs
        ? { init: { signal: AbortSignal.timeout(options.timeoutMs) } }
        : {}),
    },
    options,
  );
}

/** Stop is not a user message and must never change thread scrolling. */
export function deliverStop(
  recipient: string,
  body: { stop_id: string; run_id?: string },
): Promise<Response> {
  return backendFor(recipient).call(
    "POST /api/conversations/{cid}/deliver",
    { params: { cid: parseConversationId(recipient).cid }, body },
    { availability: "core" },
  );
}
