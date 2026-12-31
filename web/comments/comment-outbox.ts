// Comments persist before the viewer closes, with crops and idempotency keys.
// send-lock.ts serializes upload/send/discard across tabs even on HTTP,
// without a lease expiring and exposing a paused send's crops to deletion.
// Crop identity stays fixed, and the recipient does unless it was deleted.
import { reader } from "../access.js";
import { PAGE_READ } from "../api.js";
import { askToConfirm } from "../confirm-dialog.js";
import { html, type TemplateResult } from "lit";
import { backendFor, resolveUrl } from "../backends/index.js";
import { parseConversationId } from "../backends/conversation-id/index.js";
import { state } from "../state.js";
import {
  committedUserEntries,
  matchSentMessages,
} from "../pending-queue/index.js";
import type { Message, Turn } from "../types.js";
import {
  addOptimisticPending,
  paint,
  deliverQueuedUserMessage,
  startUserSend,
  refreshConv,
} from "../conversation/index.js";
import { uploadBlob, type PreparedCrop } from "./comment-crops.js";
import { UploadStalled } from "../upload-request.js";
import { readCrop, removeCrop, saveCrop } from "./crop-store/index.js";
import { newestCommittedOffset } from "../row-thread-state/index.js";
import { withBrowserSendLock } from "./send-lock/index.js";
import { entryNames, readEntry } from "./stored-entries.js";
import {
  type ThreadComment,
  documentId,
  answerOf,
  threadStore,
  OFF,
} from "./thread-store.js";

