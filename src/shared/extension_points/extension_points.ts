// `point` names a function that plugins can wrap: call `next` and change the
// result, or don't and replace it. A wrapper that throws is passed over for that
// call and reported, and skipped after three failures until its plugin loads
// again. An error `next` throws is never the plugin's.
import type { TSchema } from "typebox";
import type { Part, Plugin } from "../plugin";
import { type Points, POINTS } from "./points";

type Fn = (...args: never[]) => unknown;
type AnyFn = (...args: unknown[]) => unknown;
type Wrapper<F extends Fn = AnyFn> = (next: F) => F;
export type NamedWrapper = readonly [name: string, wrapper: Wrapper];

interface Layer {
  plugin: string;
  wrapper: Wrapper;
  build: PluginRun;
}
interface Result {
  schema: TSchema;
  sync?: boolean;
  once?: boolean;
  layers?: () => Layer[];
  promise?: boolean;
  refuse?: boolean;
  error?: string;
}
interface Runner {
  check?(schema: TSchema, value: unknown): boolean;
  wait?<T>(work: Promise<T>, signal: AbortSignal): Promise<T>;
  /** Runs plugin code, or with `null` Recurse's own code below it. */
  during<T>(plugin: string | null, run: () => T): T;
  failed(plugin: string, where: string, error: unknown, build: PluginRun): void;
  /** What to use for a wrapper's `value`; `below` is the version without it. */
  accept?(
    plugin: string,
    name: string,
    value: unknown,
    below: () => unknown,
  ): unknown;
}

const FAILURES = 3;
const wraps = new Map<string, Layer[]>();
export class PluginRun extends AbortController {
  private failures = 0;
  constructor(readonly name: string) {
    super();
  }
  async invoke<A extends unknown[], T>(
    fn: (...args: A) => T,
    ...args: A
  ): Promise<Awaited<T>> {
    this.signal.throwIfAborted();
    return this.wait(
      Promise.resolve(runner.during(this.name, () => fn(...args))),
    );
  }
  get skipped() {
    return this.failures >= FAILURES;
  }
  fail(where: string, error: unknown) {
    if (this.signal.aborted) return;
    this.failures++;
    runner.failed(this.name, where, error, this);
  }
  wait<T>(work: Promise<T>): Promise<T> {
    return runner.wait ? runner.wait(work, this.signal) : work;
  }
}
let runner: Runner = { during: (_plugin, run) => run(), failed: () => {} };

export function wrappers(name: keyof Points) {
  return (wraps.get(name) ?? []).filter(({ build }) => !build.skipped);
}

export function runPluginsWith(next: Runner): void {
  runner = next;
}

/** Report a failure of `plugin`; after three it is skipped. */
export function pluginFailed(plugin: string, where: string, error: unknown) {
  if (!registered.has(plugin))
    registered.set(plugin, { next: [], build: new PluginRun(plugin) });
  registered.get(plugin)!.build.fail(where, error);
}
export const isSkipped = (plugin: string): boolean =>
  !!registered.get(plugin)?.build.skipped;

/** `exempt` skips ordinary wrappers. A plugin named as the base is mandatory:
 * a missing or skipped base fails the call. */
export function point<K extends keyof Points>(
  name: K,
  builtIn: Points[K] | string,
  result?: Result,
  exempt?: (first: Parameters<Points[K]>[0]) => boolean,
): Points[K] {
  return ((...args: Parameters<Points[K]>) => {
    let list = result?.layers?.() ?? wraps.get(name) ?? [];
    let run: AnyFn;
    if (typeof builtIn === "string") {
      const base = list.find(({ plugin }) => plugin === builtIn);
      const missing = (): never => {
        throw new Error(`${builtIn} is not providing ${name}.`);
      };
      if (!base || base.build.skipped) return missing();
      run = (...given) => {
        const raw = runner.during(builtIn, () =>
          base.wrapper(missing)(...given),
        );
        return checked(name, raw, result, base.build);
      };
      list = list.filter((entry) => entry !== base);
    } else run = builtIn as AnyFn;
    return !list.length || exempt?.(args[0])
      ? run(...args)
      : layer(name, list, list.length - 1, run, args, result);
  }) as Points[K];
}

function layer(
  name: string,
  list: Layer[],
  at: number,
  builtIn: AnyFn,
  args: unknown[],
  result?: Result,
): unknown {
  const wrap = list[at];
  if (!wrap) return builtIn(...args);
  return runWrapper(
    wrap.build,
    name,
    (next) => wrap.wrapper(next)(...args),
    (given) => layer(name, list, at - 1, builtIn, given, result),
    args,
    result,
  );
}

