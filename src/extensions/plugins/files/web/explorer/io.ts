// Working-folder paths and reads shared by the browser, viewer and file tabs.
import type { PluginWeb, Pane } from "recurse/plugin";
import { apiPath, parseConversationId, type ApiReply } from "recurse/api";

export type ExplorerPreview =
  ApiReply<"GET /api/conversations/{cid}/tree/file">;
export type ExplorerListing = ApiReply<"GET /api/conversations/{cid}/tree">;
export type PaneContext = Parameters<NonNullable<Pane["render"]>>[1];
export type PaneNavigation = Parameters<NonNullable<Pane["navigate"]>>[1];
export let page: PluginWeb;
export function connect(plugin: PluginWeb) {
  page = plugin;
}
export function backendFor(cid: string) {
  return page.remote(parseConversationId(cid).label);
}
export function endpoint(
  cid: string,
  key:
    | "GET /api/conversations/{cid}/tree"
    | "GET /api/conversations/{cid}/tree/file"
    | "GET /api/conversations/{cid}/tree/raw"
    | "GET /api/conversations/{cid}/tree/search"
    | "GET /api/conversations/{cid}/path-image",
  query: Record<string, string>,
) {
  return backendFor(cid).url(
    apiPath(key, { params: { cid: parseConversationId(cid).cid }, query }),
  );
}
export function absolutePath(root: string, path: string): string {
  return `${root.replace(/\/$/, "")}/${path}`;
}

export async function read<T>(
  cid: string,
  url: string,
  signal: AbortSignal,
): Promise<T> {
  const response = await backendFor(cid).fetch(
    url,
    { signal },
    { idleMs: 30_000 },
  );
  const data = await response.json();
  if (!response.ok)
    throw new Error(String(data.detail || "Could not load files; try again."));
  return data;
}

export let opening:
  | { cid: string; preview: ExplorerPreview; paths: string[] }
  | undefined;
export function openTab(
  cid: string,
  preview: ExplorerPreview,
  paths: string[],
) {
  const key = [preview.root, preview.path];
  if (preview.machine) key.push(preview.machine);
  opening = { cid, preview, paths };
  try {
    return page.pane("explorer").tab(JSON.stringify(key));
  } finally {
    opening = undefined;
  }
}
