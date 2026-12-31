// SSE for focused views and tree notices: serialized, coalesced reads (one
// unread frame per slow client). Visible streams heartbeat so stalls reconnect;
// hidden tabs close theirs. A `viewing=true` stream (conversations.ts)
// suppresses agent-finished pushes for that conversation.
import { HttpError } from "./router";

export const EVENT_STREAM = "text/event-stream";

type Read = (cursor: string | null) => Promise<readonly [number, Uint8Array]>;

async function streamEvents(
  cursor: string | null,
  read: Read,
  subscribe: (wake: () => boolean) => () => void,
  signal: AbortSignal,
  coalesceMs: number,
  maxAgeMs: number,
): Promise<readonly [number, ReadableStream<Uint8Array> | null]> {
  let dirty = false;
  let closed = false;
  let reading = false;
  let active = false;
  let heartbeat: ReturnType<typeof setTimeout> | undefined;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  let retryFiles: ReturnType<typeof setTimeout> | undefined;
  let retryDelay = 5000;
  let scheduled: ReturnType<typeof setTimeout> | undefined;
  let lastFrame = "";
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  let unsubscribe = () => {};
  const cleanup = () => {
    if (closed) return;
    closed = true;
    clearTimeout(heartbeat);
    clearTimeout(expiry);
    clearTimeout(retryFiles);
    clearTimeout(scheduled);
    unsubscribe();
    signal.removeEventListener("abort", abort);
  };
  const abort = () => {
    cleanup();
    try {
      controller?.close();
    } catch {}
  };
  const scheduleHeartbeat = () => {
    clearTimeout(heartbeat);
    if (closed) return;
    heartbeat = setTimeout(
      () => {
        if (controller && controller.desiredSize! > 0)
          controller.enqueue(new TextEncoder().encode(": heartbeat\n\n"));
        scheduleHeartbeat();
      },
      active ? 5000 : 60_000,
    );
  };
  const advance = (body: Uint8Array): boolean => {
    const frame = new TextDecoder().decode(body);
    const id = frame.match(/^id: (.+)$/m)?.[1];
    if (id) cursor = id;
    const data = frame.match(/^data: ([^\r\n]+)$/m)?.[1];
    const page = data
      ? (JSON.parse(data) as {
          active_run?: unknown;
          running?: boolean;
          files_pending?: boolean;
        })
      : null;
    if (!page?.files_pending) {
      clearTimeout(retryFiles);
      retryFiles = undefined;
      retryDelay = 5000;
    } else if (!retryFiles && !closed) {
      retryFiles = setTimeout(() => {
        retryFiles = undefined;
        dirty = true;
        schedule();
      }, retryDelay);
      retryDelay = Math.min(retryDelay * 2, 60_000);
    }
    // Invariant: The sample clock orders run state, not visible changes.
    const comparable = frame.replace(
      /,"run_state_clock":\["[^"]+",[\d.]+\]/,
      "",
    );
    if (comparable === lastFrame) return false;
    lastFrame = comparable;
    if (page) {
      active = !!page.active_run || page.running === true;
      scheduleHeartbeat();
    }
    return true;
  };
  const flush = async () => {
    if (
      closed ||
      reading ||
      !dirty ||
      !controller ||
      controller.desiredSize! <= 0
    )
      return;
    dirty = false;
    reading = true;
    try {
      const [status, body] = await read(cursor);
      if (closed) return;
      if (status !== 200) throw new Error("conversation view unavailable");
      if (advance(body)) controller.enqueue(body);
    } catch (error) {
      if (!closed) {
        controller.error(error);
        cleanup();
      }
    } finally {
      reading = false;
      if (dirty) schedule();
    }
  };
  const schedule = () => {
    if (scheduled || closed) return;
    scheduled = setTimeout(() => {
      scheduled = undefined;
      void flush();
    }, coalesceMs);
  };
  unsubscribe = subscribe(() => {
    dirty = true;
    schedule();
    return !controller || controller.desiredSize! > 0;
  });
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) abort();
  // Invariant: An abandoned request never reads, so it acknowledges nothing.
  if (closed) return [499, null];
  let initial: readonly [number, Uint8Array];
  try {
    initial = await read(cursor);
  } catch (error) {
    cleanup();
    throw error;
  }
  if (closed) return [499, null];
  if (initial[0] !== 200) {
    cleanup();
    return [initial[0], null];
  }
  advance(initial[1]);
  const stream = new ReadableStream<Uint8Array>({
    start(value) {
      controller = value;
      value.enqueue(initial[1]);
      if (maxAgeMs > 0) expiry = setTimeout(abort, maxAgeMs);
      if (dirty) schedule();
    },
    pull() {
      if (dirty && !scheduled) void flush();
    },
    cancel() {
      cleanup();
    },
  });
  return [200, stream];
}

/** Serve a durable live stream, or a one-shot legacy event response. */
export async function conversationEvents(
  cursor: string | null,
  read: Read,
  subscribe: ((wake: () => boolean) => () => void) | null,
  signal: AbortSignal,
  coalesceMs = 150,
  maxAgeMs = 0,
): Promise<Response> {
  const [status, body] = subscribe
    ? await streamEvents(cursor, read, subscribe, signal, coalesceMs, maxAgeMs)
    : await read(cursor);
  if (status !== 200 || !body) throw new HttpError(status);
  // Invariant: Streams close their connection: Chromium otherwise keeps an
  // aborted stream open up to 5 s to drain it, and the server keeps counting
  // a viewer who left (specs/tla/conversation/ConversationRun.tla).
  return new Response(body as ConstructorParameters<typeof Response>[0], {
    headers: {
      ...(subscribe ? { connection: "close" } : {}),
      "cache-control": "no-store",
      "x-accel-buffering": "no",
      ...(!subscribe
        ? { "content-length": String((body as Uint8Array).byteLength) }
        : {}),
      "content-type": `${EVENT_STREAM}; charset=utf-8`,
    },
  });
}
