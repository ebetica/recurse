// Browser-only attachments share the composer's bounded owner lifecycle.
// Navigation changes rendering; promotion transfers; send takes; eviction
// disposes. Before the first composer owner, uploads report visible failure.
import { state } from "./state.js";
import { $, inputEl } from "./dom.js";
import { backendFor, resolveUrl } from "./backends/backend.js";
import { apiPath } from "../src/shared/api/index.js";
import {
  conversationId,
  parseConversationId,
} from "./backends/conversation-id/index.js";

const ownerBackend = (owner: AttachmentOwner) => backendFor(owner.id);
import { CLOSE_ICON, COPY_ERROR_ICON } from "./icons.js";
import {
  attachmentIdFromUrl,
  attachmentOwnerForSelection,
  type AttachmentOwner,
  type AttachmentSelection,
} from "./attachment-flow.js";
import { canSnapshotMessage } from "./composer/send.js";
import { setComposerSendState } from "./composer/index.js";
import { conversationUiState } from "./conversation-ui-state/store.js";
import { previewTargetFor } from "./image-preview.js";
import { setDrawingUploadCapture } from "./image-preview/drawing.js";
import { queueUpload, uploadBusy } from "./upload-queue.js";

// files.js registers the Files pane at import: a static import here would
// evaluate it (via composer.ts) before diff.js and flip the pane rail
// order, so load it lazily at the call sites instead.
function invalidateOwnedFiles(id: string): void {
  void import("./files.js").then((m) => m.invalidateFiles(id));
}

interface ReadyAttachment {
  url: string;
  isImage: boolean;
  filename: string;
}

interface RecoverableAttachment extends ReadyAttachment {
  owner: AttachmentOwner;
  uiOwnerId: string;
}

type UploadStatus = "uploading" | "failed" | "ready";

/** The server's per-file upload cap (MAX_FILE_BYTES): 1 GiB. */
const MAX_UPLOAD_BYTES = 1024 * 1024 * 1024;
/** Files up to the server's in-memory form cap keep the multipart format older backends accept. */
const FORM_UPLOAD_MAX_BYTES = 25 * 1024 * 1024;

interface StagedAttachment {
  url: string | null;
  isImage: boolean;
  filename: string;
  preview: string | null;
  file: File | null;
  resolveOwner: (() => Promise<AttachmentOwner>) | null;
  resolvedOwner: AttachmentOwner | null;
  status: UploadStatus;
  attempt: number;
  discarded: boolean;
  /** Fraction of bytes sent while uploading, when the browser reports it. */
  progress: number | null;
  /** Aborts the upload in flight. */
  cancel: (() => void) | null;
  /** Queued behind other uploads or waiting out a busy server. */
  waiting: boolean;
}

interface AttachmentOwnerState {
  entries: StagedAttachment[];
  // Retains the empty draft upload lease so owner abandonment releases it.
  draftToken: string | null;
}

const attachEl = $("#attachments")!;
const attachButton = $<HTMLButtonElement>("#attach")!;
const fileInput = $<HTMLInputElement>("#file-input")!;
let activeOwnerId = "";
let attachmentInputBlocked = false;
let attachmentError = "";

function revokePreview(entry: StagedAttachment): void {
  if (!entry.preview) return;
  URL.revokeObjectURL(entry.preview);
  entry.preview = null;
}

function createDraftToken(ownerId: string, backendLabel = ""): Promise<string> {
  const backend = backendFor(conversationId(backendLabel, "draft"));
  return backend.call("POST /api/attachment-drafts").then(async (response) => {
    if (!response.ok) throw new Error("attachment draft failed");
    const token: string | undefined = (await response.json()).id;
    if (!token) throw new Error("attachment draft missing id");
    const id = conversationId(backend.label, token);
    const ownerState = attachmentStates.get(ownerId);
    if (ownerState) ownerState.draftToken = id;
    else releaseDraftToken(id);
    return id;
  });
}

