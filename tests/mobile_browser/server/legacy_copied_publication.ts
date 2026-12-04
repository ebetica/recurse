import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { importFile } from "../../../src/agents/runtime/attachments/publish";
import {
  SOURCE_PUBLICATION,
  inlineRasterMediaType,
} from "../../../src/agents/runtime/attachments/base";

const collection = process.env.RECURSE_COLLECTION_DIR!;
const owner = process.env.RECURSE_AGENT_ID!;
const call = process.env.RECURSE_TOOL_CALL_ID!;
for (const [index, argument] of process.argv.slice(2).entries()) {
  const path = resolve(argument);
  const bytes = new Uint8Array(await readFile(path));
  const fileId = createHash("sha256")
    .update(`${call}\n${index}`)
    .digest("hex")
    .slice(0, 32);
  let offset = 0;
  await importFile(collection, owner, {
    fileId,
    name: basename(path),
    size: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    created: Date.now() / 1000 + index / 1000,
    source: SOURCE_PUBLICATION,
    published: true,
    runId: process.env.RECURSE_RUN_ID!,
    toolCallId: call,
    intentSha256: createHash("sha256").update(path).digest("hex"),
    inlineMediaType: inlineRasterMediaType(bytes.subarray(0, 16)),
    readChunk: () => {
      const chunk = bytes.subarray(offset, offset + 1024 * 1024);
      offset += chunk.length;
      return chunk;
    },
  });
  const manifest = join(collection, `${fileId}.json`);
  await writeFile(
    manifest,
    JSON.stringify({
      ...JSON.parse(await readFile(manifest, "utf8")),
      source_path: path,
    }),
  );
}
