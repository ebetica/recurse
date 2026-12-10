// Reads of an open conversation for the inspector and turn views: the latest
// captured request, tool payloads, context usage, and stored entries by id.
import type { ThinkingText, TurnPrompt } from "../../../shared/inspector_types";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { EntryId } from "@earendil-works/pi-durable";
import type { DurableHost } from "./host.ts";
import { modelResponse } from "../../view/model_response";
import { runtime } from "./load.ts";
import { slowSpan } from "../../../observability/slow-span";

type Rec = Record<string, unknown>;

/**
 * The inspector's view of a Durable conversation: the system messages and
 * the whole request of its latest model call, exactly as captured.
 */
export async function prompt(
  host: DurableHost,
  cid: string,
  includeSafetyReview: boolean,
): Promise<Rec> {
  const conv = host.deps.load(cid);
  const view = {
    system: "",
    backend: "durable",
    model: conv === null ? null : host.deps.settings(conv)[0],
  };
  const opened = await host.open(cid);
  const { conversationTitleCapture } = await import("../conversation_title");
  const naming = await conversationTitleCapture(
    opened.harness,
    opened.conversation,
  );
  const review = includeSafetyReview
    ? await opened.reviewCaptures.latest(cid)
    : undefined;
  const safety_review = review ? JSON.parse(review.json) : undefined;
  const capture = await opened.captures.latest(cid);
  if (capture === undefined)
    return {
      ...view,
      naming,
      safety_review,
      capture_status: host.isRunning(cid) ? "pending" : "unavailable",
    };
  const request = slowSpan("request_capture_decode", cid, () =>
    JSON.parse(capture.json),
  ) as {
    context: { systemPrompt?: string; messages: Rec[] };
  };
  return {
    ...view,
    naming,
    safety_review,
    system: request.context.systemPrompt ?? "",
    system_messages: request.context.messages.filter(
      (message) => message.role === "system",
    ),
    capture_status: "captured",
    request,
  };
}

/** Full payloads, addressed by their existing tool task identity. */
export async function toolDetails(
  host: DurableHost,
  cid: string,
  artifactId: string,
  includeOperatorFailure = false,
): Promise<Rec | null> {
  const { harness, conversation } = await host.open(cid);
  const { toolDetails } = await import("../tool_details.ts");
  const artifact = await toolDetails(
    harness,
    conversation,
    await host.live(cid),
    artifactId,
    context,
    includeOperatorFailure,
  );
  return artifact === null
    ? null
    : {
        ...artifact,
        raw_url: `/api/conversations/${encodeURIComponent(cid)}/tool-details/${artifactId}/raw`,
      };
}

/** One 64-entry usage page and the latest bounded request capture. */
export async function contextUsage(
  host: DurableHost,
  cid: string,
): Promise<Rec> {
  const { conversation, captures } = await host.open(cid);
  const page = await conversation.entries({}, 64, undefined, context);
  for (const entry of page.items) {
    if (entry.kind === "pi.compaction") break;
    if (entry.kind !== "pi.assistant") continue;
    const message = entry.model?.[0] as Rec | undefined;
    const usage = message?.usage as Rec | undefined;
    const { promptTokens, estimateRequestTokens, assistantContextUsage } =
      await import("../../runtime/context_usage.ts");
    const used = promptTokens(usage);
    const capture = await captures.latest(cid);
    return {
      estimated_tokens:
        used !== null && capture !== undefined
          ? estimateRequestTokens(capture.json, used)
          : null,
      usage: assistantContextUsage(message),
    };
  }
  return { usage: null };
}

/** One entry of the conversation by id, or undefined. */
async function entry(host: DurableHost, cid: string, id: number) {
  if (!Number.isSafeInteger(id) || id < 0) return undefined;
  const { conversation } = await host.open(cid);
  const at = id as EntryId;
  const page = await conversation.entries(
    { minEntryId: at, maxEntryId: at },
    1,
    undefined,
    context,
  );
  return page.items[0];
}

/** Full thinking of the reply at entry `offset`, or the live answer at -1. */
export async function thinking(
  host: DurableHost,
  cid: string,
  offset: number,
  liveRow?: string,
): Promise<ThinkingText | null> {
  const { thinkingText, thinkingKey } = await runtime();
  const live = offset === -1 ? await host.live(cid) : undefined;
  const message =
    offset === -1
      ? live?.generation?.message
      : (await entry(host, cid, offset))?.model?.[0];
  if (
    liveRow !== undefined &&
    (!message || liveRow !== thinkingKey(live?.run?.taskId, message as Rec))
  )
    return null;
  const text =
    (message as Rec | undefined)?.role === "assistant"
      ? thinkingText(message)
      : null;
  return text === null && liveRow === undefined
    ? null
    : { text, live: offset === -1 };
}

/** The stored model input or reply, addressed by Durable entry id. */
export async function turnPrompt(
  host: DurableHost,
  cid: string,
  offset: number,
): Promise<TurnPrompt | null> {
  const message = (await entry(host, cid, offset))?.model?.[0] as
    | Rec
    | undefined;
  if (message?.role !== "user" && message?.role !== "assistant") return null;
  const content = message.content;
  const text =
    typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content
            .filter((part: Rec) => part.type === "text")
            .map((part: Rec) => String(part.text ?? ""))
            .join("")
        : "";
  const { providerUsage } = await import("../../../tool_projection/__init__");
  return {
    driving: message.role === "user" ? text : "",
    message: text,
    system: "",
    role: message.role,
    input_source: "stored",
    steering: false,
    empty: !text,
    ...(message.role === "assistant"
      ? {
          usage: providerUsage(message),
          model_response: modelResponse(message),
        }
      : {}),
  };
}
