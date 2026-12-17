// Saved app state is one bounded JSON file in the owner's pinned Git directory.
// Atomic replacements never touch the working tree or publish a version.
import { open } from "node:fs/promises";
import {
  ArtifactInvalid,
  ArtifactLimit,
  ArtifactNotFound,
  READ_FLAGS,
  context,
  homeUnavailable,
  readSideBytes,
  readSideFile,
  writeSideFile,
  type ArtifactContext,
  type SideFile,
} from "./artifacts/store";
import {
  APP_STATE_INVALID,
  APP_STATE_MAX_BYTES,
  APP_STATE_TOO_LARGE,
} from "./shared/artifacts";

const FILE: SideFile = {
  name: "recurse-app-state.json",
  max: APP_STATE_MAX_BYTES,
  tooLarge: APP_STATE_TOO_LARGE,
  label: "Saved App state",
};

function stateJson(bytes: Uint8Array): string {
  if (bytes.byteLength > APP_STATE_MAX_BYTES)
    throw new ArtifactLimit(APP_STATE_TOO_LARGE);
  try {
    const json = new TextDecoder("utf-8", {
      fatal: true,
      ignoreBOM: true,
    }).decode(bytes);
    JSON.parse(json);
    return json;
  } catch {
    throw new ArtifactInvalid(APP_STATE_INVALID);
  }
}

/** An agent's state file: on the remote home when Artifacts are there. */
export async function readAppStateSource(
  value: ArtifactContext,
  path: string,
): Promise<Uint8Array> {
  const ctx = context(value);
  if (!ctx.onHome)
    return open(path, READ_FLAGS).then(
      (handle) => readSideBytes(handle, FILE),
      (error: unknown) => {
        if ((error as { code?: unknown })?.code === "ENOENT")
          throw new ArtifactNotFound(`file not found: ${path}`);
        throw error;
      },
    );
  const read = await ctx.onHome.load(path, APP_STATE_MAX_BYTES + 1);
  if (read === "missing") throw new ArtifactNotFound(`file not found: ${path}`);
  if (read === null) throw homeUnavailable(ctx.onHome);
  if (read.size > APP_STATE_MAX_BYTES)
    throw new ArtifactLimit(APP_STATE_TOO_LARGE);
  return read.bytes;
}

export async function readAppState(
  ctx: ArtifactContext,
  owner: string,
  id: string,
): Promise<string> {
  const bytes = await readSideFile(ctx, owner, id, FILE);
  return bytes === null ? "null" : stateJson(bytes);
}

export async function writeAppState(
  ctx: ArtifactContext,
  owner: string,
  id: string,
  bytes: Uint8Array,
): Promise<string> {
  const json = stateJson(bytes);
  await writeSideFile(ctx, owner, id, FILE, bytes);
  return json;
}
