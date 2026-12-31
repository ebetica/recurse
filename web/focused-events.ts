// Only the focused conversation streams SSE seeded from its held tail id.
// Bounded gaps resync as deltas; streams own ongoing rows, polls keep chrome.
// /view tails are unsubscribed fallback, failed-stream catch-up, or settled-run
// readback before painting idle.
import { backendFor } from "./backends/backend.js";
import { apiPath } from "../src/shared/api/index.js";
import {
  openSharedStream,
  type SharedStreamOptions,
  type SseConnection,
  type SseConnectionHandlers,
} from "./connection/index.js";
import type { ViewPage } from "./row-thread-state/view-blocks.js";
import { modelStep } from "./model-step/index.js";

export function focusedEventsUrl(cid: string, viewing = false): string {
  return backendFor(cid).url(
    apiPath("GET /api/conversations/{cid}/events", {
      params: { cid },
      query: { text_deltas: "true", ...(viewing ? { viewing: "true" } : {}) },
    }),
  );
}

// A served page is one JSON object shaped like a /view window. Malformed
// payloads keep the held rows and never blank the thread.
function parseFocusedEventPage(raw: unknown): ViewPage | null {
  if (typeof raw !== "string" || !raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const page = parsed as Record<string, unknown>;
  if (
    typeof page["instance_id"] !== "string" ||
    typeof page["revision"] !== "number" ||
    !Array.isArray(page["blocks"])
  )
    return null;
  return parsed as ViewPage;
}

function parseTerminalStatus(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw) return null;
  try {
    const status = (JSON.parse(raw) as { status?: unknown }).status;
    return typeof status === "string" && status ? status : null;
  } catch {
    return null;
  }
}

interface FocusedEventHandlers {
  onPage: (kind: "snapshot" | "rows", page: ViewPage, at: number) => void;
  onTerminal: (status: string) => void;
  onActivity?: () => void;
  onTransportError: () => void;
}

interface FocusedEventOptions {
  /** Visible main conversation, not an embedded side conversation. */
  viewing?: boolean;
  /** Held tail cursor ({instance}:{revision}) to resync from on connect. */
  lastEventId?: string | null;
}

type FocusedTransportFactory = (
  url: string,
  options: SharedStreamOptions,
  handlers: SseConnectionHandlers,
) => SseConnection | null;

const defaultFactory: FocusedTransportFactory = (url, options, handlers) =>
  openSharedStream(url, options, handlers);

export interface FocusedSubscription {
  readonly cid: string;
  close(): void;
}

// A terminal `error` frame ends the server stream (gone/unavailable); any
// other failure just ends the attempt and the transport reconnects with the
// latest id. A 404 means the conversation never opened: report it as gone so
// the poll loop's absence grace owns navigation.
export function subscribeFocusedEvents(
  cid: string,
  handlers: FocusedEventHandlers,
  options: FocusedEventOptions = {},
  factory: FocusedTransportFactory = defaultFactory,
): FocusedSubscription | null {
  const conn = factory(
    focusedEventsUrl(cid, options.viewing),
    {
      lastEventId: options.lastEventId ?? null,
      mainChat: options.viewing ?? false,
      ...(backendFor(cid).label
        ? { fetchImpl: (url, init) => backendFor(cid).api(String(url), init) }
        : {}),
    },
    {
      onEvent: (kind, _id, data, at = 0) => {
        if (kind === "snapshot" || kind === "rows") {
          const page = parseFocusedEventPage(data);
          if (page) handlers.onPage(kind, page, at);
        } else if (kind === "error") {
          const status = parseTerminalStatus(data);
          if (status) handlers.onTerminal(status);
        }
      },
      onActivity: handlers.onActivity,
      onFailure: (status) => {
        if (status === 404) handlers.onTerminal("gone");
        else handlers.onTransportError();
      },
    },
  );
  if (!conn) return null;
  if (options.viewing) modelStep("ConversationRun", "Open", cid);
  let closed = false;
  return {
    cid,
    close(): void {
      if (closed) return;
      closed = true;
      conn.close();
      if (options.viewing) modelStep("ConversationRun", "Leave", cid);
    },
  };
}
