// Pure formatting and URL helpers for agent-attached file controls. The URL is
// derived only from backend-issued conversation/attachment ids; authored paths
// and Markdown never enter this boundary.

import { backendFor } from "./backends/backend.js";
import { apiPath } from "../src/shared/api/index.js";
import { endpoint, imageVersion } from "./working-folder-url.js";

export function attachmentSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024)
    return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0)} MB`;
}

export function agentAttachmentHref(
  conversationId: string,
  attachmentId: string,
): string {
  return backendFor(conversationId).url(
    apiPath("GET /api/conversations/{cid}/attachments/{attachment_id}", {
      params: { cid: conversationId, attachment_id: attachmentId },
    }),
  );
}

/** Thread-sized image; opening it full-screen loads the original. */
export function agentAttachmentThumbnailHref(
  conversationId: string,
  attachmentId: string,
): string {
  return `${agentAttachmentHref(conversationId, attachmentId)}/thumbnail`;
}

type AttachmentSummary = {
  id?: string;
  name?: string;
  size?: number;
  inline_media_type?: string | null;
  unavailable?: "copied" | "missing";
  path?: string;
  machine?: string;
};

type AgentAttachmentView =
  | {
      kind: "image";
      id: string;
      href: string;
      previewHref: string;
      alt: string;
      previewLabel: string;
      downloadName: string;
      downloadLabel: string;
    }
  | {
      kind: "file";
      id: string;
      href: string;
      name: string;
      size: string;
      downloadName: string;
      downloadLabel: string;
    }
  | {
      kind: "path";
      id?: string;
      name: string;
      path: string;
      machine: string;
      href: string;
      previewHref: string | null;
    }
  | {
      kind: "unavailable";
      name: string;
      size: string;
      state: string;
    };

/** SVG shows as an image everywhere, like the allowlisted rasters. */
function showsAsImage(item: {
  name?: string;
  inline_media_type?: string | null;
}): boolean {
  return !!item.inline_media_type || /\.svg$/i.test(item.name ?? "");
}

function downloadLabel(name: string, size: string): string {
  return `Download ${name}${size ? `, ${size}` : ""}`;
}

/** Image controls share the published filename with their visible caption. */
export function agentAttachmentView(
  conversationId: string,
  item: AttachmentSummary,
): AgentAttachmentView {
  const name = item.name || "File";
  const size = item.size && item.size > 0 ? attachmentSize(item.size) : "";
  if (item.path)
    return {
      kind: "path",
      ...(item.id ? { id: item.id } : {}),
      name,
      path: item.path,
      machine: item.machine ?? "",
      href: endpoint(
        conversationId,
        "GET /api/conversations/{cid}/tree/raw",
        item.machine
          ? { path: item.path, machine: item.machine }
          : { path: item.path },
      ),
      // Named publications open through Explorer with their recorded machine.
      previewHref:
        showsAsImage(item) && !item.machine
          ? backendFor(conversationId).url(
              apiPath("GET /api/conversations/{cid}/path-image", {
                params: { cid: conversationId },
                query: {
                  path: item.path,
                  v: imageVersion(conversationId, item.id),
                  thumbnail: "1",
                },
              }),
            )
          : null,
    };
  if (!item.id || item.unavailable) {
    return {
      kind: "unavailable",
      name,
      size,
      state: attachmentUnavailableLabel(item.unavailable),
    };
  }
  const href = agentAttachmentHref(conversationId, item.id);
  if (showsAsImage(item)) {
    const alt = item.name || "Attached image";
    return {
      kind: "image",
      id: item.id,
      href,
      previewHref: agentAttachmentThumbnailHref(conversationId, item.id),
      alt,
      previewLabel: `Open ${alt}`,
      downloadName: item.name || "download",
      downloadLabel: downloadLabel(item.name || "image", size),
    };
  }
  return {
    kind: "file",
    id: item.id,
    href,
    name,
    size,
    downloadName: item.name || "download",
    downloadLabel: downloadLabel(item.name || "file", size),
  };
}

export function agentAttachmentLayout(items: AttachmentSummary[]): string {
  const images = items.filter(
    (item) =>
      (!!item.id || !!item.path) && !item.unavailable && showsAsImage(item),
  ).length;
  if (images === 1) return "images-one";
  if (images === 2) return "images-two";
  if (images > 2) return "images-many";
  return "images-none";
}

function attachmentUnavailableLabel(
  reason: AttachmentSummary["unavailable"],
): string {
  return reason === "copied"
    ? "Unavailable in copied conversation"
    : "File unavailable";
}
