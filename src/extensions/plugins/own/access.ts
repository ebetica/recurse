// Access checks fail closed. A failed review wrapper leaves the call to the next reviewer.
import type { NamedWrapper, Points } from "../../../shared/extension_points";
import { abortable, anyAbortSignal } from "../../../utils";
import { Value } from "typebox/value";
import { sources } from "../index";
import { reviewAnswer } from "./results";
import { isGuestPermission } from "../../../plugin";
import type { Loaded } from "./load";
import type { PluginGuard } from "./guard";

export const checksAccess = new Set([
  "request.guest",
  "share.item",
  "request.sign-in",
  "tool.review",
]);
export function parts(plugin?: Loaded) {
  if (!plugin) return [];
  return [
    ...new Set(
      plugin.wraps
        .map(([part]) => part)
        .filter(
          (part) => checksAccess.has(part) || part === "models.providers",
        ),
    ),
  ];
}

const reviewer = [...sources.values()].find((p) => p.reviewer);
export class PluginAccess {
  constructor(
    private readonly host: {
      guard: PluginGuard;
      switches(): Record<string, unknown>;
      loaded: Map<string, Loaded>;
      failed(name: string, where: string, error: unknown): void;
    },
  ) {}
  update(plugins: Map<string, Loaded>) {
    this.checks.clear();
    for (const [name, plugin] of plugins)
      for (const [part, wrap] of plugin.wraps) {
        if (!checksAccess.has(part)) continue;
        const list = this.checks.get(part) ?? [];
        const check = { name, wrap, stop: plugin.stop };
        // A user wrapper must always get a chance to replace the default verdict.
        if (part === "tool.review" && plugin.source) list.unshift(check);
        else list.push(check);
        this.checks.set(part, list);
      }
  }
  private readonly checks: Checks = new Map();
  hasSignIn() {
    return this.checks.has("request.sign-in");
  }
  get reviewDisabled() {
    return !!reviewer && this.host.switches()[reviewer.name] === false;
  }
  review(base: Review): Review {
    const off = this.reviewDisabled;
    const skipped = { allow: true } as const;
    let run: Review = off ? async () => skipped : base;
    for (const { name, wrap, stop } of this.checks.get("tool.review") ?? []) {
      if (off && name === reviewer?.name) continue;
      const inner = run;
      run = async (call, agent) => {
        let pending: ReturnType<Review> | undefined;
        let finished = false;
        // A wrapper cannot change the call under review or repeat a review.
        const next = () => (pending ??= inner(call, agent));
        const proceed: Review = async () => {
          if (finished || stop.signal.aborted || agent.signal?.aborted)
            return { block: "[pi-safety] Agent run cancelled." };
          // Keep the original result, including owner-only diagnostics, private.
          const answer = await next();
          return "allow" in answer ? { allow: true } : { block: answer.block };
        };
        try {
          const check = wrap as (next: Review) => Review;
          const signal = anyAbortSignal(
            agent.signal ? [agent.signal, stop.signal] : [stop.signal],
          );
          signal.throwIfAborted();
          const withStop = <T extends { signal?: AbortSignal }>(
            options?: T,
          ) => ({
            ...options,
            signal: options?.signal
              ? anyAbortSignal([signal, options.signal])
              : signal,
          });
          const work = this.host.guard.during(name, () =>
            check(proceed)(structuredClone(call), {
              ...agent,
              context: structuredClone(agent.context),
              model: agent.model && { ...agent.model },
              signal,
              complete: (model, context, options) =>
                agent.complete(model, context, withStop(options)),
              models: {
                ...agent.models,
                classify: (model, context, options) =>
                  agent.models.classify(model, context, withStop(options)),
              },
              rules: [...agent.rules],
            }),
          );
          const answer: Awaited<ReturnType<Review>> = JSON.parse(
            JSON.stringify(await abortable(Promise.resolve(work), signal)),
          );
          if (!Value.Check(reviewAnswer, answer))
            throw new Error(
              "Return {allow:true}, {block:reason} or the result of next.",
            );
          const original = await pending;
          if (!original) return answer;
          if (stop.signal.aborted) return original;
          if (original === skipped) return answer;
          if ("allow" in answer && "allow" in original && !answer.unavailable)
            return original;
          return original.attempts
            ? { ...answer, attempts: original.attempts }
            : answer;
        } catch (error) {
          if (agent.signal?.aborted) throw error;
          if (!stop.signal.aborted)
            this.host.failed(name, "tool.review", error);
          const fallback = await next();
          if (fallback === skipped && !stop.signal.aborted)
            return {
              allow: true,
              unavailable: {
                category: "configuration",
                configurationCode: "plugin_failed",
                reason: `Plugin ${name} failed.`,
              },
            };
          return fallback;
        } finally {
          finished = true;
        }
      };
    }
    return run;
  }

