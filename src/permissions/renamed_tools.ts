// Tool renames: old names stay accepted; models, reviews and hooks see new ones.
/** Old name to current name; a hook testing for `env` no longer matches. */
export const RENAMED_TOOLS: Readonly<Record<string, string>> = {
  env: "env_vars",
};

/** `message` with tool calls and results under their current names. */
export function withCurrentToolNames<T>(message: T): T {
  if (typeof message !== "object" || message === null) return message;
  const value = message as {
    role?: unknown;
    toolName?: unknown;
    content?: unknown;
  };
  if (
    value.role === "toolResult" &&
    typeof value.toolName === "string" &&
    value.toolName in RENAMED_TOOLS
  )
    return { ...message, toolName: RENAMED_TOOLS[value.toolName] };
  if (value.role !== "assistant" || !Array.isArray(value.content))
    return message;
  const renamed = (block: { type?: unknown; name?: unknown }) =>
    block?.type === "toolCall" &&
    typeof block.name === "string" &&
    block.name in RENAMED_TOOLS;
  if (!value.content.some(renamed)) return message;
  return {
    ...message,
    content: value.content.map((block: { name: string }) =>
      renamed(block) ? { ...block, name: RENAMED_TOOLS[block.name] } : block,
    ),
  };
}
