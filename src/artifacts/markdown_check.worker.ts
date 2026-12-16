// Checks one Markdown file for the Artifact commit budget off the server's
// event loop: a 100 MB file takes seconds to scan.
import { documentMarkdownComplexity } from "../shared/markdown";

declare const self: Worker;

self.onmessage = ({ data }: MessageEvent<Uint8Array>) => {
  self.postMessage(documentMarkdownComplexity(new TextDecoder().decode(data)));
};
