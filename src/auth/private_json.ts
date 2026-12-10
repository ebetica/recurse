// A small private JSON file (0600) shared by the credential stores that hold
// digests: it is re-read on every call, so an edit or revocation applies at
// once, and writes are queued, then written to a temporary file and renamed.
// API keys (api_keys.ts) and share links (share_links.ts) use it.
import { randomBytes } from "node:crypto";
import { open, rename, stat, unlink } from "node:fs/promises";
import { readRegular } from "./service";

const MAX_BYTES = 256 * 1024;

export class PrivateJsonFile<T> {
  private queue: Promise<unknown> = Promise.resolve();
  /** `label` names the store in errors; `empty` is a missing file's value. */
  constructor(
    readonly path: string,
    private readonly label: string,
    private readonly empty: () => T,
    private readonly valid: (value: unknown) => value is T,
  ) {}

  /** The stored value; throws when the file is unreadable or invalid. */
  async read(): Promise<T> {
    const bytes = await readRegular(this.path, MAX_BYTES);
    if (bytes === null) {
      try {
        await stat(this.path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT")
          return this.empty();
      }
      throw new Error(`${this.label} unavailable`);
    }
    const value: unknown = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    );
    if (!this.valid(value)) throw new Error(`${this.label} unavailable`);
    return value;
  }

  /** Runs `work` on the current value after earlier writes, then saves it. */
  mutate<R>(work: (value: T) => R): Promise<R> {
    const task = this.queue.then(async () => {
      const value = await this.read();
      const result = work(value);
      const text = JSON.stringify(value);
      if (Buffer.byteLength(text) > MAX_BYTES)
        throw new Error(`${this.label} full`);
      const tmp = `${this.path}.${randomBytes(8).toString("hex")}.tmp`;
      try {
        const handle = await open(tmp, "wx", 0o600);
        try {
          await handle.writeFile(text);
        } finally {
          await handle.close();
        }
        await rename(tmp, this.path);
      } finally {
        await unlink(tmp).catch(() => {});
      }
      return result;
    });
    this.queue = task.catch(() => {});
    return task;
  }
}
