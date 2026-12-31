// Read only the metadata and file prefixes needed for a remote index.
import {
  BACKGROUND_CONTEXT,
  withAbortSignal,
} from "@earendil-works/chord/context";
import { listFiles, readPrefix } from "recurse/files";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";

export function remoteReader(files: ExecutionEnv, deadline: AbortSignal) {
  const context = withAbortSignal(deadline, BACKGROUND_CONTEXT);
  return {
    async ensureDir(path: string) {
      return (await files.createDir(path, { recursive: true }, context)).ok;
    },
    list: (path: string, max: number) => listFiles(files, path, max, context),
    async read(path: string, max: number) {
      const read = await readPrefix(files, path, max, context);
      return read === "missing" ? null : read;
    },
  };
}
