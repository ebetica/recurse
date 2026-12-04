// Working-folder paths and reads shared by the browser, viewer and file tabs.
import { backendFor } from "../backends/index.js";
export { endpoint } from "../working-folder-url.js";

export function absolutePath(root: string, path: string): string {
  return `${root.replace(/\/$/, "")}/${path}`;
}

export async function read<T>(
  cid: string,
  url: string,
  signal: AbortSignal,
): Promise<T> {
  const { response, data } = await backendFor(cid).apiJson<T>(url, { signal });
  if (!response.ok)
    throw new Error(
      String(
        (data as { detail?: string }).detail ||
          "Could not load files; try again.",
      ),
    );
  return data;
}
