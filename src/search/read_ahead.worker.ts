// Load files into the page cache and discard them: the first read of a
// data-volume file pauses every thread of the reading process. Call it only in
// a process without a SQLite connection to them: closing would drop its locks.
import { closeSync, fstatSync, openSync, readSync } from "node:fs";

/** The volume loads whole 8 MB blocks, so one small read brings in each. */
const BLOCK_BYTES = 8 * 1024 * 1024;

/** Blocks read; files that do not exist count as none. */
export function readAhead(paths: string[]): number {
  const page = new Uint8Array(4096);
  let blocks = 0;
  for (const path of paths) {
    let fd: number;
    try {
      fd = openSync(path, "r");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    try {
      const { size } = fstatSync(fd);
      for (let at = 0; at < size; at += BLOCK_BYTES, blocks++)
        readSync(fd, page, 0, page.length, at);
    } finally {
      closeSync(fd);
    }
  }
  return blocks;
}
