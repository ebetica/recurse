// Shared archive mechanics: the data-directory lock probe, file-tree copies
// that skip links and devices, and the system `tar` run as a child process.
import { constants } from "node:fs";
import {
  copyFile,
  lstat,
  mkdir,
  open,
  readdir,
  type FileHandle,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { flockExclusive, TreeLifecycleBusy } from "../utils";

/** The launcher's data-folder lock file (LOCK_NAME in src/launcher/lock.cli.ts). */
const LOCK_NAME = ".recurse-supervisor.lock";

export const FORMAT = "recurse-export";
export const FORMAT_VERSION = 1;
export const CID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u;
/** Non-secret settings files moved with `--settings`, by config file name. */
export const SETTINGS_FILES = [
  "themes.json",
  "effort-levels.json",
  "sidebar.js",
];

export class TransferError extends Error {
  override name = "TransferError";
}

export interface Manifest {
  format: typeof FORMAT;
  version: number;
  source: { name: string; release: string };
  created: number;
  agents: { id: string; title: string | null; parent: string | null }[];
  counts: Record<string, number>;
}

/** Take the server lock on a fresh descriptor (never one inherited from a
 * server), or return null while a live server holds it. Without `create`, a
 * missing lock file (no server ever ran) writes nothing. */
export async function probeServerLock(
  dataDir: string,
  create: boolean,
): Promise<{ close(): Promise<void> } | null> {
  const path = join(dataDir, LOCK_NAME);
  let handle: FileHandle;
  try {
    handle = await open(
      path,
      constants.O_RDWR | (create ? constants.O_CREAT : 0),
      0o600,
    );
  } catch (error) {
    if (!create && (error as NodeJS.ErrnoException).code === "ENOENT")
      return { close: async () => {} };
    throw error;
  }
  try {
    await flockExclusive(handle.fd, path, { timeoutMs: 0, log: () => {} });
  } catch (error) {
    await handle.close();
    if (error instanceof TreeLifecycleBusy) return null;
    throw error;
  }
  return { close: () => handle.close() };
}

/** Copy regular files and folders under `from`; links and devices are skipped.
 * Returns the relative paths copied. */
export async function copyTree(
  from: string,
  to: string,
  prefix = "",
): Promise<string[]> {
  const info = await lstat(from).catch(() => null);
  if (!info) return [];
  if (info.isFile()) {
    await mkdir(dirname(to), { recursive: true, mode: 0o700 });
    await copyFile(from, to, constants.COPYFILE_EXCL);
    return [prefix];
  }
  if (!info.isDirectory()) return [];
  await mkdir(to, { recursive: true, mode: 0o700 });
  const copied: string[] = [];
  for (const name of (await readdir(from)).sort())
    copied.push(
      ...(await copyTree(
        join(from, name),
        join(to, name),
        prefix ? `${prefix}/${name}` : name,
      )),
    );
  return copied;
}

/** Every path under `root` must be a regular file or folder. */
export async function assertPlainTree(root: string): Promise<void> {
  const info = await lstat(root);
  if (info.isDirectory()) {
    for (const name of await readdir(root))
      await assertPlainTree(join(root, name));
  } else if (!info.isFile())
    throw new TransferError(
      `Archive member is not a regular file or folder: ${root}`,
    );
}

export async function run(
  argv: string[],
  options: { cwd?: string } = {},
): Promise<string> {
  const child = Bun.spawn(argv, {
    cwd: options.cwd,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0)
    throw new TransferError(
      `${argv[0]} ${argv[1] ?? ""} failed (exit ${code}): ${err.trim().slice(0, 2000)}`,
    );
  return out;
}

/** A tag name derived from the source instance's name (tag rule: [a-z0-9-]{1,24}). */
export function importTag(source: string): string {
  const slug =
    source
      .toLowerCase()
      .replace(/[^a-z0-9-]+/gu, "-")
      .replace(/^-+|-+$/gu, "") || "source";
  return `imported-${slug}`.slice(0, 24).replace(/-+$/u, "");
}
