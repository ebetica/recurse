// Images this tab uploaded: the thread shows the local copy, at its size, until
// the server's copy has loaded.
interface SentImage {
  /** Null once the server's image is in the browser's cache. */
  local: string | null;
  style: string;
}
const images = new Map<string, SentImage>();

/** Style that reserves an image's thread size before it loads. */
export function sentImageStyle(width: number, height: number): string {
  const shown = Math.min(width, (360 * width) / height);
  return `width:${shown}px;aspect-ratio:${width}/${height};`;
}
export const sentImage = (url: string): SentImage | undefined =>
  images.get(url);

/** Show `local` for the image at `url`, and free it once that has loaded. */
export function keepSentImage(
  url: string,
  serverUrl: string,
  local: string,
  style: string,
): void {
  const image: SentImage = { local, style };
  images.set(url, image);
  const server = new Image();
  server.onload = () => {
    image.local = null;
    setTimeout(() => URL.revokeObjectURL(local), 1000);
  };
  server.src = serverUrl;
}
