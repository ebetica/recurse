// Comments persist before the viewer closes, with crops and idempotency keys.
// send-lock.ts serializes upload/send/discard across tabs even on HTTP,
// without a lease expiring and exposing a paused send's crops to deletion.
// Crop identity and recipient stay fixed; saved bytes are indexed by send.
import { askToConfirm } from "../confirm-dialog.js";
import { html, type TemplateResult } from "lit";
import { backendFor, resolveUrl } from "../backends/backend.js";
import { parseConversationId } from "../backends/conversation-id/index.js";
import { state } from "../state.js";
import {
  committedUserEntries,
  matchSentMessages,
} from "../pending-queue/index.js";
import type { Message, Turn } from "../types.js";
import { addOptimisticPending, paint } from "../conversation/thread.js";
import {
  deliverQueuedOperatorMessage,
  startOperatorSend,
} from "../conversation/operator-send.js";
import { refreshConv } from "../conversation/fetch.js";
import { uploadBlob, type PreparedCrop } from "./comment-crops.js";
import { readCrop, removeCrop, saveCrop } from "./crop-store.js";
import { withBrowserSendLock } from "./send-lock/index.js";
import type { ArtifactCommentAnchor } from "../../src/shared/artifacts/index.js";

export interface SubmittedComment {
  agent: string;
  artifact: string;
  /** The draft's server id. */
  id: string;
  /** A fresh id for a copy, used if another device changed that draft. */
  replacement: string;
  /** The draft was changed elsewhere, so the text goes to the copy. */
  copied?: boolean;
  /** The draft's revision at Submit. */
  rev: number;
  text: string;
  anchor: ArtifactCommentAnchor;
}
export interface SubmittedComments {
  /** Marking stops being retried after this time. */
  until: number;
  items: SubmittedComment[];
}
/** Set by server-comments.ts; mark and discard throw to be retried, mark's `keep` stores a changed batch, and its last try gives up instead. */
export const artifactCommentSends = {
  mark: async (
    _batch: SubmittedComments,
    _keep: () => void,
    _last: boolean,
  ): Promise<void> => {},
  discard: async (_batch: SubmittedComments): Promise<void> => {},
  changed: (): void => {},
};
const serverId = (value: unknown) =>
  typeof value === "string" && /^[0-9a-f]{16}$/.test(value);
export function validSubmitted(value: unknown): value is SubmittedComments {
  const batch = value as SubmittedComments | null;
  return (
    !!batch &&
    Number.isSafeInteger(batch.until) &&
    Array.isArray(batch.items) &&
    batch.items.length <= 1000 &&
    batch.items.every(
      (item) =>
        !!item &&
        typeof item.agent === "string" &&
        typeof item.artifact === "string" &&
        typeof item.text === "string" &&
        serverId(item.id) &&
        serverId(item.replacement) &&
        (item.copied === undefined || typeof item.copied === "boolean") &&
        Number.isSafeInteger(item.rev) &&
        !!item.anchor &&
        typeof item.anchor === "object",
    )
  );
}

