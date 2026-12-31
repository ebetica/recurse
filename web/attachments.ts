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
  type SendFile,
} from "./attachment-flow.js";
import {
  dropBytes,
  loadBytes,
  newFileKey,
  waitingFiles,
} from "./waiting-files.js";
import { setComposerSendState } from "./composer/index.js";
import { conversationUiState } from "./conversation-ui-state/store.js";
import { previewTargetFor } from "./image-preview.js";
import { scopedAttachmentPreviewHref } from "./image-preview/index.js";
import { keepSentImage, sentImageStyle } from "./sent-images.js";
import { setDrawingUploadCapture } from "./image-preview/drawing.js";
import { queueUpload } from "./upload-queue.js";
import {
  PartsUnsupported,
  postParts,
  postUpload,
  UPLOAD_PART_BYTES,
  UploadRefused,
} from "./upload-request.js";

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

const GB = 1024 * 1024 * 1024;
/** The server's per-file upload cap (MAX_FILE_BYTES). */
const MAX_UPLOAD_GB = 10;
/** Every server without parts takes this much in one request. */
const MAX_SINGLE_UPLOAD_GB = 1;
/** Files up to the server's in-memory form cap keep the multipart format older backends accept. */
const FORM_UPLOAD_MAX_BYTES = 25 * 1024 * 1024;

/** Failed tries, while connected, before a sent message's upload gives up. */
const MAX_TRIES = 8;

export interface StagedAttachment {
  /** Names the bytes in this browser, and an upload in parts on the server. */
  key: string;
  /** The server may hold part of this file. */
  inParts: boolean;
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
  /** Why the server turned the last try down. */
  refused: string | null;
  /** The upload in flight. */
  done: Promise<void> | null;
  /** Reserves the image's size in the chat. */
  imageStyle: string;
  /** Repaints the chat for a file whose message was sent. */
  sent: (() => void) | null;
}

function stagedAttachment(
  fields: Partial<StagedAttachment> &
    Pick<StagedAttachment, "filename" | "isImage">,
): StagedAttachment {
  return {
    key: newFileKey(),
    inParts: false,
    url: null,
    preview: null,
    file: null,
    resolveOwner: null,
    resolvedOwner: null,
    status: "failed",
    attempt: 0,
    discarded: false,
    progress: null,
    cancel: null,
    waiting: false,
    refused: null,
    done: null,
    imageStyle: "",
    sent: null,
    ...fields,
  };
}

function showLocalImage(entry: StagedAttachment): void {
  if (!entry.isImage || !entry.file) return;
  entry.preview = URL.createObjectURL(entry.file);
  const image = new Image();
  image.onload = () => {
    entry.imageStyle = sentImageStyle(image.naturalWidth, image.naturalHeight);
  };
  image.src = entry.preview;
}

interface AttachmentOwnerState {
  entries: StagedAttachment[];
  // Retains the empty draft upload lease so owner abandonment releases it.
  draftToken: string | null;
}

