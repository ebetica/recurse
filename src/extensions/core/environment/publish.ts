// Native file publication reuses conversation-owned attachment admission. A
// file on another environment is checked there (bounded, with a deadline) and its
// record names that environment, so it opens there later.
import { Type } from "typebox";
import { randomUUID } from "node:crypto";
import {} from "@earendil-works/pi-ai";
import {
  BACKGROUND_CONTEXT,
  withAbortSignal,
} from "@earendil-works/chord/context";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { registerFile } from "../../../agents/runtime/attachments/publish";
import { AttachmentError } from "../../../agents/runtime/attachments/base";

const PREFIX_BYTES = 16;
const PREFIX_MS = 10_000;

/** The first bytes of regular file `path` through the agent's environment. */
async function remotePrefix(env: ExecutionEnv, path: string) {
  const context = withAbortSignal(
    AbortSignal.timeout(PREFIX_MS),
    BACKGROUND_CONTEXT,
  );
  const opened = await env.openBinaryReader(path, {}, context);
  if (!opened.ok)
    throw new AttachmentError(`cannot open ${path}: ${opened.error.message}`);
  try {
    const info = await opened.value.info(context);
    if (!info.ok || info.value.kind !== "file")
      throw new AttachmentError("source must be a regular file");
    const bytes = await opened.value.read(0, PREFIX_BYTES, context);
    if (!bytes.ok) throw new AttachmentError(`cannot read ${path}`);
    return bytes.value.subarray(0, PREFIX_BYTES);
  } finally {
    void opened.value.close(BACKGROUND_CONTEXT).catch(() => {});
  }
}

/** `machine` names the agent's current environment; null when it is this one. */
export function createPublish(
  collection: string,
  owner: string,
  environment: () => string | null = () => null,
) {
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
          const label = environment();
          const env = api.env!;
          for (const path of args.paths) {
            try {
              const item = await registerFile(
                collection,
                owner,
                run,
                api.callId,
                path,
                api.env!.cwd,
                {
                  name: args.name,
                  manyPerCall: true,
                  ...(label
                    ? {
                        environment: {
                          label,
                          prefix: (file) => remotePrefix(env, file),
                        },
                      }
                    : {}),
                },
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
