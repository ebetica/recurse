// Publish against the active conversation so files stay linked to the call.
import { randomUUID } from "node:crypto";
import { Type } from "typebox";
import { defineTool, section } from "@earendil-works/pi-durable";
import type { PluginServer } from "recurse/plugin";

export default ({ wrap, api }: PluginServer) => {
  wrap("agent.prompt", (next) => (agent) => [
    ...next(agent),
    section(
      "recurse_publish",
      () => "Share generated files with the native `publish` tool.",
    ),
  ]);
  wrap("agent.tools", (next) => (agent) => [
    ...next(agent),
    defineTool({
      name: "publish",
      description:
        "Show files in the user's reply and Files pane, live from their paths (not copied): moving or deleting a file breaks its link. Images display inline. Other agents need file paths, not publication.",
      parameters: Type.Object({
        paths: Type.Array(Type.String(), { minItems: 1 }),
        name: Type.Optional(Type.String()),
      }),
      executionMode: "sequential",
      async execute(args, call, context) {
        if (args.name !== undefined && args.paths.length > 1)
          throw new Error(
            "name renames one file; publish the others separately",
          );
        const { files } = await api("POST /agents/{id}/files/show", {
          id: agent.agentOf(call.conversationId),
          ...args,
          call: call.callId,
          publication: await call.memo(
            "recurse.publish",
            randomUUID().replaceAll("-", ""),
            context,
          ),
        });
        const lines = files.map((item, i) =>
          item.error
            ? `publish: ${args.paths[i]}: ${item.error}`
            : `Published ${item.name} from ${item.path ?? item.name}${item.inline ? "; it displays inline" : ""}.`,
        );
        return {
          output: [{ type: "text", text: lines.join("\n") }],
          isError: files.some((item) => !!item.error),
        };
      },
    }),
  ]);
};