function releaseDraftToken(token: string): void {
  void backendFor(token)
    .call("DELETE /api/attachment-drafts/{token}", {
      params: { token: parseConversationId(token).cid },
    })
    .catch(() => {});
}

function releaseAttachmentUrl(url: string, owner: AttachmentOwner): void {
  const aid = attachmentIdFromUrl(url);
  if (!aid) return;
  void ownerBackend(owner)
    .call("DELETE /api/attachments/{name}", {
      params: { name: aid },
      query: { [owner.kind]: parseConversationId(owner.id).cid },
    })
    .then(() => {
      if (owner.kind === "owner") invalidateOwnedFiles(owner.id);
    })
    .catch(() => {});
}

function discard(entry: StagedAttachment): void {
  if (entry.discarded) return;
  entry.discarded = true;
  entry.attempt++;
  entry.cancel?.();
  entry.cancel = null;
  revokePreview(entry);
  if (entry.url && entry.resolvedOwner)
    releaseAttachmentUrl(entry.url, entry.resolvedOwner);
  entry.file = null;
  entry.resolveOwner = null;
}

function disposeOwnerAttachments(ownerState: AttachmentOwnerState): void {
  for (const entry of ownerState.entries) discard(entry);
  if (ownerState.draftToken) releaseDraftToken(ownerState.draftToken);
}

const attachmentStates =
  conversationUiState.ownerResource<AttachmentOwnerState>(
    disposeOwnerAttachments,
  );

function attachments(ownerId = activeOwnerId): StagedAttachment[] {
  return attachmentStates.get(ownerId)?.entries || [];
}

function rerenderOwner(ownerId: string): void {
  if (ownerId !== activeOwnerId) return;
  renderAttachments();
  refreshAttachmentSendState();
}

function rerenderEntry(ownerId: string, entry: StagedAttachment): void {
  if (ownerId === activeOwnerId || attachments().includes(entry))
    rerenderOwner(activeOwnerId);
}

function removeEntry(ownerId: string, entry: StagedAttachment): void {
  if (attachmentInputBlocked || ownerId !== activeOwnerId) return;
  const ownerState = attachmentStates.get(ownerId);
  const index = ownerState?.entries.indexOf(entry) ?? -1;
  if (!ownerState || index < 0) return;
  ownerState.entries.splice(index, 1);
  discard(entry);
  if (!ownerState.entries.length && !ownerState.draftToken)
    attachmentStates.take(ownerId);
  rerenderOwner(ownerId);
}

