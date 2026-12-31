// A composer message whose files are still uploading: it stays in the outbox
// with its file list until one tab has uploaded them. Before its agent exists,
// this tab's session storage keeps any first message, so a reload puts it back
// in the box.
import {
  followSent,
  uploadSent,
  type StagedAttachment,
} from "./attachments.js";
import type { SendJob } from "./composer.js";
import { persistSend, savedSend, withSendLock } from "./composer/index.js";
import { UploadRefused } from "./upload-request.js";
import { bytesSaved, keepBytes } from "./waiting-files.js";
import type { SendFile } from "./attachment-flow.js";
import {
  serializeAuthRecovery,
  type AuthRecovery,
} from "./connection/index.js";
import { embedded } from "./state.js";

type FileJob = Pick<
  SendJob,
  | "convId"
  | "clientId"
  | "agentId"
  | "content"
  | "files"
  | "uploading"
  | "persisted"
  | "parent"
  | "attachmentDraft"
>;

export const sendFile = (file: StagedAttachment): SendFile => ({
  key: file.key,
  name: file.filename,
  isImage: file.isImage,
  ...(file.url ? { url: file.url } : {}),
});

export const filesReady = (job: FileJob): boolean =>
  !job.files?.some((file) => file.status !== "ready");

export function keepFiles(files: readonly StagedAttachment[]): void {
  for (const { key, file } of files) if (file) keepBytes(key, file);
}

/** Whether a reload would still have the message's files. */
export const filesKept = (job: FileJob): boolean =>
  !job.files?.some(({ key, url }) => !url && !bytesSaved(key));

interface UploadEvents {
  changed(): void;
  /** Runs before another tab may upload the same files. */
  uploaded(): Promise<void>;
  failed(reason: string): void;
  /** Ready, failed, or another tab settled it. */
  ended(): void;
}

/** Upload a message's files; one tab does so at a time. */
export function uploadMessageFiles(job: FileJob, on: UploadEvents): void {
  if (job.uploading) return;
  job.uploading = true;
  const files = job.files!;
  followSent(files, on.changed);
  const upload = async () => {
    const saved = savedSend(job.clientId);
    if (job.persisted && (!saved?.files || saved.failed)) return;
    await uploadSent(files, job.convId!);
    await on.uploaded();
  };
  const fail = async (error: unknown) => {
    const reason =
      error instanceof UploadRefused
        ? error.message
        : "Couldn't upload these files.";
    let settled = false;
    if (job.persisted)
      await withSendLock(job.convId!, async () => {
        const saved = savedSend(job.clientId);
        settled = !saved?.files;
        if (saved?.files)
          persistSend({
            ...saved,
            failed: true,
            error: `${reason} — Retry now`,
          });
      }).catch(() => {});
    if (!settled) on.failed(reason);
  };
  void (
    navigator.locks
      ? navigator.locks.request(
          "recurse-composer-upload:" + job.clientId,
          upload,
        )
      : upload()
  )
    .catch(fail)
    .finally(() => {
      job.uploading = false;
      on.ended();
    });
}

const CREATING_KEY = "recurse.creatingAgent.v1";
/** The message a reload would put back in the New agent box. */
let creatingId = "";
export const creatingSaved = (job: FileJob) => creatingId === job.clientId;

/** Keep a first message until its agent exists. */
export function rememberCreating(
  job: FileJob,
  content: string,
  files: readonly StagedAttachment[],
  settings: Omit<NonNullable<AuthRecovery["draft"]>, "parent" | "creatorIndex">,
): void {
  const token = job.attachmentDraft;
  const raw = serializeAuthRecovery({
    version: 1,
    owner: null,
    input: content,
    attachments: files.flatMap(({ url, isImage, filename }) =>
      url && token
        ? [{ url, isImage, filename, owner: { kind: "draft", id: token } }]
        : [],
    ),
    files: files.filter(({ url }) => !url).map(sendFile),
    draft: {
      ...settings,
      parent: job.parent ?? null,
      agentId: job.agentId,
      creatorIndex: -1,
    },
    jobs: [],
  });
  try {
    if (!raw || embedded) return;
    sessionStorage.setItem(CREATING_KEY, raw);
    creatingId = job.clientId;
  } catch {}
}

export function takeCreating(): string | null {
  if (embedded) return null;
  const raw = sessionStorage.getItem(CREATING_KEY);
  sessionStorage.removeItem(CREATING_KEY);
  return raw;
}

/** A newer first message may have replaced this one. */
export function forgetCreating(job: FileJob): void {
  if (!creatingSaved(job)) return;
  creatingId = "";
  try {
    sessionStorage.removeItem(CREATING_KEY);
  } catch {}
}
