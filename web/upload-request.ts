// Requests that send a file to /api/attachments: one POST, or for a larger
// file one PUT per part. XMLHttpRequest, not fetch: only it reports upload
// progress, which tells a slow upload from a stalled one.
import type { Backend } from "./backends/backend.js";
import type { Uploaded } from "../src/shared/api/index.js";
import { queueUpload, uploadBusy } from "./upload-queue.js";

/** An upload the server turned down; retrying needs the user. */
export class UploadRefused extends Error {}
/** An upload stopped because no bytes moved for STALL_MS. */
export class UploadStalled extends Error {}
/** The server doesn't take files in parts; it stored nothing. */
export class PartsUnsupported extends Error {}

const STALL_MS = 2 * 60 * 1000;
/** Modal ends a request after 150 s: at 2 Mbit/s one part takes 134 s. */
export const UPLOAD_PART_BYTES = 32 * 1024 * 1024;
/** Failures that end an upload, unless it gets further than before. */
const PART_TRIES = 6;
/** On waking, a part that sent nothing for this long is taken for dead. */
const WAKE_QUIET_MS = 5_000;

interface UploadWatch {
  /** Whether to stop an upload that has stalled; asked each time it has. */
  stops: () => boolean;
  /** Hands over the way to cancel. */
  started?: (cancel: () => void) => void;
  /** Fraction of bytes sent. */
  progress?: (fraction: number) => void;
}

const reachable = (backend: Backend): Promise<boolean> =>
  backend.api("/api/status", {}, { availability: "core" }).then(
    (response) => response.ok,
    () => false,
  );

/** Rejects on a non-2xx answer, a network failure, a stall or cancellation. */
export function postUpload(
  backend: Backend,
  path: string,
  body: Blob | FormData | null,
  filename: string,
  { stops, started, progress }: UploadWatch,
  method: "POST" | "PUT" = "POST",
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open(method, backend.url(path));
    xhr.responseType = "json";
    if (body instanceof Blob)
      xhr.setRequestHeader("content-type", "application/octet-stream");
    let timer: ReturnType<typeof setTimeout>;
    const watch = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (!stops()) return watch();
        reject(new UploadStalled("upload stalled"));
        xhr.abort();
      }, STALL_MS);
    };
    watch();
    xhr.onloadend = () => clearTimeout(timer);
    xhr.upload.onprogress = (event) => {
      watch();
      if (event.lengthComputable && event.total)
        progress?.(event.loaded / event.total);
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) return resolve(xhr.response);
      // Invariant: An expired session or revoked remote key is reported
      // through the API client, which owns the expiry reload and health.
      if (xhr.status === 401 || xhr.status === 424) void reachable(backend);
      const busy = uploadBusy(xhr.status, xhr.getResponseHeader("retry-after"));
      if (busy) return reject(busy);
      const part = method === "PUT";
      if (part && xhr.status === 405)
        return reject(new PartsUnsupported("no uploads in parts"));
      const refused =
        (xhr.status >= 400 && xhr.status < 500) || xhr.status === 507;
      if (!refused || [408, 425, part && 409].includes(xhr.status))
        return reject(new Error("upload failed"));
      const detail: unknown = xhr.response?.detail;
      reject(
        new UploadRefused(
          xhr.status === 401
            ? "Session expired — message kept. Log in to continue."
            : xhr.status === 404
              ? "This agent is no longer available."
              : `Couldn't upload ${filename}${typeof detail === "string" ? `: ${detail}` : ""}.`,
        ),
      );
    };
    xhr.onerror = () => reject(new Error("upload failed"));
    xhr.onabort = () => reject(new Error("upload cancelled"));
    started?.(() => xhr.abort());
    xhr.send(body);
  });
}

/** Send a file in parts, each in its own turn in the upload queue. After a
 * failure it asks how far the server got and continues from there. */
export async function postParts(
  backend: Backend,
  path: (offset: number | null) => string,
  file: Blob,
  filename: string,
  {
    stops,
    started,
    progress,
    waiting,
  }: UploadWatch & { waiting?: (isWaiting: boolean) => void },
): Promise<Uploaded> {
  let cancelled = false;
  let cancel = () => {};
  let moved = 0;
  started?.(() => {
    cancelled = true;
    cancel();
  });
  type Reply = Uploaded | { received: number };
  const put = (offset: number | null): Promise<Reply> => {
    if (cancelled) return Promise.reject(new Error("upload cancelled"));
    moved = Date.now();
    const body =
      offset === null ? null : file.slice(offset, offset + UPLOAD_PART_BYTES);
    return postUpload(
      backend,
      path(offset),
      body,
      filename,
      {
        stops,
        started: (abort) => (cancel = abort),
        progress: (fraction) => {
          moved = Date.now();
          if (body) progress?.((offset! + fraction * body.size) / file.size);
        },
      },
      "PUT",
    ) as Promise<Reply>;
  };
  let goOn = () => {};
  let failures = 0;
  const wake = () => {
    if (document.hidden) return;
    failures = 0;
    if (Date.now() - moved > WAKE_QUIET_MS) cancel();
    goOn();
  };
  const events = new AbortController();
  document.addEventListener("visibilitychange", wake, events);
  window.addEventListener("pageshow", wake, events);
  window.addEventListener("online", wake, events);
  // The furthest the upload got: one that keeps losing bytes must end.
  let furthest = 0;
  let stored = 0;
  let offset: number | null = null;
  try {
    for (let waits = 0; ; ) {
      const from: number | null = offset;
      const woken = new Promise<void>((resolve) => (goOn = resolve));
      try {
        const reply: Reply =
          from === null
            ? await put(null)
            : await queueUpload(() => put(from), waiting);
        if (!("received" in reply)) return reply;
        const before = stored;
        offset = stored = reply.received;
        progress?.(stored / file.size);
        if (stored > furthest) {
          furthest = stored;
          failures = waits = 0;
        } else if (stored < before || stored === from)
          throw new Error("upload failed");
      } catch (error) {
        if (
          cancelled ||
          error instanceof UploadRefused ||
          error instanceof PartsUnsupported ||
          ((await reachable(backend)) && ++failures >= PART_TRIES)
        )
          throw error;
        offset = null;
        const wait = Math.min(30_000, 1000 * 2 ** waits++);
        await Promise.race([
          woken,
          new Promise((resolve) => setTimeout(resolve, wait)),
        ]);
      }
    }
  } finally {
    events.abort();
  }
}
