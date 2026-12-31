// Stored user-interrupted replies (stopReason "interrupted", written by
// Recurse's earlier Pi patch) replay as context in a form providers accept:
// unfinished tool calls are dropped, and only Anthropic and OpenAI Responses
// replay signed thinking; other thinking becomes text or is dropped.
import type {
  Api,
  AssistantMessage,
  Context,
  Model,
  Models,
} from "@earendil-works/pi-ai";
import { withCurrentToolNames } from "../../permissions";

type AnyModel = Model<Api>;

type Block = AssistantMessage["content"][number];

const RESPONSES = new Set(["openai-responses", "openai-codex-responses"]);

/** Responses reasoning replays only once encrypted_content has arrived. */
function encrypted(signature: string): boolean {
  try {
    return !!JSON.parse(signature).encrypted_content;
  } catch {
    return false;
  }
}

function replayable(message: AssistantMessage, model: AnyModel): Block[] {
  const same =
    message.provider === model.provider &&
    message.api === model.api &&
    message.model === model.id;
  const anthropic = same && model.api === "anthropic-messages";
  const responses = same && RESPONSES.has(model.api);
  return message.content.flatMap((block, index): Block[] => {
    if (block.type === "toolCall") return [];
    if (block.type !== "thinking") return [block];
    if (!anthropic && !responses) return [];
    const followed = message.content
      .slice(index + 1)
      .some((next) => next.type === "text" && next.text.length > 0);
    const signature = block.thinkingSignature;
    const signed = !!signature && (!responses || encrypted(signature));
    if ((anthropic || followed) && signed) return [block];
    return !block.redacted && block.thinking
      ? [{ type: "text", text: block.thinking }]
      : [];
  });
}

function replayContext(context: Context, model: AnyModel): Context {
  const interrupted = (message: Context["messages"][number]) =>
    message.role === "assistant" &&
    (message.stopReason as string) === "interrupted";
  if (!context.messages.some(interrupted)) return context;
  return {
    ...context,
    messages: context.messages.map((message) =>
      interrupted(message)
        ? {
            ...(message as AssistantMessage),
            content: replayable(message as AssistantMessage, model),
          }
        : message,
    ),
  };
}

const METHODS = new Set([
  "stream",
  "streamSimple",
  "complete",
  "completeSimple",
]);

/** Models whose requests replay stored interrupted replies safely. */
export function withReplayableInterruptions<T extends Models>(models: T): T {
  return new Proxy(models, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (typeof value !== "function") return value;
      if (!METHODS.has(key as string)) return value.bind(target);
      return (model: AnyModel, context: Context, ...rest: unknown[]) =>
        value.call(target, model, replayContext(context, model), ...rest);
    },
  });
}

/** Replay current tool names, including on Durable's own fallback summarizer. */
export function withCurrentToolNamesReplayed<T extends Models>(
  models: T,
  fallbackSummary: (
    messages: Context["messages"],
    session?: string,
  ) => Promise<Context["messages"]>,
): T {
  return new Proxy(models, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (typeof value !== "function") return value;
      if (!METHODS.has(key as string)) return value.bind(target);
      if (key === "completeSimple")
        return async (
          model: AnyModel,
          context: Context,
          options?: { sessionId?: string },
        ) =>
          value.call(
            target,
            model,
            {
              ...context,
              messages: await fallbackSummary(
                context.messages,
                options?.sessionId,
              ),
            },
            options,
          );
      return (model: AnyModel, context: Context, ...rest: unknown[]) => {
        const messages = context.messages.map(withCurrentToolNames);
        const renamed = messages.some(
          (message, index) => message !== context.messages[index],
        );
        return value.call(
          target,
          model,
          renamed ? { ...context, messages } : context,
          ...rest,
        );
      };
    },
  });
}
