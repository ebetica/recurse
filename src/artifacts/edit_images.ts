// An image is added beside the edited page, never at a caller-supplied path.
import { dirname, join } from "node:path";
import { ARTIFACT_IMAGE_UPLOAD_BYTES } from "../shared/artifacts";
import { ArtifactInvalid, safeRel } from "./store";

export type ImageReader = (
  id: string,
  remaining: number,
) => Promise<Uint8Array>;

export function imageIds(
  value: unknown,
  files: Record<string, string>,
  limit: number,
): string[] {
  if (value === undefined) return [];
  const paths = Object.keys(files);
  if (
    !Array.isArray(value) ||
    value.length > limit ||
    paths.length !== 1 ||
    !paths[0]!.endsWith(".md") ||
    new Set(value).size !== value.length
  )
    throw new ArtifactInvalid(
      `attach up to ${limit} images to one Markdown page`,
    );
  for (const id of value) {
    if (
      typeof id !== "string" ||
      !/^[0-9a-f]{32}\.(?:png|jpe?g|gif|webp)$/u.test(id) ||
      !files[paths[0]!]!.includes(`image-${id}`)
    )
      throw new ArtifactInvalid(
        "expected an uploaded image in the edited page",
      );
  }
  return value.sort();
}

export async function uploadImages(
  page: string,
  ids: string[],
  read: ImageReader,
) {
  const images: Record<string, Uint8Array> = {};
  let left = ARTIFACT_IMAGE_UPLOAD_BYTES;
  for (const id of ids) {
    const path = safeRel(join(dirname(page), `image-${id}`));
    const bytes = await read(id, left);
    images[path] = bytes;
    left -= bytes.length;
  }
  return images;
}
