// DOM-free parts of a composer message: its idempotency keys and the links that
// stand for uploaded files in its text.
import { attachmentIdFromUrl } from "../attachment-flow.js";

/** The message as the server takes it: one Markdown link per uploaded file. */
export function linkedMessage(
  text: string,
  files: readonly { filename: string; isImage: boolean; url: string | null }[],
): { content: string; attachmentIds: string[] } {
  let content = text;
  for (const { filename, isImage, url } of files)
    content += isImage
      ? `\n\n![${filename.replace(/[[\]\n]/g, " ").trim() || "image"}](${url})`
      : `\n\n[${filename.replace(/[[\]]/g, " ").trim() || "file"}](${url})`;
  return {
    content: content.trim(),
    attachmentIds: files
      .map(({ url }) => attachmentIdFromUrl(url!))
      .filter((id): id is string => !!id),
  };
}

// One server-valid idempotency id per job survives every send retry. Distinct
// sends mint distinct ids, preventing duplicate admission on lost acks.
export function newClientMessageId(): string {
  return `c-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** The id of a first message, which is also the id of the agent it creates. */
export const newAgentId = (): string =>
  Array.from(crypto.getRandomValues(new Uint8Array(6)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
