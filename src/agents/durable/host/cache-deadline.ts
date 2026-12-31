// One cache deadline runs either the turn's refresh or idle compaction.
// Bounded timer/admission policy: specs/tla/conversation/ConversationRun.tla.
/*
 * Copyright (c) 2025 Mario Zechner, MIT.
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 * The above copyright notice and this permission notice shall be included in
 * all copies or substantial portions of the Software.
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
 * THE SOFTWARE.
 */
import { copyJson } from "@earendil-works/chord/json";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import {
  getPromptCacheTtlMs,
  getCacheWarmingDelayMs,
  type Api,
  type AssistantMessage,
  type Context,
  type Model,
  type ModelsSimpleStreamOptions,
} from "@earendil-works/pi-ai";
import type { Points } from "../../../plugin";
import {
  CompactionTask,
  GenerationTask,
  defineExtension,
  hook,
  type Conversation,
} from "@earendil-works/pi-durable";
import { recordUsage } from "../../../../node_modules/@earendil-works/pi-durable/dist/harness/usage.js";

type CacheRefresh = NonNullable<
  Parameters<Points["model.request"]>[0]["cache"]
>;
// No cache TTL (Gemini, Codex, retention none): never warm; compact as if 5 min.
const NO_CACHE_IDLE_MS = 5 * 60_000;

export interface WarmingClock {
  now(): number;
  schedule(callback: () => void, delay: number): () => void;
}
const clock: WarmingClock = {
  now: Date.now,
  schedule(callback, delay) {
    const timer = setTimeout(callback, delay);
    timer.unref();
    return () => clearTimeout(timer);
  },
};

interface Run {
  model: Model<Api>;
  request: { context: Context; options: ModelsSimpleStreamOptions };
  startedAt: number;
  delay: number;
  ttl: number;
  tokens: number;
  cachedAt: number;
  responded: boolean;
  canWarm: boolean;
  cache?: CacheRefresh;
  removePlugin?: () => void;
  refreshing?: boolean;
  mode?: "warm" | "compact";
  conversationId?: Conversation["id"];
  controller: AbortController;
  cancelTimer?: () => void;
  removeAbort?: () => void;
}

