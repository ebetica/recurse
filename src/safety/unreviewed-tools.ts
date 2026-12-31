// Which tools run without review. A second tool with the same name, from another
// extension, is always reviewed; one changed in place keeps its owner's rule. Calls
// nested in codemode are checked separately; tool search only offers registered tools.
// An agent opened in the filesystem root has Fast search's as ffgrep and fffind.

import type { Agent } from "@earendil-works/pi-durable";

/** The extension providing each tool that can skip review or has a short review form. */
const TOOL_EXTENSIONS: ReadonlyMap<string, string> = new Map([
  ["read", "recurse-file-tools"],
  ["write", "recurse-file-tools"],
  ["edit", "recurse-file-tools"],
  ["grep", "recurse-search"],
  ["find", "recurse-search"],
  ["ffgrep", "recurse-search"],
  ["fffind", "recurse-search"],
  ["copy", "recurse-places"],
  ["bash", "recurse-shells"],
  ["wait", "recurse-shells"],
  ["chdir", "recurse-managed-tools"],
  ["compact", "recurse-compaction"],
  ["codemode", "codemode"],
  ["tool_search", "tool-search"],
  ["extend_permissions", "recurse-questions"],
  ["recurse_settings", "recurse-settings"],
]);

/** The only tools that run without review; every other name is reviewed. */
export const UNREVIEWED_TOOLS: ReadonlySet<string> = new Set([
  "read",
  "grep",
  "find",
  "ffgrep",
  "fffind",
  "wait",
  "chdir",
  "compact",
  "codemode",
  "tool_search",
  "extend_permissions",
]);

/** Whether only Recurse's own extensions provide `agent`'s tool. */
export function isRecurseTool(
  agent: Pick<Agent, "extensions">,
  name: string,
): boolean {
  const owner = TOOL_EXTENSIONS.get(name);
  return (
    owner !== undefined &&
    agent.extensions.every(
      (extension) =>
        extension.name === owner ||
        extension.name === "recurse-basic-search" ||
        !extension.tools?.some((tool) => tool.name === name),
    )
  );
}
