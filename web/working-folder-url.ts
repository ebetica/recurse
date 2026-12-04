// Working-folder API URLs, importable without loading the Explorer or a DOM.
import { backendFor } from "./backends/index.js";

export function endpoint(
  cid: string,
  suffix = "",
  query: Record<string, string> = {},
): string {
  return backendFor(cid).url(
    `/api/conversations/${encodeURIComponent(cid)}/tree${suffix}?${new URLSearchParams(query)}`,
  );
}
