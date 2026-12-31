// Publish paths on the agent's current environment without copying their bytes.
import { basename } from "node:path";
import {
  BACKGROUND_CONTEXT,
  withAbortSignal,
} from "@earendil-works/chord/context";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { AttachmentError } from "./base";
import { registerFile } from "./publish";
import {
  openCollection,
  readManifest,
  collectionIdentityMatches,
} from "./store";
import { LOCAL_ENVIRONMENT } from "../../../shared/environment_label";

const PREFIX_BYTES = 16;
const PREFIX_MS = 10_000;

/** The first bytes of regular file `path` through the agent's environment. */
async function remotePrefix(
  env: Pick<ExecutionEnv, "openBinaryReader">,
  path: string,
) {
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

/** A live publication has an owner-checked path instead of a stored blob. */
export async function shownPath(
  snapshot: { owner: string; collection: string },
  id: string,
) {
  const { owner, collection } = snapshot;
  const fd = await openCollection(collection).catch(() => null);
  if (!fd) return null;
  try {
    if (!(await collectionIdentityMatches(collection, fd))) return null;
    const item = await readManifest(fd, owner, id);
    if (!item?.published || typeof item.path !== "string") return null;
    return {
      path: item.path,
      label:
        typeof item.machine === "string" ? item.machine : LOCAL_ENVIRONMENT,
    };
  } finally {
    await fd.close();
  }
}

export async function showFiles(
  collection: string,
  id: string,
  run: string,
  callId: string,
  args: { paths: string[]; name?: string },
  label: string,
  env: Pick<ExecutionEnv, "cwd" | "openBinaryReader">,
) {
  const files: {
    path: string;
    name: string;
    inline?: true;
    error?: string;
  }[] = [];
  for (const path of args.paths) {
    try {
      const item = await registerFile(
        collection,
        id,
        run,
        callId,
        path,
        env.cwd,
        {
          name: args.name,
          manyPerCall: true,
          ...(label !== LOCAL_ENVIRONMENT
            ? {
                environment: {
                  label,
                  prefix: (file) => remotePrefix(env, file),
                },
              }
            : {}),
        },
      );
      files.push({
        path: String(item.path ?? item.name),
        name: String(item.name),
        ...(item.inline_media_type ? { inline: true } : {}),
      });
    } catch (error) {
      if (!(error instanceof AttachmentError)) throw error;
      files.push({
        path,
        name: args.name ?? basename(path),
        error: error.message,
      });
    }
  }
  return files;
}
