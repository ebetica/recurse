// Read the completed item from Pi's stream rather than opening a second copy of the response.
import type { Points } from "recurse/plugin";

type Item = NonNullable<Awaited<ReturnType<Points["model.compact"]>>>;
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export async function compact(
  { send }: Parameters<Points["model.compact"]>[0],
  signal: AbortSignal,
): Promise<Item | undefined> {
  let completed = false;
  const items: Item[] = [];
  const sent = await send({
    signal,
    transport: "sse",
    headers: { "x-codex-beta-features": "remote_compaction_v2" },
    onPayload(payload) {
      if (!record(payload) || !Array.isArray(payload.input))
        throw Error("Missing Codex compaction input");
      return {
        ...payload,
        input: [...payload.input, { type: "compaction_trigger" }],
      };
    },
    onProviderStreamEvent(event) {
      if (!record(event)) return;
      if (event.type === "response.completed") completed = true;
      if (event.type !== "response.output_item.done" || !record(event.item))
        return;
      const { type, id, encrypted_content } = event.item;
      if (
        type === "compaction" &&
        typeof encrypted_content === "string" &&
        typeof id === "string"
      )
        items.push({ type, encrypted_content, id });
    },
  }).then(
    () => true,
    () => false,
  );
  return sent && completed && items.length === 1 ? items[0] : undefined;
}