interface Crop {
  token: string;
  filename: string;
  key?: string;
  expires?: number;
  url?: string;
}
export interface Submission {
  /** The reader who pressed Submit; another person using this browser never resumes it. */
  who?: string;
  /** Its place among this browser's unsynced comment changes. */
  at?: number;
  /** The agent whose conversation the reader last sent it from; gets the message if the maker is deleted. */
  agent: string;
  /** The agent that holds the Artifact; missing in a Submit stored by an older version, which is `agent`'s own. */
  holder?: string;
  artifact: string;
  batch: string;
  comments: { id: string; rev: number }[];
}
interface CommentSend {
  submit?: Submission;
  submitted?: boolean;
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
}
interface Send {
  data: CommentSend;
  crops: (PreparedCrop | null)[];
  failed: boolean;
  busy: boolean;
  missingCrop?: boolean;
  /** An image upload stopped moving; the reader can choose while later tries run. */
  stalled?: boolean;
  /** Stops the image uploads in progress. */
  images?: AbortController;
  checkLock?: () => void;
  waitingForLock?: boolean;
  storageChanged?: boolean;
  observing?: boolean;
  /** Discard is being confirmed. */
  asking?: boolean;
  /** The try in progress, here or in another tab. */
  work?: Promise<void>;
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
function validSubmission(value: unknown): value is Submission {
  const submit = value as Partial<Submission> | null;
  const document = submit?.artifact;
  try {
    if (
      typeof submit?.agent !== "string" ||
      submit.agent.length > 128 ||
      !/^[A-Za-z0-9_-]+$/.test(parseConversationId(submit.agent).cid)
    )
      return false;
  } catch {
    return false;
  }
  return (
    typeof document === "string" &&
    !!document &&
    document.length <= 256 &&
    /^[0-9a-f]{16}$/.test(String(submit.batch)) &&
    (submit.who === undefined || typeof submit.who === "string") &&
    (submit.holder === undefined || typeof submit.holder === "string") &&
    (submit.at === undefined || Number.isFinite(submit.at)) &&
    Array.isArray(submit.comments) &&
    submit.comments.length <= 1000 &&
    submit.comments.every(
      (item) =>
        typeof item?.id === "string" &&
        !!item.id &&
        (document.startsWith("@") || /^[0-9a-f]{16}$/.test(item.id)) &&
        Number.isSafeInteger(item.rev),
    )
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
    !Array.isArray(send.crops) ||
    send.crops.length > 1000 ||
    (send.submitted !== undefined && typeof send.submitted !== "boolean") ||
    (send.submit !== undefined && !validSubmission(send.submit))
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
/** Take up a choice to discard or to send without images, recorded here or by another tab, unless delivery has begun. */
function takeChoice(send: Send): void {
  const { data } = send;
  if (data.deliveryMode || data.discarding) return;
  const saved = readEntry(PREFIX + data.clientId);
  if (!validSend(saved)) return;
  if (!saved.discarding && (data.withoutImages || !saved.withoutImages)) return;
  data.withoutImages = saved.withoutImages;
  data.discarding = saved.discarding;
  send.missingCrop = false;
  send.images?.abort();
}
/** Record a choice for whichever tab is sending; it may hold newer data, so only the choice is written. */
function choose(send: Send, choice: Partial<CommentSend>): void {
  const key = PREFIX + send.data.clientId;
  const saved = readEntry(key);
  if (validSend(saved) && !saved.deliveryMode)
    localStorage.setItem(key, JSON.stringify({ ...saved, ...choice }));
  takeChoice(send);
  repaint(send.data);
}
function persist(send: Send): void {
  send.checkLock?.();
  takeChoice(send);
  localStorage.setItem(PREFIX + send.data.clientId, JSON.stringify(send.data));
}
setTimeout(() => {
  for (const key of entryNames(PREFIX))
    if (!sends.some((send) => key === PREFIX + send.data.clientId))
      reconcile(key, true, true);
}, 0);
function observeLock(send: Send, key: string): void {
  if (send.busy) return;
  send.busy = true;
  send.observing = true;
  send.waitingForLock = true;
  send.failed = false;
  let activity: string | undefined;
  let acquired = false;
  send.work = withBrowserSendLock(key, async () => {
    acquired = true;
    const data = readEntry(key);
    if (validSend(data) && key === PREFIX + data.clientId)
      activity = data.activity;
  })
    .catch(() => {})
    .finally(() => {
      send.busy = false;
      send.observing = false;
      send.waitingForLock = false;
      // A Submit fails only when its queue says so; the other tab may still be saving its drafts.
      send.failed = send.data.submit?.who !== reader;
      send.storageChanged = false;
      reconcile(key, false);
      const current = readEntry(key);
      if (
        acquired &&
        sends.includes(send) &&
        validSend(current) &&
        key === PREFIX + current.clientId &&
        sameIdentity(send.data, current) &&
        current.activity !== activity
      )
        observeLock(send, key);
      repaint(send.data);
    });
}
function sameIdentity(previous: CommentSend, data: CommentSend): boolean {
  return (
    [previous.recipient, data.submit?.agent].includes(data.recipient) &&
    previous.submit?.batch === data.submit?.batch &&
    previous.crops.length === data.crops.length &&
    data.crops.every(
      (crop, index) =>
        crop.token === previous.crops[index]?.token &&
        crop.filename === previous.crops[index]?.filename,
    )
  );
}
function reconcile(key: string, observe = true, restored = false): void {
  try {
    const id = key.slice(PREFIX.length);
    const send = sends.find((item) => item.data.clientId === id);
    if (send?.busy && !send.observing) {
      send.storageChanged = true;
      takeChoice(send);
      return;
    }
    const saved = localStorage.getItem(key);
    if (saved === null) {
      if (!send) return;
      sends.splice(sends.indexOf(send), 1);
      for (const crop of send.crops) crop?.release();
      repaint(send.data);
      return notifySubmit(send.data);
    }
    const data: unknown = JSON.parse(saved);
    if (!validSend(data) || key !== PREFIX + data.clientId) return;
    if ((data.submit?.who ?? reader) !== reader) return;
    if (!send) {
      const added: Send = {
        data,
        crops: data.crops.map(() => null),
        failed: true,
        busy: false,
      };
      sends.push(added);
      if (restored && data.submit?.who === reader) resend(added);
      else if (observe) observeLock(added, key);
    } else {
      if (!sameIdentity(send.data, data)) return;
      send.data = data;
      send.missingCrop = false;
      if (observe) observeLock(send, key);
    }
    repaint(data);
    notifySubmit(data);
  } catch {}
}
addEventListener("storage", (event: StorageEvent) => {
  if (event.storageArea !== localStorage) return;
  if (event.key?.startsWith(PREFIX)) reconcile(event.key);
  else if (event.key === null)
    for (const send of sends.slice()) reconcile(PREFIX + send.data.clientId);
});
/** Called when a Submit changes; `resume` asks for its Artifact's unsynced work to continue. */
export const submitListeners = new Set<
  (
    submit: Submission,
    outcome: {
      sent?: ThreadComment[];
      refused?: number;
      resume?: boolean;
      submitted?: boolean;
    },
  ) => void
>();
const imagesOptional = ({ data }: Send) =>
  data.crops.length > 0 &&
  !data.discarding &&
  !data.deliveryMode &&
  !data.withoutImages;
/** Offer the choice again while a try after a stall runs. */
const stillStalled = (send: Send) => !!send.stalled && imagesOptional(send);
const unavailable = ({ data }: Send) =>
  !!data.submit && !threadStore(data.submit.artifact);
const showsFailure = (send: Send) =>
  unavailable(send) || send.failed || stillStalled(send);
/** Send again; a Submit waits its turn among its Artifact's comment changes. */
function resend(send: Send, withoutImages = false): void {
  const { data } = send;
  if (withoutImages) choose(send, { withoutImages });
  if (!data.submit) return void attempt(send);
  if (!send.busy) {
    send.failed = false;
    data.submit.who = reader;
    persist(send);
  }
  for (const listener of submitListeners)
    listener(data.submit, { resume: true });
}
export function waitingSubmissions() {
  return sends.flatMap(({ data }) =>
    data.submit?.who === reader ? [data.submit] : [],
  );
}
export const holderOf = (submit: Submission) => submit.holder ?? submit.agent;
/**
 * This browser's Submits for an Artifact whose message the agent hasn't accepted yet, in the
 * order they are sent: `submitted` once the server has marked their drafts sent.
 */
export function pendingSubmits(holder: string, artifact: string) {
  return sends
    .filter(
      ({ data }) =>
        !!data.submit &&
        holderOf(data.submit) === holder &&
        data.submit.artifact === artifact &&
        data.submit.who === reader,
    )
    .map((send) => ({
      ids: new Set(send.data.submit!.comments.map(({ id }) => id)),
      at: send.data.submit!.at ?? 0,
      submitted: !!send.data.submitted,
      failed: send.failed,
      missingCrop: !!send.missingCrop,
      stalled: stillStalled(send),
      imagesOptional: imagesOptional(send),
      retry: (withoutImages = false) => resend(send, withoutImages),
      /** Try the next step, or await the try in progress: mark the drafts sent, then give the agent the message. */
      advance: async () => {
        const { submitted } = send.data;
        await (send.busy ? send.work : (send.work = attempt(send)));
        return !sends.includes(send) || (!submitted && !!send.data.submitted);
      },
      /** The reader sends it again from this agent's conversation. */
      sendFrom: (agent: string) => {
        if (send.waitingForLock || send.data.submit!.agent === agent) return;
        send.data.submit!.agent = agent;
        persist(send);
      },
      setFailed: (failed: boolean) => {
        send.failed = failed;
        repaint(send.data);
      },
      /** Name the rev the server gave a draft this Submit was waiting for. */
      setRev: (id: string, rev: number) => {
        send.data.submit!.comments.find((item) => item.id === id)!.rev = rev;
        persist(send);
      },
      refuse: async (status: number) => {
        await withSendLock(send, () => refuse(send, status));
      },
    }))
    .sort((a, b) => a.at - b.at);
}
/** Drop a Submit the server won't take; its comments go back to unsent drafts. */
async function refuse(send: Send, status: number): Promise<void> {
  await forget(send);
  for (const listener of submitListeners)
    listener(send.data.submit!, { refused: status });
}
/** Whether browser-only comments are still sending or need retry. */
export function hasCommentSends(): boolean {
  return sends.length > 0;
}
addEventListener("beforeunload", (event: BeforeUnloadEvent) => {
  if (!sends.some((send) => !unavailable(send))) return;
  event.preventDefault();
  event.returnValue = "";
});
function notifySubmit({ submit, submitted }: CommentSend): void {
  if (submit)
    for (const listener of submitListeners) listener(submit, { submitted });
}
function repaint({ recipient, submit }: CommentSend): void {
  const viewed = state.currentConv;
  if (viewed && [recipient, submit?.agent].includes(viewed.id)) paint(viewed);
}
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
            { timeoutMs: 30_000 },
          )
        : await backend.api(
            `${crop.url}?owner=${encodeURIComponent(cid)}`,
            { method: "DELETE" },
            { timeoutMs: 30_000 },
          );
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
  repaint(send.data);
  try {
    const locked = async (check: () => void) => {
      send.checkLock = check;
      if (!sends.includes(send)) return;
      send.waitingForLock = false;
      repaint(send.data);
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
    repaint(send.data);
    notifySubmit(send.data);
  }
}
async function discard(send: Send, ask = true): Promise<void> {
  const confirmedDeliveryMode = send.data.deliveryMode;
  const submitted = ask ? await submitState(send.data) : null;
  if (
    ask &&
    !(await askToConfirm({
      title: confirmedDeliveryMode
        ? "Delivery may have succeeded. Discard this retry?"
        : submitted === "sent"
          ? "Discard this message? Its comments stay marked sent in the Doc, but the agent won’t get them."
          : submitted === "drafts"
            ? "Discard this message? Its comments stay unsent drafts in the Doc."
            : submitted === "unknown"
              ? "Discard this message? Its comments may already be marked sent in the Doc; if so, the agent won’t get them."
              : "Discard these comments?",
      keep: "Keep comments",
      confirm: "Discard",
    }))
  )
    return;
  // Still drafts when asked: the check below must run before they are dropped.
  if (submitted === "drafts") send.images?.abort();
  else choose(send, { discarding: true });
  while (send.busy) await new Promise((resolve) => setTimeout(resolve, 50));
  await withSendLock(send, async () => {
    if (ask && send.data.deliveryMode && !confirmedDeliveryMode)
      throw new Error("Delivery may have succeeded");
    if (
      ask &&
      submitted === "drafts" &&
      (await submitState(send.data)) !== "drafts"
    )
      throw new Error("Submitted while asking");
    send.checkLock?.();
    send.data.discarding = true;
    persist(send);
    await forget(send);
  });
  if (send.data.submit && !sends.includes(send))
    for (const listener of submitListeners)
      listener(send.data.submit, { resume: true });
}
/** Whether a Submit's drafts are now sent, still drafts, or unknown, read from the server. */
async function submitState({ submit, submitted }: CommentSend) {
  if (!submit) return null;
  if (submitted) return "sent";
  const store = threadStore(submit.artifact);
  if (!store) return "unknown";
  const listed = await Promise.race([
    answerOf(
      store,
      store.list(holderOf(submit), documentId(submit.artifact)),
    ).catch(() => 0),
    new Promise<0>((resolve) => setTimeout(() => resolve(0), 5000)),
  ]);
  if (store.signal.aborted) return "unknown";
  const found = submit.comments.map(({ id }) =>
    typeof listed === "number"
      ? undefined
      : listed.comments.find((item) => item.id === id),
  );
  if (found.every((item) => item?.sent_in === submit.batch)) return "sent";
  if (found.every((item) => item?.status === "draft")) return "drafts";
  return "unknown";
}
/** Drop a send and its crops; one never delivered with images also deletes its uploads. */
async function forget(send: Send): Promise<void> {
  if (send.data.deliveryMode !== "images") await deleteUploads(send);
  send.checkLock?.();
  await Promise.all(
    send.data.crops.map((_, index) =>
      removeCrop(`${send.data.clientId}:${index}`),
    ),
  );
  send.checkLock?.();
  localStorage.removeItem(PREFIX + send.data.clientId);
  const index = sends.indexOf(send);
  if (index >= 0) sends.splice(index, 1);
  for (const crop of send.crops) crop?.release();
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
/** A crop's image, saved in this browser before anything depends on it. */
async function savedCrop(send: Send, index: number): Promise<Blob> {
  const id = `${send.data.clientId}:${index}`;
  let blob = await readCrop(id);
  send.checkLock?.();
  if (blob) return blob;
  const prepared = send.crops[index];
  if (!prepared) {
    send.missingCrop = true;
    throw new Error("Crop source unavailable");
  }
  blob = await prepared.prepare();
  send.checkLock?.();
  await saveCrop(id, blob);
  send.checkLock?.();
  return blob;
}
/** Once the server says the maker was deleted, its comments go to the agent they were written beside instead. */
async function redirect(send: Send): Promise<boolean> {
  const { data } = send;
  if (!data.submit || data.recipient === data.submit.agent) return false;
  const { agent, artifact } = data.submit;
  const store = threadStore(artifact);
  if (!store) return false;
  const deleted = await answerOf(
    store,
    store.recipientDeleted(agent, documentId(artifact)),
  );
  store.signal.throwIfAborted();
  send.checkLock?.();
  if (!deleted) return false;
  data.recipient = agent;
  data.sinceOffset = newestCommittedOffset(data.recipient);
  delete data.deliveryMode;
  for (const crop of data.crops) {
    delete crop.url;
    delete crop.key;
    delete crop.expires;
  }
  persist(send);
  store.redirected(agent, documentId(artifact));
  return true;
}
async function attempt(send: Send): Promise<void> {
  let redirected = false;
  const { withoutImages } = send.data;
  await withSendLock(send, async () => {
    const { data } = send;
    if (data.discarding) return forget(send);
    send.missingCrop = false;
    if (data.submit && !data.submitted) {
      if (!data.withoutImages)
        for (const [index, crop] of data.crops.entries())
          if (!crop.url)
            await savedCrop(send, index).catch((error) => {
              send.missingCrop = true;
              throw error;
            });
      const { artifact, batch, comments } = data.submit;
      const store = threadStore(artifact);
      if (!store) return;
      const sent = await answerOf(
        store,
        store.send(
          holderOf(data.submit),
          documentId(artifact),
          batch,
          comments,
        ),
      );
      store.signal.throwIfAborted();
      send.checkLock?.();
      if (typeof sent === "number") {
        if ([400, 404, 409, 413].includes(sent)) {
          return refuse(send, sent);
        }
        throw new Error("Submit failed");
      }
      data.submitted = true;
      persist(send);
      for (const listener of submitListeners) listener(data.submit, { sent });
      return;
    }
    if (!data.withoutImages && !data.admitted) {
      const images = (send.images = new AbortController());
      let stalled = false;
      let serverNow = 0;
      if (data.crops.some((crop) => !crop.url)) {
        const cid = parseConversationId(data.recipient).cid;
        const response = await backendFor(data.recipient).call(
          "GET /api/conversations/{cid}/attachment-crops",
          { params: { cid } },
          PAGE_READ,
        );
        if (response.status === 404 && (await redirect(send))) {
          redirected = true;
          return;
        }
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
          const blob = await savedCrop(send, index);
          if (crop.key && crop.expires! <= serverNow) {
            const cid = parseConversationId(data.recipient).cid;
            const cancelled = await backendFor(data.recipient).call(
              "DELETE /api/conversations/{cid}/attachment-crops/{key}",
              {
                params: { cid, key: crop.key },
                query: { expires: String(crop.expires) },
              },
              { timeoutMs: 30_000 },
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
            images.signal,
            () => stalled,
          ).catch((error) => {
            if (error instanceof UploadStalled) stalled = send.stalled = true;
            throw error;
          });
          if (!validAttachmentUrl(crop.url, data.recipient))
            throw new Error("Invalid crop URL");
          persist(send);
          return crop.url;
        }),
      );
      if (uploads.some((result) => result.status === "rejected"))
        throw new Error("Crop upload failed");
      takeChoice(send);
      if (data.discarding) return forget(send);
    }
    const content = deliveryContent(data);
    if (content === undefined) throw new Error("Missing crop URL");
    if (!data.deliveryMode) {
      data.deliveryMode = data.withoutImages ? "text" : "images";
      persist(send);
    }
    if (!data.admitted) {
      const response = await deliverQueuedUserMessage(
        data.recipient,
        {
          content,
          client_message_id: data.clientId,
          ...(data.submit?.who ? { reader: data.submit.who } : {}),
        },
        { timeoutMs: 30_000 },
      );
      if (response.status === 404 && (await redirect(send))) {
        redirected = true;
        return;
      }
      if (!response.ok) throw new Error("Comment send failed");
      const result = (await response.json()) as { message_id?: string };
      send.checkLock?.();
      data.admitted = true;
      data.messageId =
        typeof result.message_id === "string" ? result.message_id : undefined;
      persist(send);
    }
    await forget(send);
    addOptimisticPending(
      data.recipient,
      content,
      data.sinceOffset,
      data.messageId,
    );
    state.openConvHash = "";
    refreshConv();
  });
  // A choice made during the try ended its uploads.
  const chosen = send.failed && !withoutImages && send.data.withoutImages;
  if (redirected || chosen) await attempt(send);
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
  return startUserSend(data.recipient, () => {
    sends.push(send);
    if (data.submit)
      for (const index of crops.keys())
        void savedCrop(send, index).catch(() => {});
    resend(send);
    repaint(data);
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
    .filter(
      (send) =>
        send.data.recipient === recipient ||
        // The recipient's own conversation may no longer open.
        (showsFailure(send) && send.data.submit?.agent === recipient),
    )
    .map(
      (send) =>
        html` <div
          class="msg user pending ${showsFailure(send) ? "failed" : ""}"
          data-comment-send=${send.data.clientId}
        >
          ${bubble(send.data)}
          ${showsFailure(send)
            ? html`<div class="pending-failure" role="alert">
                <span class="pending-failure-text"
                  >${unavailable(send)
                    ? OFF
                    : send.data.discarding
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
                      : resend(send))}
                >
                  Retry</button
                >${!unavailable(send) && imagesOptional(send)
                  ? html`<button
                      class="btn sm"
                      @click=${() => resend(send, true)}
                    >
                      Send without images
                    </button>`
                  : null}${send.data.admitted || send.data.discarding
                  ? null
                  : html`<button
                      class="btn sm"
                      @click=${() => {
                        if (send.asking) return;
                        send.asking = true;
                        void discard(send).finally(() => (send.asking = false));
                      }}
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
                      ? "Sent · Cleaning up…"
                      : `Sending ${send.data.count} ${send.data.count === 1 ? "comment" : "comments"}…`}
              </div>`}
        </div>`,
    );
}
