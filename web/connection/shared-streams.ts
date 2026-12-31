// Browsers allow six HTTP/1.1 connections per site, shared by all its tabs and
// windows. At most four may be event streams, so requests always get through.
// While a stream waits for a place, its owner polls instead.
import {
  openSseConnection,
  type SseConnection,
  type SseConnectionHandlers,
  type SseConnectionOptions,
} from "./sse-transport.js";

const SLOTS = [0, 1, 2, 3];
const LAST_SLOT = 3;
const RETRY_MS = 3000;

export interface SharedStreamOptions extends SseConnectionOptions {
  /** In the window the user is in, this takes another stream's place. */
  mainChat?: boolean;
}

export function openSharedStream(
  url: string,
  { mainChat = false, ...options }: SharedStreamOptions,
  handlers: SseConnectionHandlers,
): SseConnection | null {
  // Plain HTTP is always HTTP/1.1. Browsers only offer locks there on localhost.
  if (globalThis.location?.protocol !== "http:" || !navigator.locks)
    return openSseConnection(url, options, handlers);
  let closed = false;
  let end!: () => void;
  const ended = new Promise<void>((resolve) => (end = resolve));
  let connection: SseConnection | null = null;
  let lastEventId = options.lastEventId ?? null;
  const take = (slot: number, how: LockOptions) =>
    navigator.locks
      .request(`recurse-stream-${slot}`, how, (lock) => {
        if (!lock || closed) return;
        connection = openSseConnection(
          url,
          { ...options, lastEventId },
          {
            ...handlers,
            onEvent: (kind, id, data, at) => {
              lastEventId = id;
              handlers.onEvent(kind, id, data, at);
            },
          },
        );
        return ended;
      })
      .catch(() => {
        // Another window took this place.
        connection?.close();
        connection = null;
        if (!closed) handlers.onFailure(null);
      });
  const run = async () => {
    // A stream closed in this tick gives up its place first.
    await new Promise((resolve) => setTimeout(resolve));
    // Main chats fill up from the other end, so the last place is usually a
    // sidebar's stream.
    const order = mainChat ? SLOTS : SLOTS.toReversed();
    while (!closed) {
      for (const slot of order)
        if (!closed) await take(slot, { ifAvailable: true });
      if (!closed && mainChat && document.hasFocus())
        await take(LAST_SLOT, { steal: true });
      if (!closed)
        await Promise.race([
          ended,
          new Promise((resolve) => setTimeout(resolve, RETRY_MS)),
        ]);
    }
  };
  void run();
  return {
    close(): void {
      closed = true;
      connection?.close();
      end();
    },
  };
}
