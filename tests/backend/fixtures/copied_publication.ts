import { createHash } from "node:crypto";
import { copyFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import {
  inlineRasterMediaType,
  mediaType,
} from "../../../src/agents/runtime/attachments/base";

/** Store a publication the way older versions did: with its own copy. */
export async function storeCopiedPublication(
  collection: string,
  owner: string,
  source: string,
  fields: { id: string; run_id: string; tool_call_id: string } & Record<
    string,
    unknown
  >,
): Promise<{ id: string }> {
  const digest = createHash("sha256");
  for await (const chunk of Bun.file(source).stream()) digest.update(chunk);
  const head = await Bun.file(source).slice(0, 16).arrayBuffer();
  const blob = `${fields.id}.blob`;
  await copyFile(source, join(collection, blob));
  await writeFile(
    join(collection, `${fields.id}.json`),
    JSON.stringify({
      version: 1,
      owner,
      name: basename(source),
      size: Bun.file(source).size,
      media_type: mediaType(basename(source)),
      inline_media_type: inlineRasterMediaType(new Uint8Array(head)),
      sha256: digest.digest("hex"),
      created_at: Date.now() / 1000,
      blob,
      source: "publication",
      intent_sha256: createHash("sha256").update(source).digest("hex"),
      published: true,
      ...fields,
    }),
  );
  return { id: fields.id };
}