interface Crop {
  token: string;
  filename: string;
  key?: string;
  expires?: number;
  url?: string;
}
interface CommentSend {
  recipient: string;
  text: string;
  snapshot: string;
  count: number;
  clientId: string;
  sinceOffset: number;
  withoutImages?: boolean;
  deliveryMode?: "images" | "text";
  admitted?: boolean;
  discarding?: boolean;
  messageId?: string;
  activity?: string;
  crops: Crop[];
  artifactComments?: SubmittedComments;
}
interface Send {
  data: CommentSend;
  crops: (PreparedCrop | null)[];
  failed: boolean;
  busy: boolean;
  missingCrop?: boolean;
  checkLock?: () => void;
  waitingForLock?: boolean;
  storageChanged?: boolean;
  observing?: boolean;
}
const PREFIX = "recurse-comment-outbox-v1:";
const sends: Send[] = [];
function validAttachmentUrl(url: string, recipient: string): boolean {
  const match =
    /^\/api\/(?:attachments|conversations\/([A-Za-z0-9_-]+)\/attachments)\/[a-f0-9]{32}(?:\.[a-z0-9]{1,16})?$/.exec(
      url,
    );
  return (
    !!match && (!match[1] || match[1] === parseConversationId(recipient).cid)
  );
}
function validSend(value: unknown): value is CommentSend {
  if (!value || typeof value !== "object") return false;
  const send = value as CommentSend;
  if (
    typeof send.recipient !== "string" ||
    send.recipient.length > 128 ||
    !send.recipient ||
    typeof send.text !== "string" ||
    send.text.length > 2_000_000 ||
    typeof send.snapshot !== "string" ||
    send.snapshot.length > 2_000_000 ||
    typeof send.clientId !== "string" ||
    !/^c-[a-z0-9]+-[a-z0-9]+$/.test(send.clientId) ||
    send.clientId.length > 128 ||
    !Number.isInteger(send.count) ||
    send.count < 1 ||
    send.count > 1000 ||
    !Number.isFinite(send.sinceOffset) ||
    (send.withoutImages !== undefined &&
      typeof send.withoutImages !== "boolean") ||
    (send.deliveryMode !== undefined &&
      send.deliveryMode !== "images" &&
      send.deliveryMode !== "text") ||
    (send.admitted !== undefined && typeof send.admitted !== "boolean") ||
    (send.discarding !== undefined && typeof send.discarding !== "boolean") ||
    (send.messageId !== undefined &&
      (typeof send.messageId !== "string" || send.messageId.length > 128)) ||
    (send.activity !== undefined &&
      (typeof send.activity !== "string" ||
        !/^[a-f0-9]{32}$/.test(send.activity))) ||
    (send.artifactComments !== undefined &&
      !validSubmitted(send.artifactComments)) ||
    !Array.isArray(send.crops) ||
    send.crops.length > 1000
  )
    return false;
  try {
    if (!/^[A-Za-z0-9_-]+$/.test(parseConversationId(send.recipient).cid))
      return false;
  } catch {
    return false;
  }
  return send.crops.every((crop) => {
    if (
      !crop ||
      typeof crop.token !== "string" ||
      crop.token.length > 128 ||
      typeof crop.filename !== "string" ||
      crop.filename.length > 256 ||
      (crop.key === undefined) !== (crop.expires === undefined) ||
      (crop.key !== undefined &&
        (typeof crop.key !== "string" ||
          !/^[a-f0-9]{32}$/.test(crop.key) ||
          !Number.isSafeInteger(crop.expires) ||
          crop.expires! < 1_000_000_000_000 ||
          crop.expires! > 9_999_999_999_999)) ||
      (crop.url !== undefined &&
        (typeof crop.url !== "string" ||
          !validAttachmentUrl(crop.url, send.recipient)))
    )
      return false;
    return true;
  });
}
function persist(send: Send): void {
  send.checkLock?.();
  const key = PREFIX + send.data.clientId;
  const added = localStorage.getItem(key) === null;
  localStorage.setItem(key, JSON.stringify(send.data));
  if (added) scheduleRestore(true);
}
function removeSend(key: string): void {
  const existed = localStorage.getItem(key) !== null;
  localStorage.removeItem(key);
  if (existed) scheduleRestore(true);
}
let restoreIndex = 0;
let restoreLength = 0;
let restoreLastKey: string | null = null;
let restoreScheduled = false;
let restoreActive = false;
let restoreDirty = false;
function scheduleRestore(restart = false): void {
  if (restart) {
    if (restoreActive) restoreDirty = true;
    else {
      restoreIndex = 0;
      restoreActive = true;
    }
  }
  if (restoreScheduled) return;
  restoreScheduled = true;
  setTimeout(restoreBatch, 0);
}
function restoreBatch(): void {
  restoreScheduled = false;
  try {
    if (
      restoreIndex &&
      (restoreLength !== localStorage.length ||
        localStorage.key(restoreIndex - 1) !== restoreLastKey)
    )
      restoreDirty = true;
    restoreLength = localStorage.length;
    const end = Math.min(restoreLength, restoreIndex + 64);
    for (; restoreIndex < end; restoreIndex++) {
      const key = localStorage.key(restoreIndex);
      restoreLastKey = key;
      if (!key?.startsWith(PREFIX)) continue;
      if (!sends.some((send) => key === PREFIX + send.data.clientId))
        reconcile(key);
    }
    if (restoreIndex < restoreLength) scheduleRestore();
    else {
      restoreActive = false;
      if (restoreDirty) {
        restoreDirty = false;
        scheduleRestore(true);
      }
    }
  } catch {
    restoreActive = false;
  }
}
scheduleRestore(true);
/** Sends this tab resumed once; later failures wait for Retry. */
const resumed = new Set<string>();
function observeLock(send: Send, key: string): void {
  if (send.busy) return;
  send.busy = true;
  send.observing = true;
  send.waitingForLock = true;
  send.failed = false;
  let activity: string | undefined;
  let acquired = false;
  void withBrowserSendLock(key, async () => {
    acquired = true;
    try {
      const data: unknown = JSON.parse(localStorage.getItem(key) || "null");
      if (validSend(data) && key === PREFIX + data.clientId)
        activity = data.activity;
    } catch {}
  })
    .catch(() => {})
    .finally(() => {
      send.busy = false;
      send.observing = false;
      send.waitingForLock = false;
      send.failed = true;
      send.storageChanged = false;
      reconcile(key, false);
      try {
        const current: unknown = JSON.parse(
          localStorage.getItem(key) || "null",
        );
        if (
          acquired &&
          sends.includes(send) &&
          validSend(current) &&
          key === PREFIX + current.clientId &&
          sameIdentity(send.data, current) &&
          current.activity !== activity
        )
          observeLock(send, key);
        // The agent has it; only marking the Artifact comments sent is left.
        else if (
          acquired &&
          send.data.admitted &&
          send.data.artifactComments &&
          !resumed.has(send.data.clientId)
        ) {
          resumed.add(send.data.clientId);
          void attempt(send);
        }
      } catch {}
      repaint(send.data.recipient);
    });
}
function sameIdentity(previous: CommentSend, data: CommentSend): boolean {
  return (
    previous.recipient === data.recipient &&
    previous.crops.length === data.crops.length &&
    data.crops.every(
      (crop, index) =>
        crop.token === previous.crops[index]?.token &&
        crop.filename === previous.crops[index]?.filename,
    )
  );
}
function reconcile(key: string, observe = true): void {
  try {
    const id = key.slice(PREFIX.length);
    const send = sends.find((item) => item.data.clientId === id);
    if (send?.busy && !send.observing) {
      send.storageChanged = true;
      return;
    }
    const saved = localStorage.getItem(key);
    if (saved === null) {
      if (!send) return;
      sends.splice(sends.indexOf(send), 1);
      for (const crop of send.crops) crop?.release();
      repaint(send.data.recipient);
      return;
    }
    const data: unknown = JSON.parse(saved);
    if (!validSend(data) || key !== PREFIX + data.clientId) return;
    if (!send) {
      const added: Send = {
        data,
        crops: data.crops.map(() => null),
        failed: true,
        busy: false,
      };
      sends.push(added);
      if (observe) observeLock(added, key);
    } else {
      if (!sameIdentity(send.data, data)) return;
      send.data = data;
      send.missingCrop = false;
      if (observe) observeLock(send, key);
    }
    repaint(data.recipient);
  } catch {}
}
addEventListener("storage", (event: StorageEvent) => {
  if (event.storageArea !== localStorage) return;
  if (event.key === null || event.oldValue === null || event.newValue === null)
    scheduleRestore(true);
  if (event.key?.startsWith(PREFIX)) reconcile(event.key);
  else if (event.key === null)
    for (const send of sends.slice()) reconcile(PREFIX + send.data.clientId);
});
/** Marking Artifact comments sent resumes after a reload, so it never holds the page. */
const holdsPage = (send: Send) =>
  !send.data.admitted || !send.data.artifactComments;
