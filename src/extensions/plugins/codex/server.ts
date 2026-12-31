// Codex transforms the captured history and sends a saved checkpoint as one Responses item.
import type { PluginServer } from "recurse/plugin";
import { filterCodexReplay } from "./codex-replay";
import { compact } from "./compaction";
import { detailedReasoningSummary } from "./reasoning-summary";

const PROVIDER = "openai-codex";
const REJECTED = /encrypted content for item (\S+) could not be verified/i;

export default function codex(plugin: PluginServer) {
  plugin.wrap(
    "model.compact",
    (next) => (request) =>
      request.model.provider === PROVIDER
        ? compact(request, plugin.signal)
        : next(request),
  );
  plugin.wrap("model.request", (next) => (request) => {
    const { model, purpose, context, options, checkpoint } = request;
    if (model.provider !== PROVIDER || purpose === "summary")
      return next(request);
    const item = checkpoint?.item;
    const block =
      item &&
      `<codex-compaction-item>${JSON.stringify(item)}</codex-compaction-item>`;
    const stream = next({
      ...request,
      context: {
        ...context,
        messages: filterCodexReplay(
          context.messages,
        ) as typeof context.messages,
      },
      checkpoint: checkpoint && block ? { ...checkpoint, block } : undefined,
      options: {
        ...options,
        onPayload: async (payload, actual) => {
          const changed =
            (await options?.onPayload?.(payload, actual)) ?? payload;
          const body =
            purpose === "turn"
              ? detailedReasoningSummary(changed, actual)
              : changed;
          if (
            !block ||
            actual.provider !== PROVIDER ||
            !body ||
            typeof body !== "object" ||
            !("input" in body) ||
            !Array.isArray(body.input)
          )
            return body;
          const input = body.input.slice();
          const at = input.findIndex(
            (entry) =>
              entry?.role === "user" && entry.content?.at(-1)?.text === block,
          );
          if (at < 0) return body;
          input[at] = item;
          return { ...body, input };
        },
      },
    });
    if (checkpoint && purpose === "turn") {
      void stream.result().then(
        (message) => {
          if (
            message.stopReason === "error" &&
            REJECTED.exec(message.errorMessage ?? "")?.[1] ===
              checkpoint.item.id
          )
            checkpoint.reject(message);
        },
        () => undefined,
      );
    }
    return stream;
  });
}
