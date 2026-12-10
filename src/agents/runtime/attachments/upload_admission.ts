// Upload admission: a free-disk floor and a cap on uploads streaming at once.
// Uploads stream up to 1 GiB to disk, so a few of them can fill the data
// folder's filesystem or hold many descriptors; both limits refuse early with
// a clear status instead of failing half-written.
import { statfs } from "node:fs/promises";

const GiB = 1024 * 1024 * 1024;
/** Streamed uploads re-read free space after each this many bytes. */
const RECHECK_BYTES = 64 * 1024 * 1024;

export interface DiskSpace {
  readonly available: number;
  readonly total: number;
}

/** Free and total bytes of the filesystem holding `path`. */
export async function diskSpace(path: string): Promise<DiskSpace> {
  const stats = await statfs(path);
  return {
    available: stats.bavail * stats.bsize,
    total: stats.blocks * stats.bsize,
  };
}

/** Free space that uploads never consume: the larger of 2 GiB and 5%. */
const reservedBytes = (total: number): number =>
  Math.max(2 * GiB, Math.ceil(total * 0.05));

/** Refused because the data folder's disk is nearly full (HTTP 507). */
export class DiskFull extends Error {
  constructor() {
    super(
      "not enough free disk space on the server to store this upload; free some space and retry",
    );
    this.name = "DiskFull";
  }
}

/** Throws DiskFull when storing `incoming` more bytes would cross the floor. */
export async function checkFreeSpace(
  space: () => Promise<DiskSpace>,
  incoming: number,
): Promise<void> {
  const { available, total } = await space();
  if (available - incoming < reservedBytes(total)) throw new DiskFull();
}

/** Re-check free space every 64 MiB against the bytes still declared; a
 * refusal errors the stream, failing the upload and removing its file. */
export function guardStream(
  body: ReadableStream<Uint8Array>,
  space: () => Promise<DiskSpace>,
  declared: number,
): ReadableStream<Uint8Array> {
  let received = 0;
  let nextCheck = RECHECK_BYTES;
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      async transform(chunk, controller) {
        received += chunk.length;
        if (received >= nextCheck) {
          nextCheck = received + RECHECK_BYTES;
          await checkFreeSpace(space, Math.max(declared - received, 0));
        }
        controller.enqueue(chunk);
      },
    }),
  );
}

/** Refused because too many uploads are already streaming (HTTP 429). */
export class UploadsBusy extends Error {
  constructor(perOwner: boolean) {
    super(
      perOwner
        ? "too many uploads to this conversation at once; wait for one to finish and retry"
        : "too many uploads to this server at once; wait for one to finish and retry",
    );
    this.name = "UploadsBusy";
  }
}

/** Counts uploads in flight per instance and per owner (conversation or draft). */
export class UploadSlots {
  private total = 0;
  private readonly owners = new Map<string, number>();

  constructor(
    readonly maxTotal = 4,
    readonly maxPerOwner = 2,
  ) {}

  /** Take a slot or throw UploadsBusy; call the returned function exactly once. */
  acquire(owner: string): () => void {
    const held = this.owners.get(owner) ?? 0;
    if (held >= this.maxPerOwner) throw new UploadsBusy(true);
    if (this.total >= this.maxTotal) throw new UploadsBusy(false);
    this.total++;
    this.owners.set(owner, held + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.total--;
      const left = this.owners.get(owner)! - 1;
      if (left) this.owners.set(owner, left);
      else this.owners.delete(owner);
    };
  }

  get active(): number {
    return this.total;
  }
}