function renderAttachments(): void {
  attachEl.innerHTML = "";
  if (attachmentError) {
    const error = document.createElement("div");
    error.className = "attachment-error";
    error.setAttribute("role", "alert");
    error.innerHTML = COPY_ERROR_ICON;
    const message = document.createElement("span");
    message.textContent = attachmentError;
    error.append(message);
    attachEl.appendChild(error);
  }
  const ownerId = activeOwnerId;
  for (const entry of attachments(ownerId)) {
    const chip = document.createElement("div");
    const progressClass = entry.status === "ready" ? "" : ` ${entry.status}`;
    if (entry.isImage) {
      chip.className = `attach-chip${progressClass}`;
      const img = document.createElement("img");
      const preview = previewTargetFor(entry);
      // Invariant: Thumbnail from the preview address: a staged owner-scoped
      // URL serves forced-download bytes that never rasterize in an <img>.
      const url = preview?.url || entry.url || entry.preview || "";
      img.src =
        entry.url && entry.resolvedOwner
          ? resolveUrl(ownerBackend(entry.resolvedOwner), url)
          : url;
      img.alt = entry.filename || "image";
      // Spec: Only a saved conversation has a Files pane to open the image in.
      const owner = entry.resolvedOwner;
      const fileId =
        owner?.kind === "owner" && entry.url
          ? attachmentIdFromUrl(entry.url)
          : null;
      if (preview && owner && fileId) {
        const open = document.createElement("button");
        open.type = "button";
        open.className = "preview";
        open.setAttribute("aria-label", `Open ${preview.alt}`);
        img.alt = "";
        open.appendChild(img);
        open.onclick = () =>
          void import("./files.js").then((m) =>
            m.enlargeFileImage(owner.id, fileId),
          );
        chip.appendChild(open);
      } else {
        chip.appendChild(img);
      }
    } else {
      chip.className = `attach-chip file${progressClass}`;
      const name = document.createElement("span");
      name.className = "name";
      name.textContent = entry.filename || "file";
      chip.appendChild(name);
    }
    if (entry.status === "uploading" && entry.waiting) {
      const label = document.createElement("span");
      label.className = "upload-waiting";
      label.setAttribute("role", "status");
      label.textContent = "Waiting…";
      label.title = `Waiting to upload ${entry.filename}`;
      chip.appendChild(label);
    } else if (entry.status === "uploading" && entry.progress !== null) {
      const bar = document.createElement("div");
      bar.className = "upload-progress";
      bar.setAttribute("role", "progressbar");
      bar.setAttribute("aria-label", `Uploading ${entry.filename}`);
      const percent = Math.round(entry.progress * 100);
      bar.setAttribute("aria-valuenow", String(percent));
      const fill = document.createElement("div");
      fill.style.width = `${percent}%`;
      bar.appendChild(fill);
      chip.appendChild(bar);
    }
    if (entry.status === "failed") {
      const retry = document.createElement("button");
      retry.type = "button";
      retry.className = "retry";
      retry.textContent = "Retry";
      retry.disabled = attachmentInputBlocked;
      retry.onclick = () => {
        if (!attachmentInputBlocked && ownerId === activeOwnerId)
          void uploadEntry(ownerId, entry);
      };
      chip.appendChild(retry);
    }
    const remove = document.createElement("button");
    remove.className = "rm";
    remove.innerHTML = CLOSE_ICON;
    remove.title = "Remove";
    remove.setAttribute("aria-label", `Remove ${entry.filename}`);
    remove.disabled = attachmentInputBlocked;
    remove.onclick = () => removeEntry(ownerId, entry);
    chip.appendChild(remove);
    attachEl.appendChild(chip);
  }
}

export function hasStagedAttachments(): boolean {
  return attachments().length > 0;
}

export function hasAnyStagedAttachments(): boolean {
  return attachmentStates
    .entries()
    .some(([, ownerState]) => ownerState.entries.length > 0);
}

// Auth reload stores only completed upload metadata, never File/blob bytes. If
// any owner still has a local file or ambiguous POST, the caller refuses
// reload.
export function recoverableStagedAttachments(): RecoverableAttachment[] | null {
  const recovered: RecoverableAttachment[] = [];
  for (const [uiOwnerId, ownerState] of attachmentStates.entries()) {
    const entries = ownerState.entries;
    if (
      entries.some(
        (entry) =>
          entry.status !== "ready" || !entry.url || !entry.resolvedOwner,
      )
    )
      return null;
    recovered.push(
      ...entries.map((entry) => ({
        url: entry.url!,
        isImage: entry.isImage,
        filename: entry.filename,
        owner: { ...entry.resolvedOwner! },
        uiOwnerId,
      })),
    );
  }
  return recovered;
}

