// Replay only while work continues. The host owns the deadline shared with idle compaction.
import {
  CACHE_WARMING_MAX_AGE_MS,
  evaluateCacheWarming,
  isCacheWarmingReplayable,
} from "@earendil-works/pi-ai";
import type { PluginServer } from "recurse/plugin";

export default function cacheWarming(plugin: PluginServer) {
  plugin.wrap("model.request", (next) => (request) => {
    if (request.purpose !== "turn") return next(request);
    return next({
      ...request,
      cache: {
        signal: plugin.signal,
        maxAgeMs: CACHE_WARMING_MAX_AGE_MS,
        replayable: isCacheWarmingReplayable,
        refresh(model, tokens) {
          if (
            evaluateCacheWarming(model, tokens, "streaming").action !== "warm"
          )
            return undefined;
          // Pi's refresh helper also changes disableContinuation.
          return {
            options: { maxTokens: 1, maxRetries: 0 },
            recordUsage: true,
          };
        },
      },
    });
  });
}
