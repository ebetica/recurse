// Read-side published references, listings and download headers; the
// collection's identity is checked before every scan.
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import {
  AttachmentError,
  ATTACHMENT_REFERENCE_REGEX,
  DRAFT_ATTACHMENT_REGEX,
  FILE_ID_REGEX,
  CALL_ID_REGEX,
  type Manifest,
  displayName,
} from "./base";
import { homeBlob } from "./home_blobs";
import { describe, publicMetadata, readDownload } from "./preview";
import {
  collectionIdentityMatches,
  iterManifests,
  openCollection,
} from "./store";

const MAX_PROMPT_IMAGE_BASE64_BYTES = Math.trunc(4.5 * 1024 * 1024);
function textUploadIds(text: string, ...patterns: RegExp[]): string[] {
  if (typeof text !== "string") return [];
  const names: string[] = [];
  for (const pattern of patterns) {
    const regex = new RegExp(
      pattern.source,
      `${pattern.flags.replaceAll("g", "")}g`,
    );
    for (const match of text.matchAll(regex))
      if (match[1] && FILE_ID_REGEX.test(match[1]) && !names.includes(match[1]))
        names.push(match[1]);
  }
  return names;
}
async function resolvedUploads(
  text: string,
  collection: string,
  owner: string,
  attachmentIds: readonly string[] = [],
): Promise<Array<[string, string, Manifest]>> {
  if (typeof collection !== "string") return [];
  const result: Array<[string, string, Manifest]> = [];
  for (const id of new Set([
    ...textUploadIds(text, ATTACHMENT_REFERENCE_REGEX, DRAFT_ATTACHMENT_REGEX),
    ...attachmentIds.filter((id) => FILE_ID_REGEX.test(id)),
  ])) {
    let manifest: Manifest | null;
    try {
      manifest = await describe(collection, owner, id);
    } catch (error) {
      if (error instanceof AttachmentError) continue;
      throw error;
    }
    if (!manifest) continue;
    const blob = join(collection, `${id}.blob`);
    try {
      const remote = homeBlob(collection, `${id}.blob`);
      if (remote) result.push([id, remote.path, manifest]);
      else if ((await lstat(blob)).isFile()) result.push([id, blob, manifest]);
    } catch {}
  }
  return result;
}
export async function uploadDiskPaths(
  text: string,
  collection: string,
  owner: string,
): Promise<string[]> {
  return (await resolvedUploads(text, collection, owner)).map(
    ([, path]) => path,
  );
}
export async function uploadPromptParts(
  text: string,
  collection: string,
  owner: string,
  attachmentIds: readonly string[] = [],
): Promise<
  [string[], Array<{ type: "image"; data: string; mimeType: string }>]
