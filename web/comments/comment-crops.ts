// Box crops use owner-scoped uploads. Work starts when the box is drawn;
// prepared sources and crops survive the viewer and failed upload attempts.
import { backendFor, resolveUrl } from "../backends/index.js";
import { parseConversationId } from "../backends/conversation-id/index.js";
import { holdPdfPage } from "../pdf-view.js";
import { inlineBoxSource } from "./box/index.js";
import { encodeRasterCrop } from "./crop-encoder.js";
import { apiPath } from "../../src/shared/api/index.js";
import { queueUpload } from "../upload-queue.js";
import { postUpload, UploadStalled } from "../upload-request.js";
import type { CommentBox } from "./comment-state.js";

interface ImagePixels {
  width: number;
  height: number;
  fromLocalPath: boolean;
}

export function commentBoxCoordinates(
  box: CommentBox,
  pixels?: ImagePixels | null,
): string {
  if (pixels) {
    const { width, height, fromLocalPath } = pixels;
    return `x=${Math.round(box.x * width)} y=${Math.round(box.y * height)} w=${Math.round(box.w * width)} h=${Math.round(box.h * height)} px in the ${width}×${height} ${fromLocalPath ? "preview" : "original"} (x,y = top-left)`;
  }
  const at = (value: number) => value.toFixed(2);
  return `x=${at(box.x)} y=${at(box.y)} w=${at(box.w)} h=${at(box.h)} (fractions of width and height; x,y = top-left)`;
}
interface ImageSource {
  bitmap: Promise<ImageBitmap>;
  refs: number;
}
const images = new WeakMap<HTMLImageElement, ImageSource>();
export interface PreparedCrop {
  readonly pixels: ImagePixels | null;
  readonly inlineSource?: Promise<string | null>;
  prepare(): Promise<Blob>;
  preview(): Promise<string | null>;
  release(): void;
}
/** Snapshot and start a crop while its viewer is still mounted. */
export function prepareCommentCrop(
  frame: Element | null,
  box: CommentBox,
): PreparedCrop {
  const image = frame?.querySelector("img");
  const page = frame?.querySelector("canvas");
  let pdf: ReturnType<typeof holdPdfPage> | null = null;
  try {
    if (page) pdf = holdPdfPage(page);
  } catch {}
  let source = image ? images.get(image) : undefined;
  if (image && !source) {
    const bitmap = image.complete
      ? createImageBitmap(image)
      : image.decode().then(() => createImageBitmap(image));
    source = { bitmap, refs: 0 };
    images.set(image, source);
    void source.bitmap.catch(() => {});
  }
  if (source) source.refs++;
  let preparing: Promise<Blob> | null = null;
  let preview: Promise<string | null> | undefined;
  let previewUrl: string | undefined;
  let released = false;
  const prepare = (): Promise<Blob> => {
    if (preparing) return preparing;
    preparing = (async () => {
      if (source) {
        return encodeRasterCrop(await source.bitmap, box);
      }
      if (pdf) {
        const canvas = await pdf.crop(box);
        const bitmap = await createImageBitmap(canvas);
        try {
          return await encodeRasterCrop(bitmap, { x: 0, y: 0, w: 1, h: 1 });
        } finally {
          bitmap.close();
        }
      }
      throw new Error("Box source unavailable");
    })().catch((error) => {
      preparing = null;
      throw error;
    });
    return preparing;
  };
  const crop: PreparedCrop = {
    inlineSource: box.image && frame ? inlineBoxSource(frame) : undefined,
    get pixels() {
      return image?.naturalWidth && image.naturalHeight
        ? {
            width: image.naturalWidth,
            height: image.naturalHeight,
            fromLocalPath: !!box.image && !!image.dataset.pathImage,
          }
        : null;
    },
    prepare,
    preview: () =>
      (preview ??= prepare().then((blob) =>
        released ? null : (previewUrl = URL.createObjectURL(blob)),
      )),
    release: () => {
      if (released) return;
      released = true;
      if (previewUrl) URL.revokeObjectURL(previewUrl);
      const done = preparing?.catch(() => {}) ?? Promise.resolve();
      void done.then(() => {
        pdf?.release();
        if (source && --source.refs === 0) {
          if (image) images.delete(image);
          void source.bitmap.then((bitmap) => bitmap.close()).catch(() => {});
        }
      });
    },
  };
  void prepare().catch(() => {});
  return crop;
}

/** Upload an encoded crop to the recipient's attachment collection, until `signal`
 * aborts; once another crop of this try has `stalled`, a queued one doesn't start. */
export async function uploadBlob(
  blob: Blob,
  filename: string,
  recipient: string,
  key: string,
  expires: number,
  signal: AbortSignal,
  stalled: () => boolean,
): Promise<string> {
  if (blob.size > 25 * 1024 * 1024)
    throw new Error("Crop exceeds upload limit");
  const body = new FormData();
  body.append("file", blob, filename);
  body.append("owner", parseConversationId(recipient).cid);
  body.append("crop_key", key);
  body.append("crop_expires", String(expires));
  const uploaded = (await queueUpload(async () => {
    signal.throwIfAborted();
    if (stalled()) throw new UploadStalled("upload stalled");
    return postUpload(
      backendFor(recipient),
      apiPath("POST /api/attachments", {}),
      body,
      filename,
      {
        stops: () => true,
        started: (cancel) => signal.addEventListener("abort", cancel),
      },
    );
  })) as { url: string };
  resolveUrl(backendFor(recipient), uploaded.url);
  return uploaded.url;
}
