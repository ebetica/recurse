// What a permission set allows, one plain sentence per entry: for the card
// that asks for more and for the list behind the header's permissions button.
import type { PermissionSet } from "./api/index";

const TOOLS: Readonly<Record<string, string>> = {
  files: "Read and edit files (files)",
  shell: "Run commands (shell)",
  settings: "Change Recurse's settings (settings)",
  artifact: "Make Artifacts (artifact)",
  publish: "Share files with you (publish)",
  read: "Read files (read)",
  write: "Write files (write)",
  edit: "Edit files (edit)",
  grep: "Search files (grep)",
  find: "Search files (find)",
  copy: "Copy files (copy)",
  bash: "Run commands (bash)",
  codemode: "Run scripts (codemode)",
  recurse_settings: "Change Recurse's settings (recurse_settings)",
  wait: "Wait for background commands",
  chdir: "Change its working folder",
  env_vars: "Set environment variables for its commands",
  compact: "Shorten its conversation history",
  tool_search: "Look up the other tools it may use",
  extend_permissions: "Ask you for more permissions",
};
const MESSAGES = {
  family: "Message, read, stop and delete its parents and subagents",
  tree: "Message, read, stop and delete any agent in its tree",
  all: "Message, read, stop, move and delete any agent",
};

export interface PermissionLine {
  field: "tools" | "environments" | "folders" | "messages" | "websites";
  entry?: string;
  text: string;
}

export function permissionLines(
  set: PermissionSet,
  pluginTitle = (name: string) => name,
): PermissionLine[] {
  const tool = (entry: string) =>
    entry.startsWith("mcp:")
      ? `Use the MCP server ${entry.slice(4)}`
      : entry.startsWith("plugin:")
        ? `Use the plugin ${pluginTitle(entry.slice(7))}`
        : (TOOLS[entry] ?? `Use the ${entry} tool`);
  const environment = (entry: string) =>
    entry.startsWith("new:")
      ? `Start environments with ${entry.slice(4)}`
      : `Work on the environment ${entry}`;
  const lines = (
    field: "tools" | "environments" | "folders" | "websites",
    text: (entry: string) => string,
  ): PermissionLine[] =>
    (set[field] ?? []).map((entry) => ({ field, entry, text: text(entry) }));
  return [
    ...lines("folders", (folder) => `Write in ${folder}`),
    ...lines("websites", (site) => `Open ${site} from commands`),
    ...lines("tools", tool),
    ...lines("environments", environment),
    ...(set.messages
      ? [{ field: "messages" as const, text: MESSAGES[set.messages] }]
      : []),
  ];
}
