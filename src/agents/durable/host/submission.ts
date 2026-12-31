// Normal admission and post-clear replay share the same submission format.
import type { ImageContent } from "@earendil-works/pi-ai";
import type { SubmissionDraft } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { Opened } from "./open.ts";
import type { DurableHost } from "./host.ts";
import { needsSafetyReview } from "../../../shared/message_origins";
import { runtime } from "./load.ts";

export interface Held {
  requestId: string;
  content: string;
  images?: readonly ImageContent[];
  note: boolean;
}

/** One send as a submission: an input, or a note written as a user message. */
export function draft(held: Held): SubmissionDraft {
  const content = held.images?.length
    ? [{ type: "text" as const, text: held.content }, ...held.images]
    : held.content;
  return held.note
    ? {
        type: "write",
        requestId: held.requestId,
        entry: {
          kind: "recurse.note",
          model: [{ role: "user", content, timestamp: Date.now() }],
        },
      }
    : {
        type: "input",
        content,
        requestId: held.requestId,
        // Invariant: input waits for the next boundary; only Stop then Send
        // (send interrupt) cuts a reply at once.
        whenBusy: "steer",
      };
}

export async function submitInput(
  host: DurableHost,
  cid: string,
  { conversation }: Opened,
  item: Held,
  existing: boolean,
) {
  // Outside input and its notes each pass the review check in their own
  // admission commit. A refusal never acknowledges pending notes.
  const reviewed = needsSafetyReview(item.requestId.split(":")[1] ?? "");
  const admit = async (entry: Held) =>
    reviewed
      ? (await runtime()).submitReviewed(
          conversation,
          draft(entry),
          () => host.reviewDisabled || host.safetyRequestedOff(cid),
          context,
        )
      : (await conversation.submit(draft(entry), context)).id;
  const acknowledge =
    !item.note && !existing
      ? await host.deps.deliverNotes?.(
          cid,
          async (text, id) =>
            (await admit({
              requestId: `op:platform::${id}`,
              content: text,
              note: true,
            })) !== null,
        )
      : undefined;
  if (acknowledge === false) return null;
  const submission = await admit(item);
  if (submission !== null && acknowledge) await acknowledge();
  return submission;
}