export function restoreStagedAttachments(
  items: RecoverableAttachment[],
  ownerId: (item: RecoverableAttachment) => string = (item) => item.uiOwnerId,
): void {
  for (const [id] of attachmentStates.entries()) attachmentStates.remove(id);
  const grouped = new Map<string, AttachmentOwnerState>();
  for (const item of items) {
    const id = ownerId(item);
    const ownerState = grouped.get(id) || { entries: [], draftToken: null };
    ownerState.entries.push({
      url: item.url,
      isImage: item.isImage,
      filename: item.filename,
      preview: null,
      file: null,
      resolveOwner: null,
      resolvedOwner: { ...item.owner },
      status: "ready",
      attempt: 0,
      discarded: false,
      progress: null,
      cancel: null,
      waiting: false,
    });
    if (item.owner.kind === "draft") ownerState.draftToken = item.owner.id;
    grouped.set(id, ownerState);
  }
  for (const [id, ownerState] of grouped) attachmentStates.set(id, ownerState);
  rerenderOwner(activeOwnerId);
}

export function transferStagedAttachmentOwner(
  fromOwnerId: string,
  toOwnerId: string,
): void {
  if (fromOwnerId === toOwnerId) return;
  const ownerState = attachmentStates.take(fromOwnerId);
  if (ownerState) attachmentStates.set(toOwnerId, ownerState);
  rerenderOwner(activeOwnerId);
}

export function refreshAttachmentSendState(): void {
  const staged = attachments();
  setComposerSendState(
    inputEl.value.length > 0 || staged.length > 0,
    !attachmentInputBlocked && canSnapshotMessage(inputEl.value, staged),
  );
}

function refreshAttachmentInputAvailability(): void {
  const unavailable = attachmentInputBlocked || !activeOwnerId;
  attachButton.disabled = unavailable;
  fileInput.disabled = unavailable;
  document.dispatchEvent(new Event("recurse:attachment-availability"));
}

export function setAttachmentInputBlocked(blocked: boolean): void {
  attachmentInputBlocked = blocked;
  refreshAttachmentInputAvailability();
  renderAttachments();
  refreshAttachmentSendState();
}

// XMLHttpRequest, not fetch: only it reports upload progress. Rejects on a
// non-2xx answer, a network failure or cancellation.
function sendWithProgress(
  url: string,
  body: Blob | FormData,
  entry: StagedAttachment,
  changed: () => void,
  recheck: () => Promise<unknown>,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", url);
    xhr.responseType = "json";
    if (!(body instanceof FormData))
      xhr.setRequestHeader("content-type", "application/octet-stream");
    let shown = 0;
    xhr.upload.onprogress = (event) => {
      if (!event.lengthComputable || !event.total) return;
      entry.progress = event.loaded / event.total;
      if (entry.progress - shown < 0.01 && entry.progress < 1) return;
      shown = entry.progress;
      changed();
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) return resolve(xhr.response);
      // Invariant: An expired session or revoked remote key is reported
      // through the API client, which owns the expiry reload and health.
      if (xhr.status === 401 || xhr.status === 424)
        void recheck().catch(() => {});
      if (xhr.status === 429)
        return reject(uploadBusy(xhr.getResponseHeader("retry-after")));
      reject(new Error("upload failed"));
    };
    xhr.onerror = () => reject(new Error("upload failed"));
    xhr.onabort = () => reject(new Error("upload cancelled"));
    entry.cancel = () => xhr.abort();
    xhr.send(body);
  });
}