const attachEl = $("#attachments")!;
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
  return backend
    .call("POST /api/attachment-drafts", {}, { timeoutMs: 30_000 })
    .then(async (response) => {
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
  if (aid) releaseAttachment(aid, owner);
}

function releaseAttachment(aid: string, owner: AttachmentOwner): void {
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
  else if (entry.inParts && entry.resolvedOwner)
    releaseAttachment(entry.key, entry.resolvedOwner);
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
  if (entry.sent) return entry.sent();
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
    ownerState.entries.push(
      stagedAttachment({
        url: item.url,
        isImage: item.isImage,
        filename: item.filename,
        resolvedOwner: { ...item.owner },
        status: "ready",
      }),
    );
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

/** Whether Send must wait for the agent being created: nothing may overtake a
 * first message's files, and later files have nowhere to upload yet. */
export function awaitsAgent(staged: readonly StagedAttachment[]): boolean {
  const creator = state.draft?.creator;
  return (
    !!creator &&
    (!!creator.files || staged.some((entry) => entry.status !== "ready"))
  );
}

export function refreshAttachmentSendState(): void {
  const staged = attachments();
  setComposerSendState(
    inputEl.value.length > 0 || staged.length > 0,
    !attachmentInputBlocked &&
      !awaitsAgent(staged) &&
      (!!inputEl.value.trim() || staged.length > 0),
    !attachmentInputBlocked && !!activeOwnerId,
  );
}

function notifyAttachmentAvailability(): void {
  document.dispatchEvent(new Event("recurse:attachment-availability"));
}

export function setAttachmentInputBlocked(blocked: boolean): void {
  attachmentInputBlocked = blocked;
  notifyAttachmentAvailability();
  renderAttachments();
  refreshAttachmentSendState();
}

function uploadEntry(ownerId: string, entry: StagedAttachment): Promise<void> {
  if (entry.status === "uploading") return entry.done!;
  return (entry.done = runUpload(ownerId, entry));
}

async function runUpload(
  ownerId: string,
  entry: StagedAttachment,
): Promise<void> {
  if (entry.discarded || !entry.file || !entry.resolveOwner) return;
  const attempt = ++entry.attempt;
  entry.status = "uploading";
  entry.refused = null;
  rerenderEntry(ownerId, entry);
  let uploaded: { url: string; is_image?: boolean; filename?: string };
  let owner: AttachmentOwner | null = null;
  try {
    owner = entry.resolvedOwner || (await entry.resolveOwner());
    if (entry.discarded || attempt !== entry.attempt) return;
    entry.resolvedOwner = owner;
    const cid = parseConversationId(owner.id).cid;
    const file = entry.file;
    // The query owner lets request auth scope a guest's upload.
    let url = apiPath("POST /api/attachments", {
      query: { [owner.kind]: cid },
    });
    let body: Blob | FormData = file;
    if (file.size <= FORM_UPLOAD_MAX_BYTES) {
      body = new FormData();
      body.append("file", file);
      body.append(owner.kind, cid);
    } else {
      url = apiPath("POST /api/attachments", {
        query: { [owner.kind]: cid, filename: file.name || "file" },
      });
    }
    entry.progress = 0;
    rerenderEntry(ownerId, entry);
    const target = owner;
    const backend = ownerBackend(target);
    let shown = 0;
    const watch = {
      stops: () => !!entry.sent,
      started: (cancel: () => void) => (entry.cancel = cancel),
      progress: (fraction: number) => {
        entry.progress = fraction;
        if (Math.abs(fraction - shown) < 0.01 && fraction < 1) return;
        shown = fraction;
        rerenderEntry(ownerId, entry);
      },
    };
    const waiting = (isWaiting: boolean) => {
      if (entry.waiting === isWaiting) return;
      entry.waiting = isWaiting;
      rerenderEntry(ownerId, entry);
    };
    const inOneRequest = () =>
      queueUpload(() => {
        if (entry.discarded || attempt !== entry.attempt)
          return Promise.reject(new Error("upload cancelled"));
        return postUpload(backend, url, body, entry.filename, watch);
      }, waiting) as Promise<{ url: string }>;
    const inParts = () => {
      entry.inParts = true;
      const path = (offset: number | null) =>
        apiPath("PUT /api/attachments/{name}", {
          params: { name: entry.key },
          query: {
            [target.kind]: cid,
            filename: file.name || "file",
            size: String(file.size),
            ...(offset === null ? {} : { offset: String(offset) }),
          },
        });
      return postParts(backend, path, file, entry.filename, {
        ...watch,
        // Stopping costs little here: the next try continues.
        stops: () => true,
        // Between its parts a started upload keeps showing its progress.
        waiting: (isWaiting) => waiting(isWaiting && !entry.progress),
      }).catch((error) => {
        if (!(error instanceof PartsUnsupported)) throw error;
        entry.inParts = false;
        if (file.size <= MAX_SINGLE_UPLOAD_GB * GB) return inOneRequest();
        const refusal = `Not attached: ${entry.filename} is larger than ${MAX_SINGLE_UPLOAD_GB} GB, the largest file ${backend.label || "this server"} can take.`;
        if (!entry.sent && ownerId === activeOwnerId) attachmentError = refusal;
        throw new UploadRefused(refusal);
      });
    };
    uploaded = await (file.size > UPLOAD_PART_BYTES
      ? inParts()
      : inOneRequest());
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
    if (!entry.sent) revokePreview(entry);
  } catch (error) {
    if (entry.discarded || attempt !== entry.attempt) return;
    entry.status = "failed";
    if (error instanceof UploadRefused) entry.refused = error.message;
  } finally {
    if (attempt === entry.attempt) {
      entry.progress = entry.status === "ready" ? 1 : null;
      entry.cancel = null;
      entry.waiting = false;
      rerenderEntry(ownerId, entry);
    }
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

/** Where picked files go, captured before any wait. */
const pickTarget = () => ({
  ownerId: activeOwnerId,
  selection: {
    selectedId: state.selectedId,
    draft: state.draft,
  } satisfies AttachmentSelection,
  backendLabel: state.draft?.backendLabel,
});

export function addFiles(
  files: readonly File[],
  { ownerId, selection, backendLabel } = pickTarget(),
  keys?: Map<File, string>,
): boolean {
  if (!files?.length) return false;
  if (!activeOwnerId) {
    attachmentError =
      "File not attached: the conversation was not ready. Please attach it again.";
    renderAttachments();
    return false;
  }
  if (attachmentInputBlocked) return false;
  attachmentError = "";
  let ownerState = attachmentStates.get(ownerId);
  if (!ownerState) {
    ownerState = { entries: [], draftToken: null };
    if (!attachmentStates.set(ownerId, ownerState)) return false;
  }
  const tooLarge: string[] = [];
  for (const file of files) {
    if (!file) continue;
    if (file.size > MAX_UPLOAD_GB * GB) {
      tooLarge.push(file.name || "file");
      continue;
    }
    const isImage = !!(file.type && file.type.startsWith("image/"));
    const entry = stagedAttachment({
      key: keys?.get(file) ?? newFileKey(),
      isImage,
      filename: file.name || "file",
      file,
      resolveOwner: () =>
        attachmentOwnerForSelection(selection, () =>
          createDraftToken(ownerId, backendLabel),
        ),
    });
    showLocalImage(entry);
    ownerState.entries.push(entry);
    void uploadEntry(ownerId, entry);
  }
  if (tooLarge.length)
    attachmentError = `Not attached: ${tooLarge.join(", ")} ${tooLarge.length === 1 ? "is" : "are"} larger than ${MAX_UPLOAD_GB} GB, the largest file you can attach.`;
  rerenderOwner(ownerId);
  return tooLarge.length < files.length;
}

// Returns this owner's files, then clears without release: they are about to
// become message content and are no longer unsent.
export function takeAttachmentsForSend(consume = true): StagedAttachment[] {
  const ownerState = attachmentStates.get(activeOwnerId);
  const entries = [...(ownerState?.entries ?? [])];
  if (!consume) return entries;
  // Invariant: A text-only draft may already hold an empty upload lease after
  // its last chip was removed. Sending consumes that lease too; an empty send
  // does not.
  if (entries.length || (ownerState?.draftToken && inputEl.value.trim()))
    attachmentStates.take(activeOwnerId);
  renderAttachments();
  refreshAttachmentSendState();
  return entries;
}

/** Follow sent files in the chat instead of the composer. */
export function followSent(entries: StagedAttachment[], sent: () => void) {
  for (const entry of entries) {
    entry.sent = sent;
    waitingFiles.set(entry.key, entry);
    void readStored(entry);
  }
}

/** Load a waiting file's bytes after a reload or in another tab. */
async function readStored(entry: StagedAttachment): Promise<void> {
  if (entry.status === "ready" || entry.file) return;
  const file = await loadBytes(entry.key);
  if (!file || entry.file || entry.discarded) return;
  entry.file = file;
  showLocalImage(entry);
  entry.sent?.();
}

/** A waiting message's file, read back from this browser's storage. */
export function storedAttachment(
  { key, name, isImage, url }: SendFile,
  convId: string,
): StagedAttachment {
  const owner = { kind: "owner", id: convId } as const;
  return stagedAttachment({
    key,
    filename: name,
    isImage,
    url: url ?? null,
    status: url ? "ready" : "failed",
    resolvedOwner: owner,
    resolveOwner: () => Promise.resolve(owner),
  });
}

/** Point a sent draft's files at the agent it created; `null` only stops them. */
export function moveToAgent(
  entries: StagedAttachment[],
  convId: string | null,
): void {
  const owner = convId ? ({ kind: "owner", id: convId } as const) : null;
  for (const entry of entries) {
    // Until then the draft's token still deletes what has arrived.
    if (owner) entry.resolvedOwner = owner;
    if (entry.status === "ready") continue;
    entry.attempt++;
    entry.cancel?.();
    entry.cancel = null;
    entry.status = "failed";
    entry.progress = null;
    entry.waiting = false;
    entry.resolveOwner = owner && (() => Promise.resolve(owner));
  }
}

/** Upload a sent file, retrying quietly; throws UploadRefused to give up. */
async function uploadSentFile(
  entry: StagedAttachment,
  convId: string,
): Promise<void> {
  await readStored(entry);
  if (entry.status !== "ready" && !entry.file && !entry.discarded)
    throw new UploadRefused(
      `${entry.filename} isn't saved in this browser. Retry in the tab you sent it from, or choose Edit and attach it again.`,
    );
  for (let tries = 0, failures = 0; ; tries++) {
    if (entry.status !== "ready") await uploadEntry(convId, entry);
    // Uploading may have finished while this tab waited.
    if ((entry.status as UploadStatus) === "ready" || entry.discarded) return;
    if (backendFor(convId).connectionHealth.snapshot().phase === "connected")
      failures++;
    // An upload in parts has already tried again on its own.
    if (entry.refused || failures >= (entry.inParts ? 1 : MAX_TRIES))
      throw new UploadRefused(
        entry.refused ?? `Couldn't upload ${entry.filename}.`,
      );
    await new Promise((resolve) =>
      setTimeout(resolve, Math.min(30_000, 1000 * 2 ** tries)),
    );
  }
}

export async function uploadSent(
  entries: StagedAttachment[],
  convId: string,
): Promise<void> {
  const results = await Promise.allSettled(
    entries.map((entry) => uploadSentFile(entry, convId)),
  );
  for (const result of results)
    if (result.status === "rejected") throw result.reason;
}

/** Stop following a message's files. Only the tab that linked or removed them
 * deletes their stored bytes, after saving that. */
export function releaseSent(
  entries: StagedAttachment[],
  by: "linked" | "removed" | "another tab",
): void {
  const removed = by === "removed";
  for (const entry of entries) {
    waitingFiles.delete(entry.key);
    if (by !== "another tab") dropBytes(entry.key);
    const image = entry.url && scopedAttachmentPreviewHref(entry.url);
    const owner = entry.resolvedOwner;
    if (!removed && image && owner && entry.preview && entry.imageStyle) {
      keepSentImage(
        image,
        resolveUrl(ownerBackend(owner), image),
        entry.preview,
        entry.imageStyle,
      );
      entry.preview = null;
    }
    // Another tab may have sent the message, so only removal deletes a file.
    if (!removed) {
      entry.url = null;
      entry.inParts = false;
    }
    discard(entry);
  }
}

/** Put an undelivered message's files back in the composer. */
export async function returnToComposer(
  entries: StagedAttachment[],
): Promise<void> {
  const target = pickTarget();
  const { ownerId } = target;
  const missing: string[] = [];
  // The same key continues what the server already has.
  const files = new Map<File, string>();
  for (const entry of entries) {
    waitingFiles.delete(entry.key);
    if (entry.status === "ready") {
      dropBytes(entry.key);
      continue;
    }
    const file = entry.file ?? (await loadBytes(entry.key));
    if (file) {
      files.set(file, entry.key);
      entry.inParts = false;
    } else missing.push(entry.filename);
    dropBytes(entry.key);
    discard(entry);
  }
  const ready = entries.filter((entry) => entry.status === "ready");
  if (ready.length) {
    const ownerState = attachmentStates.get(ownerId) ?? {
      entries: [],
      draftToken: null,
    };
    for (const entry of ready) {
      entry.sent = null;
      revokePreview(entry);
      if (entry.resolvedOwner?.kind === "draft")
        ownerState.draftToken = entry.resolvedOwner.id;
    }
    ownerState.entries.unshift(...ready);
    attachmentStates.set(ownerId, ownerState);
  }
  addFiles([...files.keys()], target, files);
  if (missing.length)
    attachmentError = `No longer in this browser, attach again: ${missing.join(", ")}.`;
  rerenderOwner(ownerId);
}

export function abandonStagedAttachments(ownerId = activeOwnerId): void {
  attachmentStates.remove(ownerId);
  rerenderOwner(ownerId);
}

for (const name of ["paste", "drop"] as const)
  $("#composer-shell")!.addEventListener(name, (event) => {
    // Handle early files after the picker, before the dock cancels drops.
    if (
      event.defaultPrevented ||
      attachmentInputBlocked ||
      !$("#composer-preview")
    )
      return;
    const files = (
      "clipboardData" in event ? event.clipboardData : event.dataTransfer
    )?.files;
    if (!files?.length || !$("#composer")?.contains(event.target as Node))
      return;
    event.preventDefault();
    addFiles([...files]);
  });

for (const name of ["dragover", "drop"] as const)
  document.addEventListener(name, (event) => {
    // A dropped file must not navigate away from a draft, even without a picker.
    if (event.dataTransfer?.types.includes("Files")) event.preventDefault();
  });

document.addEventListener("recurse:composer-state-restored", (event) => {
  const ownerId = (event as CustomEvent<{ ownerId?: unknown }>).detail?.ownerId;
  if (typeof ownerId !== "string") return;
  if (activeOwnerId && ownerId !== activeOwnerId) attachmentError = "";
  activeOwnerId = ownerId;
  notifyAttachmentAvailability();
  renderAttachments();
  refreshAttachmentSendState();
});
notifyAttachmentAvailability();
