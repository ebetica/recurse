// A provider is an addition to this server's catalog. The plugin sees only
// descriptions, not another provider's credentials or sign-in functions.
import type { ModelProvider } from "../../../plugin";
import {
  type ModelCatalog,
  type ProviderSpec,
  pluginEndpoint,
  PI_BUILTIN_PROVIDERS,
} from "../../../models";
import type { Loaded } from "./load";
import type { PluginGuard } from "./guard";
import type { ProviderSignIns } from "../../../auth";

export function updateProviders(
  models: ModelCatalog,
  signIns: ProviderSignIns,
  loaded: Map<string, Loaded>,
  guard: PluginGuard,
  failed: (name: string, where: string, error: unknown) => void,
) {
  const sources = [...loaded].filter(([, p]) =>
    p.wraps.some(([part]) => part === "models.providers"),
  );
  models.pluginProviders(
    !sources.length
      ? undefined
      : (providers) => {
          const custom = new Set(Object.keys(providers));
          const base: ModelProvider[] = [...PI_BUILTIN_PROVIDERS].map(
            (name) => ({ name }),
          );
          for (const [name, models] of Object.entries(providers))
            base.push({ name, models });
          for (const [
            plugin,
            {
              wraps,
              stop: { signal },
            },
          ] of sources) {
            let reason = "Couldn’t list providers.";
            try {
              const during = <T>(fn: () => T) => guard.during(plugin, fn);
              const additions = during(() => {
                const before = structuredClone(base);
                const existing = new Set(before);
                let list: () => unknown = () => before;
                for (const [part, wrap] of wraps)
                  if (part === "models.providers") list = wrap(list);
                const rows = list();
                if (!Array.isArray(rows)) {
                  void Promise.resolve(rows).catch(() => {});
                  reason = "Return an array, not a promise.";
                  throw new Error(reason);
                }
                const added = new Map<string, ProviderSpec>();
                const length = rows.length;
                if (!Number.isSafeInteger(length) || length < 0)
                  throw new Error(reason);
                for (let i = 0; i < length; i++) {
                  const row: ModelProvider = rows[i];
                  if (existing.has(row)) continue;
                  reason =
                    "Check the provider name, endpoint, models and sign-in functions.";
                  const { name, models, signIn } = row;
                  if (
                    typeof name !== "string" ||
                    !name ||
                    name.includes("/") ||
                    (!models && !signIn)
                  )
                    throw new Error(reason);
                  const known = Object.hasOwn(providers, name)
                    ? providers[name]
                    : undefined;
                  if (
                    PI_BUILTIN_PROVIDERS.has(name) ||
                    added.has(name) ||
                    (known && (models || known.plugin))
                  ) {
                    reason = "That provider name is already in use.";
                    throw new Error(reason);
                  }
                  const endpoint = models
                    ? pluginEndpoint(name, models, !!signIn)
                    : known;
                  if (
                    !endpoint ||
                    (signIn &&
                      (typeof signIn.start !== "function" ||
                        typeof signIn.finish !== "function" ||
                        (signIn.refresh !== undefined &&
                          typeof signIn.refresh !== "function")))
                  )
                    throw new Error(reason);
                  added.set(name, {
                    ...endpoint,
                    plugin: {
                      ...signIns.provider(plugin, name, signal, during, signIn),
                      settings: !!known,
                    },
                  });
                }
                return added;
              });
              for (const [name, { plugin: auth, ...spec }] of additions) {
                providers[name] = { ...spec, plugin: auth };
                if (!custom.has(name)) base.push({ name, models: spec });
              }
            } catch {
              failed(plugin, "Model providers", reason);
            }
          }
        },
  );
}
