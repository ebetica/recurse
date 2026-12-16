// Manage Artifacts and read or replace saved app state as ordinary tool output.
import { Type } from "typebox";
import { resolve } from "node:path";
import {} from "@earendil-works/pi-ai";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import type { ArtifactContext } from "../../../artifacts";
import {
  create,
  listArtifacts,
  rename,
  resolveOwner,
} from "../../../artifacts";
import {
  readAppState,
  readAppStateSource,
  writeAppState,
} from "../../../artifact_app_state";
import { artifactWorkingPath } from "../../../shared/artifacts";

const SOURCE_LIMIT = 8 * 1024 * 1024;

/** A regular file's bytes from the agent's environment. */
async function readFrom(
  env: ExecutionEnv,
  path: string,
  context: Context,
): Promise<Uint8Array> {
  const info = await env.fileInfo(path, context);
  if (!info.ok)
    throw new Error(
      info.error.code === "not_found"
        ? `file not found: ${path}`
        : info.error.message,
    );
  if (info.value.kind !== "file")
    throw new Error(`${path} is not a regular file`);
  if (info.value.size > SOURCE_LIMIT)
    throw new Error(`${path} is larger than ${SOURCE_LIMIT} bytes`);
  const bytes = await env.readBinaryFile(path, context);
  if (!bytes.ok) throw new Error(bytes.error.message);
  return bytes.value;
}

/** For Doc subpages, use relative links from index.md to other .md files. */
export function createArtifact(
  context: ArtifactContext,
  owner: string,
  removeArtifact?: (
    id: string,
    signal?: AbortSignal,
  ) => Promise<{ complete: boolean }>,
  sourceEnv?: (
    path: string,
    conversationId: unknown,
    context: Context,
  ) => Promise<ExecutionEnv | null>,
) {
  return defineExtension({
    name: "recurse-artifact",
    tools: [
      defineTool({
        name: "artifact",
        description:
          "Create/delete only on explicit operator request; update requested Artifacts instead of duplicating them. Create/list/rename return ids, titles and working paths. " +
          "Edit the returned working path; git commit publishes automatically. Restore with git restore --source=<sha>, then commit. " +
          "File tools/bash expand $CHAT_DATA_DIR. Writing Markdown in index.md makes a Doc the operator can read, comment on and edit in the rich editor. " +
          "For Doc subpages, use relative links from index.md to other .md files. " +
          "Slides use slides.json; see the slides skill. Apps use index.html with local imports, bundled by Bun. " +
          'Apps may use the network; browser storage is unavailable. <meta name="recurse-fill-pane"> sizes an App to the visible pane. Saved App state uses window.recurse.getState(), window.recurse.setState(value) and the recurse:statechange event. ' +
          "Use state with id to read the saved JSON; provide set_file to replace it. Use theme CSS vars (var(--bg), var(--text), var(--accent), var(--chart-1)). " +
          "Commit output reports publication and App checks; fix problems and recommit. Read wide/narrow screenshots. Link [Title](#artifact=ID); add &section=heading-slug to open a section.",
        parameters: Type.Object({
          action: Type.Union([
            Type.Literal("create"),
            Type.Literal("list"),
            Type.Literal("rename"),
            Type.Literal("delete"),
            Type.Literal("state"),
          ]),
          title: Type.Optional(
            Type.String({ description: "For create/rename." }),
          ),
          from_file: Type.Optional(
            Type.String({
              description:
                "Create a Doc from .md or an App from .html; relative to cwd.",
            }),
          ),
          id: Type.Optional(
            Type.String({ description: "For rename/delete/state." }),
          ),
          set_file: Type.Optional(
            Type.String({
              description:
                "JSON file to replace saved App state; relative to cwd.",
            }),
          ),
          all: Type.Optional(
            Type.Boolean({
              description: "List all Artifacts (default: this agent only).",
            }),
          ),
        }),
        executionMode: "sequential",
        async execute(args, api, execution) {
          if (args.action === "delete") {
            if (!args.id) throw new Error("id is required for delete");
            if (!removeArtifact)
              throw new Error("Artifact deletion unavailable");
            const { complete } = await removeArtifact(
              args.id,
              execution.abortSignal,
            );
            if (!complete)
              throw new Error("Artifact was deleted, but cleanup is pending");
            return {
              output: [{ type: "text", text: `Deleted Artifact ${args.id}.` }],
            };
          }
          if (args.action === "state") {
            if (!args.id) throw new Error("id is required for state");
            const artifactOwner = await resolveOwner(context, args.id);
            const text =
              args.set_file === undefined
                ? await readAppState(context, artifactOwner, args.id)
                : await writeAppState(
                    context,
                    artifactOwner,
                    args.id,
                    await (async () => {
                      const path = resolve(api.env!.cwd, args.set_file!);
                      const env = sourceEnv
                        ? await sourceEnv(path, api.conversationId, execution)
                        : null;
                      return env === null
                        ? readAppStateSource(context, path)
                        : readFrom(env, path, execution);
                    })(),
                  );
            return { output: [{ type: "text", text }] };
          }
          if (args.action === "list") {
            const listed = await listArtifacts(
              context,
              args.all ? null : owner,
              { compact: true },
            );
            const rows = listed.artifacts.map((item) => ({
              id: item.id,
              title: item.title,
              path: artifactWorkingPath(String(item.owner), String(item.id)),
            }));
            return {
              output: [
                {
                  type: "text",
                  text: rows.length
                    ? rows.map((row) => JSON.stringify(row)).join("\n")
                    : "No Artifacts.",
                },
              ],
            };
          }
          if (args.title === undefined) throw new Error("title is required");
          let item;
          if (args.action === "create") {
            const path =
              args.from_file === undefined
                ? undefined
                : resolve(api.env!.cwd, args.from_file);
            const env =
              path === undefined || !sourceEnv
                ? null
                : await sourceEnv(path, api.conversationId, execution);
            item = await create(context, {
              owner,
              title: args.title,
              source:
                path === undefined || env === null
                  ? path
                  : { path, bytes: await readFrom(env, path, execution) },
            });
          } else {
            if (!args.id) throw new Error("id is required for rename");
            item = await rename(context, owner, args.id, args.title);
          }
          const id = String(item.id);
          return {
            output: [
              {
                type: "text",
                text: JSON.stringify({
                  id,
                  title: item.title,
                  path: artifactWorkingPath(owner, id),
                  entry: item.entry,
                  link: `[${String(item.title).replace(/[[\]<>\\]/g, "\\$&")}](#artifact=${id})`,
                }),
              },
            ],
          };
        },
      }),
    ],
  });
}
