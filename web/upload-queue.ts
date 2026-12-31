// One queue for every /api/attachments upload in this tab. The server answers
// 429 past 2 uploads per conversation or 4 per instance (upload_admission.ts),
// and 503 while the conversation's files are locked. Both carry Retry-After:
// running 2 at once stays under the cap, and a busy answer retries, bounded.

/** The server's per-conversation upload limit. */
const MAX_RUNNING = 2;
/** Total tries for one upload that keeps getting a busy answer. */
const MAX_TRIES = 8;
const DEFAULT_RETRY_SECONDS = 5;

/** Thrown by an upload's send when the server answered that it is busy. */
class UploadBusyError extends Error {
  constructor(readonly retryAfterSeconds: number) {
    super("uploads busy");
  }
}

/** The error to throw for a busy answer (429, or 503 with Retry-After), else
 * null. */
export function uploadBusy(
  status: number,
  retryAfter: string | null,
): UploadBusyError | null {
  if (status !== 429 && !(status === 503 && retryAfter)) return null;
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

/** Run `send` in a free slot, retrying after Retry-After when busy; `waiting`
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
