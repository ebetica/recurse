// Plain grep and find run locally too when Fast search is off.
import { Type } from "typebox";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { plainFind, plainGrep } from "./tools";

const BASIC_TIMEOUT_SECONDS = 30;

/** grep and find, which the plugin's replace while it is on. */
export function createBasicSearch() {
  const path = Type.Optional(
    Type.String({ description: "Path to search; default: cwd." }),
  );
  const limit = Type.Optional(Type.Number());
  return defineExtension({
    name: "recurse-basic-search",
    tools: [
      defineTool({
        name: "grep",
        description:
          "Search file contents with a POSIX extended regex (no \\d or (?i)). Lowercase patterns ignore case.",
        parameters: Type.Object({
          pattern: Type.String(),
          path,
          caseSensitive: Type.Optional(Type.Boolean()),
          context: Type.Optional(
            Type.Number({ description: "Lines before/after each match." }),
          ),
          limit,
        }),
        replay: "safe",
        execute: (args, api, context) =>
          plainGrep(api.env!, args, context, BASIC_TIMEOUT_SECONDS),
      }),
      defineTool({
        name: "find",
        description: "Find files by glob or by words in their path.",
        parameters: Type.Object({
          pattern: Type.String(),
          path,
          limit,
        }),
        replay: "safe",
        execute: (args, api, context) => plainFind(api.env!, args, context),
      }),
    ],
  });
}