> {
  const paths: string[] = [],
    images: Array<{ type: "image"; data: string; mimeType: string }> = [];
  let encodedBytes = 0;
  for (const [id, path, manifest] of await resolvedUploads(
    text,
    collection,
    owner,
    attachmentIds,
  )) {
    paths.push(path);
    const media = manifest.inline_media_type;
    if (typeof media !== "string") continue;
    try {
      // Invariant: An image too large for the prompt budget is skipped unread.
      const [stored, data] = await readDownload(
        collection,
        owner,
        id,
        Math.floor((MAX_PROMPT_IMAGE_BASE64_BYTES * 3) / 4),
      );
      if (stored.inline_media_type !== media) continue;
      const encoded = Math.floor((data.length + 2) / 3) * 4;
      if (encodedBytes + encoded >= MAX_PROMPT_IMAGE_BASE64_BYTES) continue;
      encodedBytes += encoded;
      images.push({
        type: "image",
        data: Buffer.from(data).toString("base64"),
        mimeType: media,
      });
    } catch {}
  }
  return [paths, images];
}
export async function lookupByCall(
  collection: string,
  owner: string,
  toolCallId: string,
): Promise<Manifest | null> {
  if (!CALL_ID_REGEX.test(toolCallId || "")) return null;
  try {
    const fd = await openCollection(collection);
    try {
      if (!(await collectionIdentityMatches(collection, fd))) return null;
      for (const [, manifest] of await iterManifests(fd, owner))
        if (manifest.tool_call_id === toolCallId && manifest.published === true)
          return publicMetadata(manifest);
      return null;
    } finally {
      await fd.close();
    }
  } catch (error) {
    if (error instanceof AttachmentError) return null;
    throw error;
  }
}
// Every published file per tool call, oldest first: a bash call may publish
// many.
export async function publishedCallFiles(
  collection: string,
  owner: string,
): Promise<{ files: Record<string, Manifest[]>; complete: boolean }> {
  const index: Record<string, Manifest[]> = Object.create(null);
  let complete = true;
  try {
    const fd = await openCollection(collection);
    try {
      if (!(await collectionIdentityMatches(collection, fd)))
        return { files: {}, complete: false };
      const manifests = (
        await iterManifests(fd, owner, () => (complete = false))
      )
        .map(([, manifest]) => manifest)
        .sort((a, b) => Number(a.created_at) - Number(b.created_at));
      for (const manifest of manifests) {
        const call = manifest.tool_call_id;
        if (manifest.published === true && typeof call === "string")
          (index[call] ??= []).push({
            ...publicMetadata(manifest),
            created_at: manifest.created_at,
          });
      }
      if (!(await collectionIdentityMatches(collection, fd)))
        return { files: {}, complete: false };
    } finally {
      await fd.close();
    }
  } catch (error) {
    if (!(error instanceof AttachmentError)) throw error;
    return { files: {}, complete: false };
  }
  return { files: index, complete };
}
export async function filesForCalls(
  collection: string,
  cid: string,
  callIds: readonly string[],
) {
  const lookup = await publishedCallFiles(collection, cid);
  const result: typeof lookup.files = Object.create(null);
  // Invariant: Pi names nested calls by appending /key to their parent id.
  for (const [call, items] of Object.entries(lookup.files)) {
    let owner: string | undefined;
    for (const id of callIds)
      if (
        (call === id || call.startsWith(`${id}/`)) &&
        (owner === undefined || id.length > owner.length)
      )
        owner = id;
    if (owner !== undefined) (result[owner] ??= []).push(...items);
  }
  return { files: result, complete: lookup.complete };
}

export async function publishedFiles(
  collection: string,
  owner: string,
  source?: string | null,
): Promise<Manifest[]> {
  try {
    const fd = await openCollection(collection);
    try {
      if (!(await collectionIdentityMatches(collection, fd))) return [];
      return (await iterManifests(fd, owner))
        .filter(
          ([, manifest]) =>
            manifest.published === true &&
            (source == null || manifest.source === source),
        )
        .map(([, manifest]) => publicMetadata(manifest));
    } finally {
      await fd.close();
    }
  } catch (error) {
    if (error instanceof AttachmentError) return [];
    throw error;
  }
}
// RFC 6266 fallback plus UTF-8 filename* (Python urllib.parse.quote safe set).
export function contentDisposition(name: string): string {
  const safe = displayName(name);
  let ascii =
    safe
      .normalize("NFKD")
      .replace(/[^\x00-\x7f]/g, "")
      .replace(/[^A-Za-z0-9._ -]/g, "_")
      .replace(/^[ .]+|[ .]+$/g, "") || "download";
  ascii = Array.from(ascii).slice(0, 100).join("").replaceAll('"', "_");
  const quoted = encodeURIComponent(safe)
    .replace(
      /[!'()*]/g,
      (char) => `\x25${char.charCodeAt(0).toString(16).toUpperCase()}`,
    )
    .replace(/%([0-9a-f]{2})/g, (_, code: string) => `%${code.toUpperCase()}`)
    .replace(/%(21|23|24|26|2B|2D|2E|5E|5F|60|7C|7E)/g, (_, hex: string) =>
      String.fromCharCode(parseInt(hex, 16)),
    );
  return `attachment; filename="${ascii}"; filename*=UTF-8''${quoted}`;
}
