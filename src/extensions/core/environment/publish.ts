// Native file publication reuses conversation-owned attachment admission.
import { Type } from "typebox";
import { randomUUID } from "node:crypto";
import {} from "@earendil-works/pi-ai";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { registerFile } from "../../../agents/runtime/attachments/publish";
import { AttachmentError } from "../../../agents/runtime/attachments/base";

export function createPublish(collection: string, owner: string) {
  return defineExtension({
    name: "recurse-publish",
    tools: [
      defineTool({
        name: "publish",
        description:
          "Show files in the operator's reply and Files pane, live from their paths (not copied): moving or deleting a file breaks its link. Images display inline. Other agents need file paths, not publication. Limit: 120 files/minute.",
        parameters: Type.Object({
          paths: Type.Array(Type.String(), { minItems: 1 }),
          name: Type.Optional(Type.String()),
        }),
        executionMode: "sequential",
        async execute(args, api, context) {
          if (args.name !== undefined && args.paths.length > 1)
            throw new Error(
              "name renames one file; publish the others separately",
            );
          const run = await api.memo<string>(
            "recurse.publish",
            randomUUID().replaceAll("-", ""),
            context,
          );
          const lines: string[] = [];
          let failed = false;
          for (const path of args.paths) {
            try {
              const item = await registerFile(
                collection,
                owner,
                run,
                api.callId,
                path,
                api.env!.cwd,
                { name: args.name, manyPerCall: true },
              );
              lines.push(
                `Published ${item.name} from ${item.path ?? item.name}${item.inline_media_type ? "; it displays inline" : ""}.`,
              );
            } catch (error) {
              if (!(error instanceof AttachmentError)) throw error;
              lines.push(`publish: ${path}: ${error.message}`);
              failed = true;
              if (error.message.startsWith("publish limit reached")) break;
            }
          }
          return {
            output: [{ type: "text", text: lines.join("\n") }],
            isError: failed,
          };
        },
      }),
    ],
  });
}