async function uploadEntry(
  ownerId: string,
  entry: StagedAttachment,
): Promise<void> {
  if (
    entry.discarded ||
    !entry.file ||
    !entry.resolveOwner ||
    entry.status === "uploading"
  )
    return;
  const attempt = ++entry.attempt;
  entry.status = "uploading";
  rerenderEntry(ownerId, entry);
  let uploaded: { url: string; is_image?: boolean; filename?: string } | null =
    null;
  let owner: AttachmentOwner | null = null;
  try {
    owner = entry.resolvedOwner || (await entry.resolveOwner());
    if (entry.discarded || attempt !== entry.attempt) return;
    entry.resolvedOwner = owner;
    const cid = parseConversationId(owner.id).cid;
    // The query owner lets request auth scope a guest's upload.
    let url = apiPath("POST /api/attachments", {
      query: { [owner.kind]: cid },
    });
    let body: Blob | FormData = entry.file;
    if (entry.file.size <= FORM_UPLOAD_MAX_BYTES) {
      body = new FormData();
      body.append("file", entry.file);
      body.append(owner.kind, cid);
    } else {
      url = apiPath("POST /api/attachments", {
        query: { [owner.kind]: cid, filename: entry.file.name || "file" },
      });
    }
    entry.progress = 0;
    rerenderEntry(ownerId, entry);
    const target = owner;
    uploaded = (await queueUpload(
      () => {
        if (entry.discarded || attempt !== entry.attempt)
          return Promise.reject(new Error("upload cancelled"));
        return sendWithProgress(
          ownerBackend(target).url(url),
          body,
          entry,
          () => rerenderEntry(ownerId, entry),
          () => ownerBackend(target).api("/api/status"),
        );
      },
      (waiting) => {
        if (entry.waiting === waiting) return;
        entry.waiting = waiting;
        rerenderEntry(ownerId, entry);
      },
    )) as { url: string; is_image?: boolean; filename?: string };
    if (entry.discarded || attempt !== entry.attempt) {
      releaseAttachmentUrl(uploaded.url, owner);
      return;
    }
    resolveUrl(ownerBackend(owner), uploaded.url);
    entry.url = uploaded.url;
    if (typeof uploaded.is_image === "boolean")
      entry.isImage = uploaded.is_image;
    if (uploaded.filename) entry.filename = uploaded.filename;
    entry.status = "ready";
    entry.file = null;
    entry.resolveOwner = null;
    if (owner?.kind === "owner") invalidateOwnedFiles(owner.id);
    revokePreview(entry);
  } catch {
    if (!entry.discarded && attempt === entry.attempt) entry.status = "failed";
  } finally {
    entry.progress = null;
    entry.cancel = null;
    entry.waiting = false;
    rerenderEntry(ownerId, entry);
  }
}

setDrawingUploadCapture(() => {
  if (attachmentInputBlocked || !activeOwnerId) return null;
  const ownerId = activeOwnerId;
  return (file) => {
    if (attachmentInputBlocked || ownerId !== activeOwnerId)
      throw new Error("Attachment conversation changed");
    if (!addFiles([file])) throw new Error("Could not attach drawing");
  };
});

function addFiles(files: FileList | File[] | null): boolean {
  if (!files?.length) return false;
  if (!activeOwnerId) {
    attachmentError =
      "File not attached: the conversation was not ready. Please attach it again.";
    renderAttachments();
    return false;
  }
  if (attachmentInputBlocked) return false;
  attachmentError = "";
  const ownerId = activeOwnerId;
  // Invariant: Capture the saved id or live draft object once. Retrying later
  // must never consult whichever conversation happens to be selected then.
  const selection: AttachmentSelection = {
    selectedId: state.selectedId,
    draft: state.draft,
  };
  const backendLabel = state.draft?.backendLabel;
  let ownerState = attachmentStates.get(ownerId);
  if (!ownerState) {
    ownerState = { entries: [], draftToken: null };
    if (!attachmentStates.set(ownerId, ownerState)) return false;
  }
  const tooLarge: string[] = [];
  for (const file of files) {
    if (!file) continue;
    if (file.size > MAX_UPLOAD_BYTES) {
      tooLarge.push(file.name || "file");
      continue;
    }
    const isImage = !!(file.type && file.type.startsWith("image/"));
    const entry: StagedAttachment = {
      url: null,
      isImage,
      filename: file.name || "file",
      preview: isImage ? URL.createObjectURL(file) : null,
      file,
      resolveOwner: () =>
        attachmentOwnerForSelection(selection, () =>
          createDraftToken(ownerId, backendLabel),
        ),
      resolvedOwner: null,
      status: "failed",
      attempt: 0,
      discarded: false,
      progress: null,
      cancel: null,
      waiting: false,
    };
    ownerState.entries.push(entry);
    void uploadEntry(ownerId, entry);
  }
  if (tooLarge.length)
    attachmentError = `Not attached: ${tooLarge.join(", ")} ${tooLarge.length === 1 ? "is" : "are"} larger than 1 GB, the largest file you can attach.`;
  rerenderOwner(ownerId);
  return tooLarge.length < files.length;
}

