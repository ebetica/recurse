// One Anthropic system message per pending batch: Pi sends each system update
// as its own wire message, so Recurse merges adjacent ones in onPayload. It
// wraps every request path (generation, compaction, review, cache warm) so a
// warm prefix matches the real request byte for byte.
import type { Models } from "@earendil-works/pi-ai";

type WireMessage = { role: string; content?: unknown };

const isUpdate = (message: WireMessage | undefined): boolean =>
  message?.role === "system" &&
  Array.isArray(message.content) &&
  Object.keys(message).length === 2;

/** Merge adjacent plain system messages; effort markers carry output_config
 * and stay separate. */
function mergeAdjacentSystem(payload: unknown): void {
  const body = payload as { messages?: WireMessage[] } | undefined;
  if (!Array.isArray(body?.messages)) return;
  const out: WireMessage[] = [];
  for (const message of body.messages) {
    const last = out.at(-1);
    if (isUpdate(message) && isUpdate(last))
      out[out.length - 1] = {
        role: "system",
        content: [
          ...(last!.content as unknown[]),
          ...(message.content as unknown[]),
        ],
      };
    else out.push(message);
  }
  body.messages = out;
}

const METHODS = new Set([
  "stream",
  "streamSimple",
  "complete",
  "completeSimple",
]);

/** Models whose Anthropic requests send one system message per batch. */
export function withOneSystemMessagePerBatch<T extends Models>(models: T): T {
  return new Proxy(models, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (typeof value !== "function") return value;
      if (!METHODS.has(key as string)) return value.bind(target);
      return (
        model: { api?: string },
        context: unknown,
        options?: { onPayload?: (p: unknown, m: unknown) => unknown },
      ) => {
        if (model.api !== "anthropic-messages")
          return value.call(target, model, context, options);
        const prior = options?.onPayload;
        return value.call(target, model, context, {
          ...options,
          onPayload: (payload: unknown, actual: unknown) => {
            mergeAdjacentSystem(payload);
            return prior?.(payload, actual);
          },
        });
      };
    },
  });
}
