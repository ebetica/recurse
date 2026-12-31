// Side conversations share the parent session. Compaction reads its clock without advancing it.
import type { PluginServer } from "recurse/plugin";
import { applyTimestamps, createTimestampState } from "./timestamps";

export default function modelClock(plugin: PluginServer) {
  const clocks = new WeakMap<object, ReturnType<typeof createTimestampState>>();
  plugin.wrap("model.request", (next) => (request) => {
    const { purpose, session, context, now } = request;
    if (purpose !== "turn" && purpose !== "compaction") return next(request);
    let clock = clocks.get(session);
    if (!clock) {
      clock = createTimestampState();
      clocks.set(session, clock);
    }
    const state =
      purpose === "turn"
        ? clock
        : { stamps: new Map(clock.stamps), lastSeenMs: clock.lastSeenMs };
    const messages = applyTimestamps(context.messages, state, now);
    return next({ ...request, context: { ...context, messages } });
  });
}