// Returns this owner's send-safe snapshot, then clears without release: these
// stable URLs are about to become message content and are no longer unsent.
export function takeAttachmentsForSend(
  consume = true,
): ReadyAttachment[] | null {
  const ownerState = attachmentStates.get(activeOwnerId);
  const entries = ownerState?.entries || [];
  if (entries.some((entry) => entry.status !== "ready" || !entry.url))
    return null;
  const ready = entries.map((entry) => ({
    url: entry.url!,
    isImage: entry.isImage,
    filename: entry.filename,
  }));
  if (!consume) return ready;
  // Invariant: A text-only draft may already hold an empty upload lease after
  // its last chip was removed. Sending consumes that lease too; an empty send
  // does not.
  if (entries.length || (ownerState?.draftToken && inputEl.value.trim()))
    attachmentStates.take(activeOwnerId);
  for (const entry of entries) {
    revokePreview(entry);
    entry.file = null;
    entry.resolveOwner = null;
  }
  renderAttachments();
  refreshAttachmentSendState();
  return ready;
}

export function abandonStagedAttachments(ownerId = activeOwnerId): void {
  attachmentStates.remove(ownerId);
  rerenderOwner(ownerId);
}

attachButton.addEventListener("click", () => {
  if (!attachmentInputBlocked) fileInput.click();
});
fileInput.addEventListener("change", () => {
  if (!attachmentInputBlocked) addFiles(fileInput.files);
  fileInput.value = "";
});

$("#composer")!.addEventListener("paste", (event) => {
  if (attachmentInputBlocked) return;
  const items = (event as ClipboardEvent).clipboardData?.items;
  const files: File[] = [];
  if (items) {
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (item.kind !== "file") continue;
      const file = item.getAsFile();
      if (file) files.push(file);
    }
  }
  if (files.length) {
    event.preventDefault();
    addFiles(files);
  }
});

const composerEl = $("#composer")!;
let dragDepth = 0;
const dragHasFiles = (event: DragEvent): boolean =>
  !!event.dataTransfer && [...event.dataTransfer.types].includes("Files");
composerEl.addEventListener("dragenter", (event: DragEvent) => {
  if (attachmentInputBlocked || !dragHasFiles(event)) return;
  event.preventDefault();
  dragDepth++;
  composerEl.classList.add("dragover");
});
composerEl.addEventListener("dragover", (event: DragEvent) => {
  if (attachmentInputBlocked || !dragHasFiles(event)) return;
  event.preventDefault();
});
composerEl.addEventListener("dragleave", () => {
  if (--dragDepth <= 0) {
    dragDepth = 0;
    composerEl.classList.remove("dragover");
  }
});
composerEl.addEventListener("drop", (event: DragEvent) => {
  if (attachmentInputBlocked) return;
  const files = event.dataTransfer?.files;
  if (!files?.length) return;
  event.preventDefault();
  dragDepth = 0;
  composerEl.classList.remove("dragover");
  addFiles(files);
});

document.addEventListener("recurse:composer-state-restored", (event) => {
  const ownerId = (event as CustomEvent<{ ownerId?: unknown }>).detail?.ownerId;
  if (typeof ownerId !== "string") return;
  if (activeOwnerId && ownerId !== activeOwnerId) attachmentError = "";
  activeOwnerId = ownerId;
  refreshAttachmentInputAvailability();
  renderAttachments();
  refreshAttachmentSendState();
});
refreshAttachmentInputAvailability();