/** Whether browser-only comments are still sending or need retry. */
export function hasCommentSends(): boolean {
  return sends.some(holdsPage);
}
addEventListener("beforeunload", (event: BeforeUnloadEvent) => {
  if (!hasCommentSends()) return;
  event.preventDefault();
  event.returnValue = "";
});
function repaint(recipient: string): void {
  if (state.currentConv?.id === recipient) paint(state.currentConv);
  artifactCommentSends.changed();
}
/** Artifact comments that unfinished sends will mark sent. */
export const submittedArtifactComments = (): SubmittedComment[] =>
  sends.flatMap((send) => send.data.artifactComments?.items ?? []);
async function deleteUploads(send: Send): Promise<void> {
  const { recipient, crops } = send.data;
  await Promise.all(
    crops.map(async (crop) => {
      if (!crop.key && !crop.url) return;
      if (crop.url && !validAttachmentUrl(crop.url, recipient))
        throw new Error("Invalid crop URL");
      send.checkLock?.();
      const cid = parseConversationId(recipient).cid;
      const backend = backendFor(recipient);
      const response = crop.key
        ? await backend.call(
            "DELETE /api/conversations/{cid}/attachment-crops/{key}",
            {
              params: { cid, key: crop.key },
              query: { expires: String(crop.expires) },
            },
          )
        : await backend.api(`${crop.url}?owner=${encodeURIComponent(cid)}`, {
            method: "DELETE",
          });
      if (!response.ok && (crop.key || response.status !== 404))
        throw new Error("Crop cleanup failed");
    }),
  );
}
async function withSendLock(
  send: Send,
  work: () => Promise<void>,
): Promise<void> {
  if (send.busy || !sends.includes(send)) return;
  send.busy = true;
  send.failed = false;
  send.waitingForLock = true;
  repaint(send.data.recipient);
  try {
    const locked = async (check: () => void) => {
      send.checkLock = check;
      if (!sends.includes(send)) return;
      send.waitingForLock = false;
      repaint(send.data.recipient);
      const saved = localStorage.getItem(PREFIX + send.data.clientId);
      if (saved === null) {
        const index = sends.indexOf(send);
        if (index >= 0) sends.splice(index, 1);
        for (const crop of send.crops) crop?.release();
        return;
      }
      const data: unknown = JSON.parse(saved);
      if (
        !validSend(data) ||
        data.clientId !== send.data.clientId ||
        !sameIdentity(send.data, data)
      )
        throw new Error("Invalid pending comment");
      send.data = data;
      data.activity = Array.from(
        crypto.getRandomValues(new Uint8Array(16)),
        (byte) => byte.toString(16).padStart(2, "0"),
      ).join("");
      persist(send);
      await work();
    };
    await withBrowserSendLock(PREFIX + send.data.clientId, locked);
  } catch {
    send.failed = true;
  } finally {
    send.checkLock = undefined;
    send.busy = false;
    send.waitingForLock = false;
    if (send.storageChanged) {
      send.storageChanged = false;
      reconcile(PREFIX + send.data.clientId);
    }
    repaint(send.data.recipient);
  }
}
async function discard(send: Send, ask = true): Promise<void> {
  if (send.busy) return;
  const confirmedDeliveryMode = send.data.deliveryMode;
  if (
    ask &&
    (!(await askToConfirm({
      title: confirmedDeliveryMode
        ? "Delivery may have succeeded. Discard this retry?"
        : "Discard these comments?",
      keep: "Keep comments",
      confirm: "Discard",
    })) ||
      send.busy)
  )
    return;
  await withSendLock(send, async () => {
    if (ask && send.data.deliveryMode && !confirmedDeliveryMode)
      throw new Error("Delivery may have succeeded");
    send.data.discarding = true;
    persist(send);
    if (send.data.deliveryMode !== "images") await deleteUploads(send);
    send.checkLock?.();
    await Promise.all(
      send.data.crops.map((_, index) =>
        removeCrop(`${send.data.clientId}:${index}`),
      ),
    );
    send.checkLock?.();
    if (send.data.artifactComments)
      await artifactCommentSends.discard(send.data.artifactComments);
    send.checkLock?.();
    removeSend(PREFIX + send.data.clientId);
    const index = sends.indexOf(send);
    if (index >= 0) sends.splice(index, 1);
    for (const crop of send.crops) crop?.release();
  });
}
function deliveryContent(data: CommentSend): string | undefined {
  if (data.withoutImages) return data.text;
  let content = data.snapshot;
  for (const crop of data.crops) {
    if (!crop.url) return;
    content = content.replace(
      `![${crop.filename}](${crop.token})`,
      `![${crop.filename}](${crop.url})`,
    );
  }
  return content;
}
async function attempt(
  send: Send,
  withoutImages = false,
  lastMark = false,
): Promise<void> {
  await withSendLock(send, async () => {
    const { data } = send;
    send.missingCrop = false;
    if (withoutImages && data.deliveryMode === "images")
      throw new Error("Delivery may have succeeded with images");
    if (withoutImages && !data.deliveryMode && !data.withoutImages) {
      data.withoutImages = true;
      persist(send);
    }
    if (!data.withoutImages && !data.admitted) {
      let serverNow = 0;
      if (data.crops.some((crop) => !crop.url)) {
        const cid = parseConversationId(data.recipient).cid;
        const response = await backendFor(data.recipient).call(
          "GET /api/conversations/{cid}/attachment-crops",
          { params: { cid } },
        );
        if (!response.ok) throw new Error("Crop recovery unavailable");
        const capability: { idempotent?: boolean; now?: number } =
          await response.json();
        send.checkLock?.();
        if (
          capability.idempotent !== true ||
          !Number.isSafeInteger(capability.now) ||
          capability.now! < 1_000_000_000_000 ||
          capability.now! + 59 * 60 * 1000 > 9_999_999_999_999
        )
          throw new Error("Crop recovery unavailable");
        serverNow = capability.now!;
      }
      const uploads = await Promise.allSettled(
        data.crops.map(async (crop, index) => {
          if (crop.url) {
            resolveUrl(backendFor(data.recipient), crop.url);
            return crop.url;
          }
          const id = `${data.clientId}:${index}`;
          let blob = await readCrop(id);
          send.checkLock?.();
          if (!blob) {
            const prepared = send.crops[index];
            if (!prepared) {
              send.missingCrop = true;
              throw new Error("Crop source unavailable");
            }
            blob = await prepared.prepare();
            send.checkLock?.();
            await saveCrop(id, blob);
            send.checkLock?.();
          }
          if (crop.key && crop.expires! <= serverNow) {
            const cid = parseConversationId(data.recipient).cid;
            const cancelled = await backendFor(data.recipient).call(
              "DELETE /api/conversations/{cid}/attachment-crops/{key}",
              {
                params: { cid, key: crop.key },
                query: { expires: String(crop.expires) },
              },
            );
            send.checkLock?.();
            if (!cancelled.ok) throw new Error("Expired crop cleanup failed");
            delete crop.key;
            delete crop.expires;
          }
          if (!crop.key) {
            crop.key = Array.from(
              crypto.getRandomValues(new Uint8Array(16)),
              (byte) => byte.toString(16).padStart(2, "0"),
            ).join("");
            crop.expires = serverNow + 59 * 60 * 1000;
            persist(send);
          }
          if (!crop.expires) throw new Error("Missing crop operation");
          crop.url = await uploadBlob(
            blob,
            crop.filename,
            data.recipient,
            crop.key,
            crop.expires,
          );
          if (!validAttachmentUrl(crop.url, data.recipient))
            throw new Error("Invalid crop URL");
          persist(send);
          return crop.url;
        }),
      );
      if (uploads.some((result) => result.status === "rejected"))
        throw new Error("Crop upload failed");
    }
    const content = deliveryContent(data);
    if (content === undefined) throw new Error("Missing crop URL");
    if (!data.deliveryMode) {
      data.deliveryMode = data.withoutImages ? "text" : "images";
      persist(send);
    }
    if (!data.admitted) {
      const response = await deliverQueuedOperatorMessage(data.recipient, {
        content,
        client_message_id: data.clientId,
      });
      if (!response.ok) throw new Error("Comment send failed");
      const result = (await response.json()) as { message_id?: string };
      send.checkLock?.();
      data.admitted = true;
      data.messageId =
        typeof result.message_id === "string" ? result.message_id : undefined;
      persist(send);
      if (data.artifactComments) repaint(data.recipient);
    }
    if (data.artifactComments) {
      await artifactCommentSends.mark(
        data.artifactComments,
        () => persist(send),
        lastMark,
      );
      send.checkLock?.();
    }
    if (data.withoutImages) await deleteUploads(send);
    send.checkLock?.();
    await Promise.all(
      data.crops.map((_, index) => removeCrop(`${data.clientId}:${index}`)),
    );
    send.checkLock?.();
    removeSend(PREFIX + data.clientId);
    const index = sends.indexOf(send);
    if (index >= 0) sends.splice(index, 1);
    for (const crop of send.crops) crop?.release();
    addOptimisticPending(
      data.recipient,
      content,
      data.sinceOffset,
      data.messageId,
    );
    state.openConvHash = "";
    refreshConv();
  });
}
/** Store the complete snapshot before detaching the viewer. */
export function queueComments(
  data: CommentSend,
  crops: PreparedCrop[],
): boolean {
  if (sends.length >= 100 || !validSend(data)) return false;
  const send: Send = { data, crops, failed: false, busy: false };
  try {
    persist(send);
  } catch {
    return false;
  }
  return startOperatorSend(data.recipient, () => {
    sends.push(send);
    void attempt(send);
    repaint(data.recipient);
    return true;
  });
}
/** Comment sends awaiting delivery for this conversation. */
export function commentOutbox(
  recipient: string,
  pending: Message[],
  turns: Turn[],
): TemplateResult[] {
  if (!sends.length) return [];
  const match = matchSentMessages(pending, committedUserEntries(turns));
  function bubble(data: CommentSend) {
    const content = data.admitted && deliveryContent(data);
    if (
      content &&
      match({ id: data.messageId, content, sinceOffset: data.sinceOffset })
    )
      return null;
    return html`<div class="bubble">${data.text}</div>`;
  }
  return sends
    .filter((send) => send.data.recipient === recipient)
    .map(
      (send) =>
        html` <div
          class="msg user pending ${send.failed ? "failed" : ""}"
          data-comment-send=${send.data.clientId}
        >
          ${bubble(send.data)}
          ${send.failed
            ? html`<div class="pending-failure" role="alert">
                <span class="pending-failure-text"
                  >${send.data.discarding
                    ? "Couldn’t discard comments."
                    : send.data.admitted
                      ? "Comments sent. Retry to finish."
                      : send.missingCrop
                        ? "Image could not be saved. Send without images or discard."
                        : "Couldn’t send comments."}</span
                ><button
                  class="btn sm pending-retry"
                  @click=${() =>
                    void (send.data.discarding
                      ? discard(send, false)
                      : attempt(send, false, send.data.admitted))}
                >
                  Retry</button
                >${send.data.crops.length &&
                !send.data.discarding &&
                !send.data.deliveryMode &&
                !send.data.withoutImages
                  ? html`<button
                      class="btn sm"
                      @click=${() => void attempt(send, true)}
                    >
                      Send without images
                    </button>`
                  : null}${send.data.admitted || send.data.discarding
                  ? null
                  : html`<button
                      class="btn sm"
                      @click=${() => void discard(send)}
                    >
                      Discard
                    </button>`}
              </div>`
            : html`<div role="status">
                ${send.waitingForLock
                  ? "Waiting for another tab…"
                  : send.data.discarding
                    ? "Discarding comments…"
                    : send.data.admitted
                      ? send.data.artifactComments
                        ? "Sent · Resolving comments…"
                        : "Sent · Cleaning up…"
                      : `Sending ${send.data.count} ${send.data.count === 1 ? "comment" : "comments"}…`}
              </div>`}
        </div>`,
    );
}
