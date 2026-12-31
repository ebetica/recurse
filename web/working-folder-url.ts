// Working-folder API URLs, importable without loading the Explorer or a DOM.
import { backendFor } from "./backends/index.js";
import { apiPath, type ApiArgs } from "../src/shared/api/index.js";

import { state } from "./state.js";

export function imageVersion(cid: string, version?: string) {
  const label = state.nodes[cid]?.machine;
  return label && label !== "local" ? `${label}:${version ?? ""}` : version;
}

type TreeKey =
  | "GET /api/conversations/{cid}/tree"
  | "GET /api/conversations/{cid}/tree/file"
  | "PUT /api/conversations/{cid}/tree/file"
  | "GET /api/conversations/{cid}/tree/raw"
  | "GET /api/conversations/{cid}/tree/search";

export function endpoint<K extends TreeKey>(
  cid: string,
  key: K,
  query: NonNullable<ApiArgs<K>["query"]>,
): string {
  return backendFor(cid).url(
    apiPath(key, { params: { cid }, query } as unknown as ApiArgs<K>),
  );
}