export function createCacheDeadline(options: {
  failed(signal: AbortSignal, error: unknown): void;
  send(
    model: Model<Api>,
    context: Context,
    options: ModelsSimpleStreamOptions,
  ): Promise<AssistantMessage>;
  compactIdle(): boolean;
  minimumTokens(): number;
  compact(cid: string, allowed: () => boolean): Promise<unknown>;
  busy(cid: string, includeBackground?: boolean): boolean;
  current(cid: string, model: Model<Api>): boolean;
  owner(id: Conversation["id"]): string;
  conversationId(cid: string): Conversation["id"] | undefined;
  conversation(id: Conversation["id"]): Promise<Conversation>;
  clock?: WarmingClock;
  changed(cid: string): void;
  report(error: unknown): void;
  /** Records a step of specs/tla/conversation while a trace check runs. */
  modelStep?(
    model: "ConversationRun",
    action: string,
    cid: string,
    observation?: { state: Record<string, unknown> },
  ): void;
}) {
  const time = options.clock ?? clock;
  const modelStep = options.modelStep ?? (() => {});
  const runs = new Map<string, Run>();
  let closed = false;
  const cancel = (cid: string) => {
    const run = runs.get(cid);
    runs.delete(cid);
    run?.cancelTimer?.();
    run?.removeAbort?.();
    run?.removePlugin?.();
    run?.controller.abort();
  };
  const valid = (cid: string, run: Run) =>
    !closed && runs.get(cid) === run && options.current(cid, run.model);
  const enabled = (run: Run) => !!run.cache && !run.cache.signal.aborted;
  const reconcile = () => {
    for (const [cid, run] of runs) {
      if (!valid(cid, run)) {
        cancel(cid);
        continue;
      }
      const busy = options.busy(cid);
      if (run.refreshing && (!busy || !enabled(run))) {
        run.controller.abort();
        if (options.compactIdle()) continue;
      }
      const compactBusy = options.busy(cid, enabled(run));
      if (run.mode === "compact" && compactBusy) {
        cancel(cid);
        continue;
      }
      const mode =
        busy && enabled(run) && run.canWarm
          ? "warm"
          : !compactBusy &&
              options.compactIdle() &&
              run.responded &&
              run.tokens >= options.minimumTokens()
            ? "compact"
            : undefined;
      if (mode === undefined) {
        if (!busy || !options.compactIdle()) cancel(cid);
        else {
          run.cancelTimer?.();
          run.cancelTimer = undefined;
          run.mode = undefined;
        }
      } else if (mode !== run.mode) {
        run.cancelTimer?.();
        run.cancelTimer = undefined;
        run.mode = mode;
        schedule(cid, run);
      }
    }
  };
  const schedule = (cid: string, run: Run) => {
    run.cancelTimer?.();
    run.cancelTimer = undefined;
    const next = run.cachedAt + run.delay;
    const deadline = next + Math.floor((run.ttl - run.delay) / 2);
    if (!valid(cid, run) || time.now() > deadline) {
      cancel(cid);
      return;
    }
    if (run.mode === "warm" && next > run.startedAt + run.cache!.maxAgeMs) {
      run.canWarm = false;
      reconcile();
      return;
    }
    run.cancelTimer = time.schedule(
      () => {
        run.cancelTimer = undefined;
        const allowed = () =>
          valid(cid, run) &&
          options.compactIdle() &&
          run.tokens >= options.minimumTokens() &&
          !options.busy(cid, enabled(run)) &&
          time.now() <= deadline;
        if (run.mode === "compact")
          modelStep("ConversationRun", "DispatchCompact", cid);
        const work =
          run.mode === "compact"
            ? allowed()
              ? options.compact(cid, allowed).finally(() => {
                  modelStep("ConversationRun", "AdmitCompaction", cid);
                  if (runs.get(cid) === run) cancel(cid);
                })
              : Promise.resolve(cancel(cid))
            : refresh(cid, run, deadline);
        void work.catch((error) => {
          if (runs.get(cid) === run) cancel(cid);
          options.report(error);
        });
      },
      Math.max(0, next - time.now()),
    );
  };
  const refresh = async (cid: string, run: Run, deadline: number) => {
    if (
      !valid(cid, run) ||
      !run.cache ||
      !enabled(run) ||
      !options.busy(cid) ||
      time.now() > deadline
    ) {
      modelStep("ConversationRun", "Replay", cid);
      return cancel(cid);
    }
    let replay;
    try {
      replay = run.cache.refresh(run.model, run.tokens);
    } catch (error) {
      options.failed(run.cache.signal, error);
    }
    if (!replay) {
      run.canWarm = false;
      reconcile();
      return;
    }
    run.refreshing = true;
    run.controller = new AbortController();
    const { signal } = run.controller;
    let refreshed = false;
    const refreshedAt = time.now();
    try {
      const message = await options.send(run.model, run.request.context, {
        ...run.request.options,
        ...replay.options,
        signal,
      });
      if (message.stopReason !== "error" && message.stopReason !== "aborted") {
        run.cachedAt = refreshedAt;
        refreshed = true;
        const id = run.conversationId;
        if (replay.recordUsage && id !== undefined && !closed) {
          const target = await options.conversation(id);
          await target.commit(async (tx) => {
            await recordUsage(
              tx,
              id,
              "models",
              `${message.provider}/${message.responseModel ?? message.model}`,
              message.usage,
            );
            await tx.appendEntry(id, {
              kind: "recurse.cache-warm",
              data: {
                type: "usage",
                usageType: "cache_warm",
                provider: message.provider,
                model: `${message.provider}/${message.responseModel ?? message.model}`,
                usage: copyJson(message.usage, {
                  omitUndefinedProperties: true,
                }),
                at: time.now(),
              },
            });
          }, context);
          options.changed(cid);
        }
      }
    } catch {
      // Invariant: Best-effort warming never fails an agent's work.
    }
    run.refreshing = false;
    if (runs.get(cid) === run) {
      // Invariant: Failed replays cannot extend a provider cache's lifetime.
      if (!refreshed) run.canWarm = false;
      run.mode = undefined;
      if (refreshed) modelStep("ConversationRun", "Replay", cid);
      reconcile();
    }
  };
  return {
    cancel,
    reconcile,
    close() {
      closed = true;
      for (const cid of runs.keys()) cancel(cid);
    },
    capture(
      cid: string,
      capture: { method: string },
      model: Model<Api>,
      requestContext: Context,
      requestOptions?: Record<string, unknown>,
      cache?: CacheRefresh,
    ) {
      cancel(cid);
      const warm = !!cache;
      const settings = {
        state: {
          c: {
            warm,
            compact: options.compactIdle(),
            "...": 0,
          },
        },
      };
      if (!closed && !warm && !options.compactIdle())
        modelStep("ConversationRun", "Capture", cid, settings);
      if (
        closed ||
        (!warm && !options.compactIdle()) ||
        capture.method !== "streamSimple"
      )
        return;
      const signal = requestOptions?.signal as AbortSignal | undefined;
      const streamOptions = requestOptions as
        | ModelsSimpleStreamOptions
        | undefined;
      const cached = getPromptCacheTtlMs(model, streamOptions);
      const ttl = cached ?? NO_CACHE_IDLE_MS;
      const delay = getCacheWarmingDelayMs(ttl);
      if (
        signal?.aborted ||
        delay === undefined ||
        (cached === undefined && !options.compactIdle())
      )
        return;
      const request = {
        context: requestContext,
        options: { ...streamOptions, signal: undefined },
      };
      const previous = request.context.messages.findLast(
        (message) => message.role === "assistant",
      );
      const usage = previous?.role === "assistant" ? previous.usage : undefined;
      let canWarm = false;
      if (cached !== undefined && cache) {
        try {
          canWarm = cache.replayable(model, streamOptions);
        } catch (error) {
          options.failed(cache.signal, error);
        }
      }
      const run: Run = {
        model,
        request,
        ttl,
        delay,
        startedAt: time.now(),
        cachedAt: time.now(),
        responded: false,
        canWarm,
        cache,
        tokens: usage ? usage.input + usage.cacheRead + usage.cacheWrite : 0,
        conversationId: options.conversationId(cid),
        controller: new AbortController(),
      };
      runs.set(cid, run);
      if (cache) {
        const stop = () => reconcile();
        cache.signal.addEventListener("abort", stop, { once: true });
        run.removePlugin = () =>
          cache.signal.removeEventListener("abort", stop);
      }
      const aborted = () => {
        if (runs.get(cid) === run) cancel(cid);
      };
      signal?.addEventListener("abort", aborted, { once: true });
      run.removeAbort = () => signal?.removeEventListener("abort", aborted);
      const minimum = options.minimumTokens();
      modelStep("ConversationRun", "Capture", cid, {
        state: {
          c: {
            ...settings.state.c,
            tokens: run.tokens < minimum ? 0 : run.tokens === minimum ? 1 : 2,
          },
        },
      });
      reconcile();
    },
    extension: defineExtension({
      name: "recurse-cache-deadline",
      hooks: [
        hook(GenerationTask, {
          afterResponse(message, api) {
            const cid = options.owner(api.conversationId);
            const run = runs.get(cid);
            if (run) {
              run.conversationId = api.conversationId;
              run.responded = true;
              run.tokens =
                message.usage.input +
                message.usage.cacheRead +
                message.usage.cacheWrite;
              run.removeAbort?.();
              run.removeAbort = undefined;
            }
          },
        }),
        hook(CompactionTask, {
          beforeCompact(_input, api) {
            cancel(options.owner(api.conversationId));
            return undefined;
          },
        }),
      ],
    }),
  };
}
