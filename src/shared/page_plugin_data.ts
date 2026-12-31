// Page build macros. The launcher can start before the checkout has dependencies.
import type { Contract } from "./plugin";
import { pluginRoutes } from "./plugin_routes";

export function routes() {
  return pluginRoutes;
}

export async function methods(path: string) {
  const { default: contract } = (await import(path)) as { default: Contract };
  return {
    name: contract.name,
    methods: Object.fromEntries(
      Object.keys(contract.methods).map((key) => [key, null]),
    ),
  };
}
