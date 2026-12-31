// The host's view of machines. A launcher may replace its client in ready().
import { Type } from "typebox";
import type { OwnPlugins } from "../../../extensions/plugins/own";
import {
  point,
  runWrapper,
  type Points,
  type PluginRun,
  type NamedWrapper,
} from "../../../shared/extension_points";
import {
  LOCAL_ENVIRONMENT,
  validEnvironmentLabel,
} from "../../../shared/environment_label";
import { abortable, withTimeout } from "../../../utils";

type List = Points["environments"];
export type Place = ReturnType<List>[number];

function check(place: Place) {
  if (!validEnvironmentLabel(place?.label) || place.label === LOCAL_ENVIRONMENT)
    throw new Error("Invalid environment label (local is reserved)");
  if (
    (place.pairing !== undefined &&
      (!place.pairing || typeof place.pairing !== "string")) ||
    (place.launcher !== undefined &&
      (!place.launcher || typeof place.launcher !== "string")) ||
    [place.ready, place.connection, place.release, place.stopGroup].some(
      (fn) => typeof fn !== "function",
    )
  )
    throw new Error(`Invalid environment: ${place.label}`);
  const state = place.state();
  if (!place.pairing && (!place.launcher || state.connected || !state.canStart))
    throw new Error(`Missing pairing for ${place.label}`);
  if (
    state.connected === false &&
    typeof state.connecting === "boolean" &&
    typeof state.reason === "string" &&
    !state.data &&
    !state.agents &&
    !state.install
  )
    return;
  if (state.connected !== true)
    throw new Error(`Invalid state for ${place.label}`);
  const valid = (path: string) =>
    typeof path === "string" &&
    path.startsWith("/") &&
    path.length <= 4096 &&
    !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(path);
  if (
    (state.data !== undefined && !valid(state.data)) ||
    (state.agents !== undefined && !valid(state.agents)) ||
    (state.install !== undefined &&
      (!valid(state.install.root) || !valid(state.install.bun)))
  )
    throw new Error(`Invalid folder for ${place.label}`);
}

function unavailable(label: string, reason?: string) {
  const why = reason
    ? `isn't available on this Recurse: ${reason}`
    : "isn't set up on this Recurse";
  return `Environment ${label} ${why}. Nothing was run. Ask the user, or move with chdir and environment: "local".`;
}

const list = { sync: true, schema: Type.Array(Type.Unknown()) };

export class Places {
  #providers = new WeakMap<Place, PluginRun>();
  #claims = new Map<string, { build: PluginRun; registration: NamedWrapper }>();
  #pending = new Map<string, () => Promise<void>>();
  #listeners = new Set<() => void>();
  constructor(private readonly plugins: () => OwnPlugins | undefined) {}

