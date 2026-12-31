// @tla specs/tla/conversation/ConversationRun.tla: Save/Reload retain the client key.
// Messages persist before the composer clears, one key each; the browser lock
// fences delivery and removal. One with `files` was never delivered: after the
// uploads, one write replaces it with an ordinary message that links them.
import { html, nothing } from "lit";
import { backendFor, resolveUrl } from "../backends/index.js";
import { parseConversationId } from "../backends/conversation-id/index.js";
import { withBrowserSendLock } from "../comments/send-lock/index.js";
import { previewTargetFor } from "../image-preview.js";
import {
  bubbleImage,
  namedBubble,
  personMessage,
} from "../thread-render/index.js";
import {
  pendingMessageDismissButton,
  pendingMessageRemoveButton,
} from "../pending-queue/index.js";
import { dropBytes, waitingFiles } from "../waiting-files.js";
import { validSendFile, type SendFile } from "../attachment-flow.js";
import type { Message } from "../types.js";

export interface SavedSend {
  convId: string;
  content: string;
  // Absent while files wait, so older pages skip the message.
  attachmentIds?: string[];
  files?: SendFile[];
  // Its files have been uploaded; it keeps its place in the chat.
  waited?: boolean;
  clientId: string;
  sinceOffset: number;
  created: number;
  failed: boolean;
  error?: string;
}
const PREFIX = "recurse-composer-outbox-v1:";
const entries = new Map<string, SavedSend>();

function valid(value: unknown): value is SavedSend {
  if (!value || typeof value !== "object") return false;
  const send = value as SavedSend;
  try {
    if (
      typeof send.convId !== "string" ||
      send.convId.length > 128 ||
      !/^[A-Za-z0-9_-]+$/.test(parseConversationId(send.convId).cid)
    )
      return false;
  } catch {
    return false;
  }
  return (
    typeof send.content === "string" &&
    send.content.length <= 2_000_000 &&
    typeof send.clientId === "string" &&
    /^[A-Za-z0-9._-]{1,64}$/.test(send.clientId) &&
    (send.files
      ? Array.isArray(send.files) && send.files.every(validSendFile)
      : Array.isArray(send.attachmentIds) &&
        send.attachmentIds.length <= 50_000 &&
        send.attachmentIds.every(
          (id) =>
            typeof id === "string" &&
            /^[a-f0-9]{32}(?:\.[a-z0-9]{1,16})?$/.test(id),
        )) &&
    Number.isFinite(send.sinceOffset) &&
    send.sinceOffset >= 0 &&
    Number.isFinite(send.created) &&
    typeof send.failed === "boolean" &&
    (send.error === undefined || typeof send.error === "string")
  );
}

function readSend(key: string): void {
  entries.delete(key);
  try {
    const raw = localStorage.getItem(key);
    if (!raw || raw.length > 8_000_000) return;
    const send: unknown = JSON.parse(raw);
    if (valid(send) && key === PREFIX + send.clientId) entries.set(key, send);
  } catch {}
}

export const outboxReady = new Promise<void>((resolve) => {
  let index = 0;
  const batch = () => {
    try {
      const end = Math.min(localStorage.length, index + 64);
      for (; index < end; index++) {
        const key = localStorage.key(index);
        if (key?.startsWith(PREFIX)) readSend(key);
      }
      if (index < localStorage.length) {
        setTimeout(batch, 0);
        return;
      }
    } catch {}
    resolve();
    window.dispatchEvent(new Event("recurse:composer-outbox-change"));
  };
  setTimeout(batch, 0);
});

window.addEventListener("storage", (event) => {
  if (!event.key) {
    entries.clear();
  } else if (event.key.startsWith(PREFIX)) readSend(event.key);
  else return;
  window.dispatchEvent(new Event("recurse:composer-outbox-change"));
});

export function savedSends(): SavedSend[] {
  for (const key of Array.from(entries.keys())) readSend(key);
  return [...entries.values()].sort(
    (a, b) => a.created - b.created || a.clientId.localeCompare(b.clientId),
  );
}

export const savedSend = (clientId: string): SavedSend | undefined =>
  savedSends().find((send) => send.clientId === clientId);

