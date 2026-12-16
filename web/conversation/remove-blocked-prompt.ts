// Ask the conversation's server to leave the newest blocked prompt, and the
// failed turns since the last reply, out of later model requests.
import { backendFor } from "../backends/index.js";
import { parseConversationId } from "../backends/conversation-id/index.js";
import { requestUiStatus } from "../ui-events.js";
import type { MessageEntry } from "../types.js";

/** True once the server removed it; the next view shows its notice. */
export async function removeBlockedPrompt(
  convId: string,
  session: string,
  reply: MessageEntry,
): Promise<boolean> {
  const response = await backendFor(convId)
    .call("POST /api/conversations/{cid}/remove-blocked-prompt", {
      params: { cid: parseConversationId(convId).cid },
      body: { session, reply: reply.offset },
    })
    .catch(() => null);
  if (response?.ok) return true;
  const detail =
    response?.status === 409
      ? (
          (await response.json().catch(() => null)) as {
            detail?: unknown;
          } | null
        )?.detail
      : undefined;
  requestUiStatus(
    typeof detail === "string" && detail
      ? detail
      : "Couldn't remove the message; try again",
  );
  return false;
}
