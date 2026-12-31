// Bounded files beside an Artifact's Git metadata: never committed, so saving one
// publishes no version, and they go with the repository when it is deleted.
// Each directory is pinned so a file cannot follow links or resurrect a deleted repo.
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { lstatAt, openAt, renameAt, unlinkAt } from "recurse/files";
import {
  ArtifactCorrupt,
  ArtifactError,
  ArtifactInvalid,
  ArtifactLimit,
  ArtifactNotFound,
  DIRECTORY_FLAGS,
  context,
  deletionReceiptName,
  homeUnavailable,
  isMissing,
  normalizedId,
  normalizedOwner,
  openRepository,
  replaceOnHome,
  type ArtifactContext,
} from "./layout";

export interface SideFile {
  name: string;
  max: number;
  tooLarge: string;
  label: string;
}

export const READ_FLAGS =
  constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

async function withGitDirectory<T>(
  value: ArtifactContext,
  ownerValue: string,
  idValue: string,
  file: SideFile,
  work: (gitDir: FileHandle) => Promise<T>,
): Promise<T> {
  const owner = normalizedOwner(ownerValue);
  const id = normalizedId(idValue);
  const flags = DIRECTORY_FLAGS | constants.O_NOFOLLOW;
  const handles: FileHandle[] = [];
  try {
    const root = await open(value.artifactsDir, flags);
    handles.push(root);
    const parent = await openAt(root.fd, owner, flags);
    handles.push(parent);
    const deleted = await lstatAt(parent.fd, deletionReceiptName(id)).catch(
      (error) => {
        if (!isMissing(error)) throw error;
      },
    );
    if (deleted) throw new ArtifactNotFound("artifact not found");
    const repo = await openAt(parent.fd, id, flags);
    handles.push(repo);
    const gitDir = await openAt(repo.fd, ".git", flags);
    handles.push(gitDir);
    return await work(gitDir);
  } catch (error) {
    if (error instanceof ArtifactError) throw error;
    if (isMissing(error)) throw new ArtifactNotFound("artifact not found");
    throw new ArtifactCorrupt(`${file.label} is unavailable`);
  } finally {
    for (const handle of handles.reverse()) await handle.close();
  }
}

/** A regular file's bytes, closing the handle; refuses anything over `file.max`. */
export async function readSideBytes(
  handle: FileHandle,
  file: Pick<SideFile, "max" | "tooLarge" | "label">,
): Promise<Uint8Array<ArrayBuffer>> {
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink > 1)
      throw new ArtifactInvalid(`${file.label} requires a regular file`);
    if (info.size > file.max) throw new ArtifactLimit(file.tooLarge);
    const bytes = new Uint8Array(info.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(
        bytes,
        offset,
        bytes.length - offset,
        offset,
      );
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset > info.size)
      throw new ArtifactInvalid(`${file.label} changed while reading`);
    return bytes.subarray(0, offset);
  } finally {
    await handle.close();
  }
}

/** The file's path on the remote home; a deleted repository was renamed away. */
async function homePath(
  value: ArtifactContext,
  owner: string,
  id: string,
  file: SideFile,
) {
  const ctx = context(value);
  if (!ctx.onHome) return null;
  const repo = await openRepository(ctx, owner, id);
  return { home: ctx.onHome, path: join(repo, ".git", file.name) };
}

/** The saved bytes, or null when the Artifact has none yet. */
export async function readSideFile(
  ctx: ArtifactContext,
  owner: string,
  id: string,
  file: SideFile,
): Promise<Uint8Array | null> {
  const remote = await homePath(ctx, owner, id, file);
  if (remote) {
    const read = await remote.home.load(remote.path, file.max + 1);
    if (read === "missing") return null;
    if (read === null) throw homeUnavailable(remote.home);
    if (read.size > file.max) throw new ArtifactLimit(file.tooLarge);
    return read.bytes;
  }
  return withGitDirectory(ctx, owner, id, file, async ({ fd }) => {
    const handle = await openAt(fd, file.name, READ_FLAGS).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      },
    );
    return handle ? readSideBytes(handle, file) : null;
  });
}

/** Replace the file atomically. */
export async function writeSideFile(
  ctx: ArtifactContext,
  owner: string,
  id: string,
  file: SideFile,
  bytes: Uint8Array,
): Promise<void> {
  if (bytes.byteLength > file.max) throw new ArtifactLimit(file.tooLarge);
  const remote = await homePath(ctx, owner, id, file);
  if (remote) return replaceOnHome(remote.home, remote.path, bytes);
  await withGitDirectory(ctx, owner, id, file, async (directory) => {
    const { fd } = directory;
    const temporary = `.${file.name}.${randomUUID()}.tmp`;
    const handle = await openAt(
      fd,
      temporary,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
      0o600,
    );
    try {
      try {
        await handle.writeFile(bytes);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await renameAt(fd, temporary, fd, file.name);
      await directory.sync().catch(() => {});
    } catch (error) {
      await unlinkAt(fd, temporary).catch(() => {});
      throw error;
    }
  });
}