  required<K extends keyof Points>(part: K, base: Points[K]): Points[K] {
    return required(part, base, this.host.guard, this.checks, this.host.failed);
  }
}

type Review = Points["tool.review"];
type Check = { name: string; wrap: NamedWrapper[1]; stop: AbortController };
type Checks = Map<string, Check[]>;
/** Access checks belong to this server. Never bypass a wrapper, even on error. */
function required<K extends keyof Points>(
  part: K,
  base: Points[K],
  guard: PluginGuard,
  checks: Checks,
  failed: (name: string, part: string, reason: unknown) => void,
): Points[K] {
  type Run = Parameters<NamedWrapper[1]>[0];
  const active = checks.get(part);
  if (!active) return base;
  return (async (...args: unknown[]) => {
    const signals = active.map((c) => c.stop.signal);
    const caller = (
      args[part === "request.sign-in" ? 0 : 1] as
        | { signal?: AbortSignal }
        | undefined
    )?.signal;
    if (caller) signals.push(caller);
    const cancelled = anyAbortSignal(signals);
    cancelled.throwIfAborted();
    let finished = false;
    let run = base as Run;
    let failure: Error | undefined;
    for (const { name, wrap } of active) {
      const nested = run;
      const next: Run = (...args) => {
        if (finished || cancelled.aborted) return;
        const result = nested(...args);
        // A plugin can start next without awaiting it.
        if (result instanceof Promise) void result.catch(() => undefined);
        return result;
      };
      const fail = (reason: unknown): never => {
        if (!failure && !cancelled.aborted) {
          failure = new Error(`${name} failed ${part}`, { cause: reason });
          failed(
            name,
            part,
            part === "request.sign-in"
              ? "Sign-in failed. Check the plugin or turn it off at /plugins/off."
              : reason,
          );
        }
        throw failure ?? reason;
      };
      run = (...values) => {
        try {
          const result = guard.during(name, () => wrap(next)(...values));
          if (part === "request.sign-in")
            return Promise.resolve(result)
              .then((value) => {
                if (
                  value === false ||
                  value === "signed-in" ||
                  value instanceof Response
                )
                  return value;
                throw new Error(
                  "Return a sign-in decision, a Response or the result of next.",
                );
              })
              .catch(fail);
          if (part === "share.item")
            return Promise.resolve(result)
              .then((value) => {
                if (
                  value === undefined ||
                  typeof (value as { title?: unknown } | null)?.title ===
                    "string"
                )
                  return value;
                throw new Error("Return a title or the result of next.");
              })
              .catch(fail);
          if (part === "request.guest")
            return Promise.resolve(result)
              .then((value) => {
                if (!isGuestPermission(value))
                  throw new Error(
                    "Return a guest access decision or the result of next.",
                  );
                return value;
              })
              .catch(fail);
          return result instanceof Promise ? result.catch(fail) : result;
        } catch (reason) {
          return fail(reason);
        }
      };
    }
    try {
      const answer = await abortable(Promise.resolve(run(...args)), cancelled);
      if (failure) throw failure;
      return answer;
    } finally {
      finished = true;
    }
  }) as Points[K];
}
