// One queue for every /api/attachments upload in this tab. The server admits
// 2 uploads per conversation and 4 per instance, else 429 + Retry-After
// (src/agents/runtime/attachments/upload_admission.ts). Running 2 at once
// stays under the cap; a 429 from other tabs waits and retries, bounded.

/** The server's per-conversation upload limit. */
const MAX_RUNNING = 2;
/** Total tries for one upload that keeps getting 429. */
const MAX_TRIES = 8;
const DEFAULT_RETRY_SECONDS = 5;

/** Thrown by an upload's send when the server answered 429. */
class UploadBusyError extends Error {
  constructor(readonly retryAfterSeconds: number) {
    super("uploads busy");
  }
}

/** Retry-After in seconds from a 429 answer, or the default. */
export function uploadBusy(retryAfter: string | null): UploadBusyError {
  const seconds = Number(retryAfter);
  return new UploadBusyError(
    Number.isFinite(seconds) && seconds >= 0 ? seconds : DEFAULT_RETRY_SECONDS,
  );
}

let running = 0;
const queued: (() => void)[] = [];

function acquire(): Promise<void> {
  if (running < MAX_RUNNING) {
    running++;
    return Promise.resolve();
  }
  return new Promise((resolve) => queued.push(resolve));
}

function release(): void {
  const next = queued.shift();
  if (next) next();
  else running--;
}

/** Run `send` in a free slot, retrying after Retry-After on 429; `waiting`
 * reports whether the upload is queued or backing off. */
export async function queueUpload<T>(
  send: () => Promise<T>,
  waiting: (isWaiting: boolean) => void = () => {},
): Promise<T> {
  for (let tries = 1; ; tries++) {
    if (running >= MAX_RUNNING) waiting(true);
    await acquire();
    waiting(false);
    let busy: UploadBusyError;
    try {
      return await send();
    } catch (error) {
      if (!(error instanceof UploadBusyError) || tries >= MAX_TRIES)
        throw error;
      busy = error;
    } finally {
      release();
    }
    waiting(true);
    await new Promise((resolve) =>
      setTimeout(resolve, busy.retryAfterSeconds * 1000),
    );
  }
}