  #list(recovery?: Parameters<List>[0]) {
    const plugins = this.plugins();
    for (const [label, { build }] of this.#claims)
      if (build.signal.aborted) this.#claims.delete(label);
    let places: readonly Place[] = [];
    for (const {
      plugin,
      wrapper,
      build,
      registration,
    } of plugins?.hostLayers.get("environments") ?? []) {
      const below = places;
      const prefix = recovery?.pairing.startsWith(":") ? ":" : plugin + ":";
      let removed = false;
      let answered = false;
      const asked = recovery?.pairing.startsWith(prefix)
        ? {
            label: recovery.label,
            pairing: recovery.pairing.slice(prefix.length),
            removed: () => {
              removed = true;
            },
          }
        : undefined;
      const entries = runWrapper(
        build,
        "environments",
        (next) => {
          const result = wrapper(next)(asked);
          answered = Array.isArray(result);
          return result;
        },
        () => [...below],
        [],
        list,
      ) as readonly Place[];
      // A failed wrapper cannot cede its labels to a different supplier.
      if (!answered) continue;
      const labels = new Set<string>();
      let readable = true;
      const inherited = new Map(below.map((p) => [p.label, p]));
      const kept = new Map<string, Place>();
      const errors = new Set<string>();
      for (const entry of entries) {
        let label: string | undefined;
        try {
          label = entry.label;
          labels.add(label);
          check(entry);
          const previous = inherited.get(label);
          const owner = this.#claims.get(label);
          if (
            kept.has(label) ||
            (previous && previous !== entry) ||
            (!previous && owner && owner.registration !== registration)
          )
            throw new Error(`Duplicate environment: ${label}`);
          if (!previous) {
            this.#providers.set(entry, build);
            this.#claims.set(label, { build, registration });
          }
          kept.set(label, entry);
        } catch (error) {
          if (typeof label !== "string") readable = false;
          errors.add(String(error));
        }
      }
      // Only an explicit omission frees a name. A broken state() still owns it.
      if (readable)
        for (const [label, owner] of this.#claims)
          if (owner.registration === registration && !labels.has(label))
            this.#claims.delete(label);
      if (errors.size)
        plugins!.failed(plugin, "environments", [...errors].join("; "));
      if (removed) recovery?.removed();
      places = [...kept.values()];
    }
    return places;
  }

  supplier(label: string) {
    this.#list();
    const name = this.#claims.get(label)?.build.name;
    return name && (this.plugins()?.titleOf(name) ?? name);
  }

  labels(current: string) {
    const places = this.#list();
    const shared = places.filter((p) => !p.launcher).map((p) => p.label);
    if (places.some((p) => p.launcher && p.label === current))
      shared.push(current);
    return [LOCAL_ENVIRONMENT, ...shared];
  }

  launcherOf(label: string) {
    return this.place(label)?.launcher;
  }

  onChange(listener: () => void) {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  changed() {
    for (const listener of this.#listeners) listener();
    for (const retry of this.#pending.values()) void retry();
  }

  recover(key: string, work: () => Promise<boolean>) {
    let running = false;
    let again = false;
    const retry = async () => {
      if (running) {
        again = true;
        return;
      }
      running = true;
      try {
        do {
          again = false;
          if ((await work()) && this.#pending.get(key) === retry)
            this.#pending.delete(key);
        } while (again && this.#pending.get(key) === retry);
      } finally {
        running = false;
      }
    };
    this.#pending.set(key, retry);
    return retry();
  }

  place(label: string): Place | undefined {
    if (label !== LOCAL_ENVIRONMENT)
      return this.#list().find((p) => p.label === label);
    return undefined;
  }

  async exists(spec: string) {
    if (spec === LOCAL_ENVIRONMENT) return true;
    return point("environment.exists", async (label) => !!this.place(label), {
      layers: () => this.plugins()?.hostLayers.get("environment.exists") ?? [],
      schema: Type.Boolean(),
      promise: true,
    })(spec);
  }

  async reserve(spec: string, agent: string, settled: Promise<void>) {
    const reserve = point(
      "environment.place",
      async (label) => {
        if (!this.place(label))
          throw new Error(`unknown environment: ${label}`);
        return label;
      },
      {
        layers: () => this.plugins()?.hostLayers.get("environment.place") ?? [],
        schema: Type.String(),
        promise: true,
        once: true,
        refuse: true,
      },
    );
    const label = await reserve(spec, agent, settled);
    const placed = this.place(label);
    if (
      !placed ||
      (spec.startsWith("new:")
        ? placed.launcher !== spec.slice(4)
        : spec !== label)
    )
      throw new Error(`unknown environment: ${spec}`);
    return label;
  }

  #checked(label: string, starting = false) {
    const place = this.place(label);
    if (!place) return unavailable(label);
    const state = place.state();
    return state.connected || state.connecting || (starting && state.canStart)
      ? place
      : unavailable(label, state.reason);
  }

  refusal(label: string) {
    if (label === LOCAL_ENVIRONMENT) return;
    const result = this.#checked(label, true);
    return typeof result === "string" ? result : undefined;
  }

  async usable(label: string, signal?: AbortSignal) {
    const first = this.place(label);
    if (!first) throw new Error(unavailable(label));
    const supplier = this.#providers.get(first);
    const pairing = first.pairing;
    const changed = () =>
      new Error(unavailable(label, "the machine changed while waiting"));
    try {
      const ready = supplier
        ? supplier.invoke(() => first.ready())
        : first.ready();
      await (signal ? abortable(ready, signal) : ready);
    } catch (error) {
      if (supplier?.signal.aborted) throw changed();
      throw error;
    }
    const result = this.#checked(label);
    if (typeof result === "string") throw new Error(result);
    if (
      !result.pairing ||
      this.#providers.get(result) !== supplier ||
      (pairing && result.pairing !== pairing)
    )
      throw changed();
    return result;
  }

  release(place: Place, agent: string) {
    const supplier = this.#providers.get(place);
    const failed = (error: unknown) => {
      if (supplier)
        this.plugins()?.failed(supplier.name, "environment release", error);
      else throw error;
    };
    try {
      void Promise.resolve(place.release(agent)).catch(failed);
    } catch (error) {
      failed(error);
    }
  }

  pairing(place: Place) {
    return (this.#providers.get(place)?.name ?? "") + ":" + place.pairing;
  }

  async stopRemote(label: string, pgid: number, agent: string, pairing = ":") {
    // Before suppliers existed, records had an unnamed pairing (":…") or none.
    if (typeof pairing !== "string") return false;
    let removed = false;
    const places = this.#list({
      label,
      pairing,
      removed: () => {
        removed = true;
      },
    });
    const place = places.find((p) => p.label === label);
    if (
      !place ||
      (!pairing.startsWith(":") &&
        !pairing.startsWith(this.#providers.get(place)?.name + ":"))
    )
      return removed;
    if (
      pairing !== ":" &&
      pairing.slice(pairing.indexOf(":") + 1) !== place.pairing
    )
      return true;
    if (!place.state().connected) return false;
    try {
      return (
        (await withTimeout(() => place.stopGroup(pgid, agent), 15_000)) === true
      );
    } catch {
      return false;
    }
  }
}