export function persistSend(send: SavedSend): void {
  if (!valid(send)) throw new Error("Message could not be saved");
  const key = PREFIX + send.clientId;
  localStorage.setItem(key, JSON.stringify(send));
  entries.set(key, send);
}

export function forgetSend(clientId: string): void {
  const key = PREFIX + clientId;
  localStorage.removeItem(key);
  entries.delete(key);
}

/** Drop the messages of deleted agents that wait for files. */
export function forgetAgentSends(convIds: readonly string[]): void {
  const gone = savedSends().filter(
    (send) => send.files && convIds.includes(send.convId),
  );
  if (!gone.length) return;
  for (const send of gone) {
    forgetSend(send.clientId);
    for (const { key } of send.files ?? []) dropBytes(key);
  }
  window.dispatchEvent(new Event("recurse:composer-outbox-change"));
}

export function withSendLock(
  convId: string,
  work: () => Promise<void>,
): Promise<void> {
  return withBrowserSendLock(
    "recurse-composer-send:" + convId,
    async (check) => {
      check();
      await work();
      check();
    },
  );
}

/** The files a message waits for, shown from this tab when it holds them. */
export function waitingFilesT(
  files: readonly SendFile[],
  convId = "",
  uploads = true,
) {
  const uploading = files.filter((file) => !file.url);
  const sent = uploading.reduce(
    (sum, { key }) => sum + (waitingFiles.get(key)?.progress ?? 0),
    0,
  );
  // Linking the uploaded files waits while an earlier message is delivered.
  const uploaded = uploading.every(
    ({ key }) => waitingFiles.get(key)?.status === "ready",
  );
  const percent = Math.floor((100 * sent) / uploading.length);
  return html`${files.map((file) => {
    const local = waitingFiles.get(file.key);
    const stored = previewTargetFor({ ...file, url: file.url ?? null });
    const src =
      local?.preview ??
      (stored ? resolveUrl(backendFor(convId), stored.url) : null);
    return file.isImage && src
      ? bubbleImage(src, file.name, local?.imageStyle)
      : html`<span class="send-file">${file.name}</span>`;
  })}${uploads && !uploaded
    ? html`<span class="send-note" role="status"
        >${percent ? `Uploading… ${percent}%` : "Uploading…"}</span
      >`
    : nothing}`;
}

/** An agent's unsent messages: all, those before the first that waited for files,
 * or that one and the rest. */
export function outboxBubbles(
  convId: string,
  pending: readonly Message[],
  part: "all" | "before files" | "from files" = "all",
) {
  // The queue can list a message before its delivery request is answered. The
  // row's id is the client id, or ends with it after a colon.
  const queued = new Set(pending.map(({ id }) => id?.split(":").at(-1)));
  const sends = savedSends().filter(
    (send) => send.convId === convId && !queued.has(send.clientId),
  );
  const first = sends.findIndex((send) => send.files || send.waited);
  const split = first < 0 ? sends.length : first;
  return sends
    .slice(
      part === "from files" ? split : 0,
      part === "before files" ? split : undefined,
    )
    .map((send) => {
      const note = send.failed
        ? html`<div class="thread-marker pending"><span>Not sent</span></div>`
        : "";
      const files = send.files
        ? waitingFilesT(send.files, convId, !send.failed)
        : nothing;
      const act = (action: "edit" | "remove") => () =>
        window.dispatchEvent(
          new CustomEvent(`recurse:${action}-pending-send`, {
            detail: send.clientId,
          }),
        );
      const failedUpload = send.failed && send.files;
      return html`<div
        class="msg user pending ${failedUpload ? "failed" : ""}"
        data-client-message-id=${send.clientId}
      >
        ${failedUpload ? nothing : pendingMessageRemoveButton(act("remove"))}
        ${namedBubble(null, [personMessage(send, send.convId), files, note])}
        ${failedUpload
          ? html`<div class="pending-failure">
              <button class="btn sm" type="button" @click=${act("edit")}>
                Edit</button
              >${pendingMessageDismissButton(act("remove"))}
            </div>`
          : nothing}
      </div>`;
    });
}
