import { expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readdir,
  rm,
  truncate,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addUpload,
  registerFile,
  removeFile,
} from "../../src/agents/runtime/attachments/publish";
import { MAX_FILE_BYTES } from "../../src/agents/runtime/attachments/base";
import { publishedFiles } from "../../src/agents/runtime/attachments/published";

async function withCollection(fn: (collection: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "publish-"));
  const collection = join(root, "collection");
  await mkdir(collection);
  try {
    await fn(collection);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("rejects one file above the per-file limit", () =>
  withCollection(async (collection) => {
    await expect(
      addUpload(collection, "owner", new Uint8Array(5), "large.bin", {
        limits: { maxFileBytes: 4 },
      }),
    ).rejects.toThrow("file is too large");
  }));

test("a conversation can hold more than the former 100 MB cap", () =>
  withCollection(async (collection) => {
    const ids = (() => {
      let n = 0;
      return () => (++n).toString(16).padStart(32, "0");
    })();
    const items = [];
    const payload = new Uint8Array(25 * 1024 * 1024);
    for (let n = 0; n < 5; n++)
      items.push(
        await addUpload(collection, "owner", payload, `f${n}.bin`, { ids }),
      );
    expect(items).toHaveLength(5);
    expect(await publishedFiles(collection, "owner")).toHaveLength(5);
    expect(await removeFile(collection, "owner", String(items[0]!.id))).toBe(
      true,
    );
  }));

test("a publication records its path without copying", () =>
  withCollection(async (collection) => {
    const folder = join(collection, "..");
    const source = join(folder, "big.bin");
    await writeFile(source, "x");
    await truncate(source, MAX_FILE_BYTES + 1);
    const run = "a".repeat(32);
    const published = await registerFile(
      collection,
      "owner",
      run,
      "call-1",
      source,
      "/",
    );
    expect(published).toMatchObject({ name: "big.bin", path: source });
    expect(await readdir(collection)).toEqual([`${published.id}.json`]);
    const second = join(folder, "second.txt");
    await writeFile(second, "second published file");
    const other = await registerFile(
      collection,
      "owner",
      run,
      "call-1",
      "second.txt",
      folder,
      { manyPerCall: true },
    );
    expect(other.path).toBe(second);
    for (const [path, id] of [
      [source, published.id],
      ["second.txt", other.id],
    ]) {
      const replayed = await registerFile(
        collection,
        "owner",
        run,
        "call-1",
        String(path),
        folder,
        { manyPerCall: true },
      );
      expect(replayed.id).toBe(id);
    }
    await rm(source);
    expect(
      (await publishedFiles(collection, "owner")).map((file) => file.path),
    ).toEqual(expect.arrayContaining([source, second]));
    await expect(
      registerFile(collection, "owner", run, "call-2", source, "/"),
    ).rejects.toThrow("No such file or directory");
    await expect(
      registerFile(collection, "owner", run, "call-3", folder, "/"),
    ).rejects.toThrow("source must be a regular file");
    expect(await removeFile(collection, "owner", String(other.id))).toBe(true);
    expect(await publishedFiles(collection, "owner")).toHaveLength(1);
  }));

test("a streamed upload stops at its cap and leaves no staged bytes", () =>
  withCollection(async (collection) => {
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        controller.enqueue(new Uint8Array(4));
      },
    });
    await expect(
      addUpload(collection, "owner", body, "big.bin", {
        limits: { maxFileBytes: 10 },
      }),
    ).rejects.toThrow("file is too large (max 0 MB)");
    expect(pulled).toBeLessThan(10);
    expect(await readdir(collection)).toEqual([]);
  }));

// Regression: #4360 one upload read every stored file's manifest and deleted the bytes of any it could not read
test("an upload removes interrupted leftovers and keeps every stored file", () =>
  withCollection(async (collection) => {
    const add = (name: string) =>
      addUpload(collection, "owner", new Uint8Array([1]), name);
    const stored = String((await add("stored.bin")).id);
    await writeFile(join(collection, `${stored}.json`), "unreadable");
    const interrupted = "f".repeat(32);
    const receiving = `.${interrupted}.blob.receiving.part`;
    const abandoned = `.${interrupted}.blob.abandoned.part`;
    for (const name of [
      `${interrupted}.blob`,
      `.${interrupted}.json.crashed.tmp`,
      receiving,
      abandoned,
    ])
      await writeFile(join(collection, name), "partial");
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
    await utimes(join(collection, abandoned), old, old);
    const added = String((await add("added.bin")).id);
    expect((await readdir(collection)).sort()).toEqual(
      [
        `${stored}.blob`,
        `${stored}.json`,
        `${added}.blob`,
        `${added}.json`,
        receiving,
      ].sort(),
    );
  }));
