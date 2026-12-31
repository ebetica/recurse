// Browser image load/decode boundary for Artifact placeholders.
/** Fired from an image's failure notice once it replaces the image. */
export const IMAGE_FAILED_EVENT = "recurse:image-failed";

interface ArtifactImageElement {
  src: string;
  complete: boolean;
  naturalWidth: number;
  naturalHeight: number;
  addEventListener(
    type: "load" | "error",
    listener: () => void,
    options?: AddEventListenerOptions,
  ): void;
  removeEventListener(type: "load" | "error", listener: () => void): void;
  removeAttribute(name: string): void;
  decode?(): Promise<void>;
}

interface DecodedArtifactImage {
  width: number;
  height: number;
}

async function loadDecodedArtifactImage(
  image: ArtifactImageElement,
  source: string,
  signal?: AbortSignal,
): Promise<DecodedArtifactImage> {
  if (signal?.aborted)
    throw new DOMException("Image load aborted", "AbortError");
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error | DOMException) => {
      if (settled) return;
      settled = true;
      image.removeEventListener("load", loaded);
      image.removeEventListener("error", failed);
      signal?.removeEventListener("abort", aborted);
      if (error) reject(error);
      else resolve();
    };
    const loaded = () => finish();
    const failed = () =>
      finish(new Error("Artifact image could not be loaded"));
    const aborted = () => {
      image.removeAttribute("src");
      finish(new DOMException("Image load aborted", "AbortError"));
    };
    image.addEventListener("load", loaded, { once: true });
    image.addEventListener("error", failed, { once: true });
    signal?.addEventListener("abort", aborted, { once: true });
    image.src = source;
    // Invariant: A cached success may complete synchronously without a later
    // load event. complete can remain transiently true with zero dimensions
    // just after src changes, so only positive dimensions settle here; real
    // failures emit error.
    if (image.complete && image.naturalWidth > 0) queueMicrotask(loaded);
  });
  if (signal?.aborted)
    throw new DOMException("Image load aborted", "AbortError");
  if (image.decode)
    try {
      const decoding = image.decode();
      if (!signal) await decoding;
      else
        await new Promise<void>((resolve, reject) => {
          const aborted = () => {
            image.removeAttribute("src");
            reject(new DOMException("Image load aborted", "AbortError"));
          };
          signal.addEventListener("abort", aborted, { once: true });
          decoding
            .then(resolve, reject)
            .finally(() => signal.removeEventListener("abort", aborted));
        });
    } catch (error) {
      // Invariant: Chromium may reject decode() for a loaded, dimensioned SVG
      // even though it is already renderable in <img>. A load with no
      // dimensions remains broken.
      if (signal?.aborted || image.naturalWidth <= 0) throw error;
    }
  if (signal?.aborted)
    throw new DOMException("Image load aborted", "AbortError");
  if (image.naturalWidth <= 0)
    throw new Error("Artifact image could not be decoded");
  return { width: image.naturalWidth, height: image.naturalHeight };
}

function imageDimension(
  image: HTMLImageElement,
  attribute: "width" | "height",
): { value: number; unit: "px" | "%" } | null {
  const raw = image.getAttribute(attribute);
  const percent = /^([+-]?(?:\d+(?:\.\d*)?|\.\d+))%$/.exec(raw?.trim() ?? "");
  if (percent)
    return { value: Math.min(100, Math.max(1, Number(percent[1]))), unit: "%" };
  const pixels = Number(raw);
  return pixels > 0 ? { value: pixels, unit: "px" } : null;
}

export function imagePlaceholder(
  image: HTMLImageElement,
  standalone = false,
): HTMLElement {
  const frame = document.createElement("span");
  frame.className = `artifact-image-frame${standalone ? " standalone" : ""}`;
  frame.setAttribute("aria-busy", "true");
  if (!standalone) {
    frame.setAttribute("role", "img");
    frame.setAttribute("aria-label", image.alt);
  }
  const width = imageDimension(image, "width");
  const height = imageDimension(image, "height");
  if (width?.unit === "%") {
    frame.style.width = `${width.value}%`;
  } else if (width && height?.unit === "px") {
    frame.style.aspectRatio = `${width.value} / ${height.value}`;
    frame.style.width = `${width.value}px`;
  } else {
    frame.style.width = "min(100%, 640px)";
  }
  const skeleton = document.createElement("span");
  skeleton.className = "artifact-image-placeholder";
  skeleton.setAttribute("aria-hidden", "true");
  image.hidden = true;
  image.decoding = "async";
  frame.appendChild(skeleton);
  return frame;
}

export async function revealArtifactImage(
  frame: HTMLElement,
  image: HTMLImageElement,
  source: string,
  signal: AbortSignal,
): Promise<boolean> {
  try {
    // Invariant: A failed thumbnail (a connected backend without the route)
    // retries once as the original preview.
    const dimensions = await loadDecodedArtifactImage(
      image,
      source,
      signal,
    ).catch((error) => {
      if (signal.aborted || !source.endsWith("/thumbnail")) throw error;
      const original = source.replace(/\/thumbnail$/, "/preview");
      return loadDecodedArtifactImage(image, original, signal);
    });
    if (signal.aborted || !frame.parentNode) return false;
    const width = imageDimension(image, "width");
    const height = imageDimension(image, "height");
    frame.style.aspectRatio = `${dimensions.width} / ${dimensions.height}`;
    if (width?.unit === "%") {
      frame.style.width = `min(${width.value}%, ${dimensions.width}px)`;
    } else {
      let requestedWidth = dimensions.width;
      if (width) requestedWidth = width.value;
      // A document flows vertically, so a height percentage uses the image's own height.
      else if (height?.unit === "%") requestedWidth *= height.value / 100;
      else if (height) requestedWidth *= height.value / dimensions.height;
      frame.style.width = `${Math.min(requestedWidth, dimensions.width)}px`;
    }
    image.hidden = false;
    frame.querySelector(".artifact-image-placeholder")?.remove();
    frame.removeAttribute("aria-busy");
    frame.removeAttribute("role");
    frame.removeAttribute("aria-label");
    return true;
  } catch {
    return false;
  }
}