function checked(
  name: string,
  raw: unknown,
  result?: Result,
  build?: PluginRun,
) {
  const invalid = () => {
    throw new Error(result?.error ?? `Invalid result from ${name}.`);
  };
  const check = (value: unknown) => {
    build?.signal.throwIfAborted();
    if (result && !runner.check?.(result.schema, value)) invalid();
    return value;
  };
  if (typeof (raw as PromiseLike<unknown> | undefined)?.then === "function") {
    const pending = Promise.resolve(raw);
    if (result?.sync) {
      void pending.catch(() => {});
      invalid();
    }
    const work = build ? build.wait(pending) : pending;
    return result ? work.then(check) : work;
  }
  if (result?.promise) invalid();
  return check(raw);
}

/** A call through one wrapper, including Pi's tool and prompt wrappers. */
export function runWrapper(
  build: PluginRun,
  name: string,
  wrapper: (next: AnyFn) => unknown,
  run: (args: unknown[]) => unknown,
  args: unknown[],
  result?: Result,
): unknown {
  const plugin = build.name;
  const below = (given: unknown[]) => runner.during(null, () => run(given));
  if (build.signal.aborted || build.skipped) {
    if (result?.refuse) throw new Error(`${plugin} is not providing ${name}.`);
    return below(args);
  }
  let inner: { value: unknown } | { error: unknown } | undefined;
  const innerErrors = new Set<unknown>();
  let recovered = false;
  const next = (...given: unknown[]): unknown => {
    if ((recovered || result?.once) && inner) return without();
    try {
      const value = below(given);
      inner = { value };
      if (value instanceof Promise)
        value.catch((error: unknown) => innerErrors.add(error));
      return value;
    } catch (error) {
      inner = { error };
      innerErrors.add(error);
      throw error;
    }
  };
  const without = () => {
    if (!inner) return next(...args);
    if ("error" in inner) throw inner.error;
    return inner.value;
  };
  const recover = (error: unknown) => {
    recovered = true;
    if (name === "file.view" && (args[2] as AbortSignal).aborted) return {};
    if (innerErrors.has(error)) throw error;
    build.fail(name, error);
    if (result?.refuse) throw error;
    return without();
  };
  try {
    let value = runner.during(plugin, () => wrapper(next));
    if (
      runner.accept &&
      !(inner && "value" in inner && inner.value === value)
    ) {
      try {
        value = runner.accept(plugin, name, value, without);
      } catch (error) {
        if (value instanceof Promise) void value.catch(() => {});
        throw error;
      }
    }
    value = checked(name, value, result, build);
    return value instanceof Promise ? value.catch(recover) : value;
  } catch (error) {
    return recover(error);
  }
}

export function customPart<F extends Fn>(
  part: Part<F>,
  base: F,
  build?: PluginRun,
): F {
  return point(
    part.name as keyof Points,
    (build
      ? (...args: never[]) => {
          build.signal.throwIfAborted();
          return checked(part.name, base(...args), undefined, build);
        }
      : base) as unknown as Points[keyof Points],
  ) as unknown as F;
}

/** A plugin's `wrap`, for the parts that are made in `folder`. */
export function wrapsIn(folder: "src/" | "web/", into: NamedWrapper[]) {
  const names = Object.entries(POINTS).flatMap(([name, file]) =>
    file.startsWith(folder) ? name : [],
  );
  return ((part: string | Part<Fn>, wrapper: Wrapper): void => {
    const name = typeof part === "string" ? part : part.name;
    if (
      typeof part === "string"
        ? !names.includes(name)
        : Object.hasOwn(POINTS, name)
    )
      throw new Error(
        `This version of Recurse has no part called "${name}" for ${folder === "web/" ? "web.ts" : "server.ts"}. It has ${names.join(", ")}.`,
      );
    into.push([name, wrapper]);
  }) as Plugin["wrap"];
}

/** Replace everything `plugin` wraps, in one step. */
export function setWraps(
  plugin: string,
  next: readonly NamedWrapper[],
  order?: Iterable<string>,
  build = new PluginRun(plugin),
): void {
  if (next.length) registered.set(plugin, { next, build });
  else registered.delete(plugin);
  wraps.clear();
  for (const owner of order ?? registered.keys()) {
    const entry = registered.get(owner);
    if (!entry) continue;
    for (const [name, wrapper] of entry.next) {
      const list = wraps.get(name) ?? [];
      list.push({ plugin: owner, wrapper, build: entry.build });
      wraps.set(name, list);
    }
  }
}
const registered = new Map<
  string,
  { next: readonly NamedWrapper[]; build: PluginRun }
>();
