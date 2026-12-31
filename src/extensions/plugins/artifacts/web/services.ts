// Bind the page only when this version starts, never when the module loads.
import type { PluginWeb } from "recurse/plugin";
import type { ApiRoutes } from "../addresses";
import { parseConversationId, apiPath as path } from "recurse/api";

export let page: PluginWeb;
export let report: ReturnType<PluginWeb["pane"]>;
export let sharedArtifact: string | undefined;
export let guest: boolean;
export let reader: string;
export function bind(value: PluginWeb) {
  page = value;
  report = page.pane("report");
  ({ shared: sharedArtifact, guest, reader } = page.access());
}
export const apiPath = <K extends keyof ApiRoutes>(
  key: K,
  args: Parameters<typeof path<K, ApiRoutes>>[1],
) => path<K, ApiRoutes>(key, args);
export const backendFor = (agent: string) =>
  page.remote<ApiRoutes>(parseConversationId(agent).label);
export const PAGE_READ = { idleMs: 30_000 };
export const state = {
  get selectedId() {
    return page.agent()?.id ?? null;
  },
  get draft() {
    return page.agent()?.draft;
  },
};
export const DRAFT = "__draft__";
