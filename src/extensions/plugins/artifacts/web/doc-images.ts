// Staged images preview through the owner; saved Markdown uses only sibling files.
import { page as viewer, backendFor } from "./services.js";
import { apiPath, parseConversationId } from "recurse/api";
import { ARTIFACT_IMAGE_UPLOAD_BYTES } from "../protocol";
import type { openSession } from "./save-session.js";

export function docImages(
  agent: string,
  session: Awaited<ReturnType<typeof openSession>>,
  signal: AbortSignal,
) {
  const backend = backendFor(agent);
  const cid = parseConversationId(agent).cid;
  return {
    preview(name: string) {
      const id = name.startsWith("image-") && name.slice(6);
      if (!id || !session.hasImage(id)) return;
      return backend.url(
        apiPath(
          "GET /api/conversations/{cid}/attachments/{attachment_id}/preview",
          { params: { cid, attachment_id: id } },
        ),
      );
    },
    async upload(file: File) {
      if (!/^image\/(?:png|jpeg|gif|webp)$/u.test(file.type))
        throw new Error("Choose a PNG, JPEG, GIF or WebP image.");
      if (file.size > ARTIFACT_IMAGE_UPLOAD_BYTES)
        throw new Error("Choose an image under 25 MiB.");
      const ext = file.type.split("/")[1];
      const { id } = await viewer
        .upload(
          agent,
          apiPath("POST /api/attachments", {
            query: { owner: cid, filename: `image.${ext}` },
          }),
          file,
          signal,
        )
        .catch(() => {
          throw new Error("Image upload failed. Try again.");
        });
      const alt =
        file.name
          .replace(/\.[^.]*$/u, "")
          .replace(/[^\p{L}\p{N} -]/gu, " ")
          .trim()
          .slice(0, 100) || "Image";
      session.stageImage(id);
      return `![${alt}](image-${id})`;
    },
  };
}
