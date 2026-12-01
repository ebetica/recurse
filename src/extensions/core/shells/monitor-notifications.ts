// Coalesce monitor output into bounded, redacted wake batches for the shell
// task. Each batch waits for its own acknowledgement before the next flushes.

import { randomUUID } from "node:crypto";
import { REMINDER_MARKER_BYTES, REMINDERS } from "../../../reminder_text.ts";

const DEFAULT_MONITOR_WAKE_DEBOUNCE_MS = 1000;
const DEFAULT_MONITOR_WAKE_COOLDOWN_MS = 60_000;
const DEFAULT_MONITOR_WAKE_MAX_BYTES = 16 * 1024;
const DEFAULT_MONITOR_HEARTBEAT_PATTERN = /^idle$/i;

const TRUNCATED =
  "\n… monitor output truncated; read the full log for complete output";
const MONITOR_NOISE_REMINDER_LINES = 3;
/** Bytes a chatty batch reserves for the noise advice and its separator. */
const NOISE_RESERVE_BYTES =
  byteLength(REMINDERS["chatty-monitor"].text) + REMINDER_MARKER_BYTES + 2;
// Smallest cap preserving exact reminder plus safely clipped monitor text.
const MIN_MONITOR_WAKE_MAX_BYTES = Math.max(
  256,
  byteLength(TRUNCATED) + NOISE_RESERVE_BYTES + 1,
);
const MAX_PENDING_LINES_PER_MONITOR = 100;
interface MonitorBatchDetails {
  monitorBatchId: string;
  /** At least three meaningful lines; the body leaves room for noise advice. */
  chatty: boolean;
}

type MonitorWakeDelivery = (
  message: string,
  details: MonitorBatchDetails,
) => void;

export interface MonitorWakeConfig {
  debounceMs: number;
  cooldownMs: number;
  maxBytes: number;
  heartbeatPattern: RegExp | undefined;
  redact: boolean;
}

interface PendingMonitor {
  lines: string[];
  omitted: number;
}

function schedule(callback: () => void, delayMs: number): () => void {
  const timer = setTimeout(callback, delayMs);
  timer.unref?.();
  return () => clearTimeout(timer);
}

function byteLength(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

/** Keep a UTF-8-safe prefix within an exact byte budget. */
function clip(value: string, maxBytes: number): string {
  const budget = Math.max(0, Math.floor(maxBytes));
  if (byteLength(value) <= budget) return value;
  if (budget === 0) return "";
  const marker = byteLength(TRUNCATED) <= budget ? TRUNCATED : "";
  const contentBudget = budget - byteLength(marker);
  let out = "";
  for (const char of value) {
    if (byteLength(out + char) > contentBudget) break;
    out += char;
  }
  return out + marker;
}

// Redact credential-shaped values from model-injected monitor output.
export function redactMonitorLine(line: string): string {
  return line
    .replace(
      /(authorization\s*:\s*(?:bearer|basic)\s+)[^\s,;]+/gi,
      "$1[REDACTED]",
    )
    .replace(
      /((?:api[_-]?key|access[_-]?token|auth[_-]?token|token|password|passwd|secret)\s*[=:]\s*)[^\s,;]+/gi,
      "$1[REDACTED]",
    );
}

// Coalesce meaningful monitor lines per debounce window into one
// turn-triggering message. Accepted/active turns buffer later output for the
// next batch. Consecutive repeats and heartbeats stay only in the log.
export class MonitorWakeCoalescer {
  private readonly deliver: MonitorWakeDelivery;
  private readonly cfg: MonitorWakeConfig;
  private readonly pending = new Map<string, PendingMonitor>();
  private readonly lastMeaningfulLine = new Map<string, string>();
  private cancelScheduled: (() => void) | undefined;
  private inflight: { id: string } | undefined;
  private lastDeliveryAt = 0;
  private disposed = false;

  constructor(
    deliver: MonitorWakeDelivery,
    config: Partial<MonitorWakeConfig> = {},
  ) {
    this.deliver = deliver;
    const merged = {
      debounceMs: DEFAULT_MONITOR_WAKE_DEBOUNCE_MS,
      cooldownMs: DEFAULT_MONITOR_WAKE_COOLDOWN_MS,
      maxBytes: DEFAULT_MONITOR_WAKE_MAX_BYTES,
      heartbeatPattern: DEFAULT_MONITOR_HEARTBEAT_PATTERN,
      redact: true,
      ...config,
    };
    const requestedMaxBytes = Number.isFinite(merged.maxBytes)
      ? Math.floor(merged.maxBytes)
      : DEFAULT_MONITOR_WAKE_MAX_BYTES;
    merged.maxBytes = Math.max(MIN_MONITOR_WAKE_MAX_BYTES, requestedMaxBytes);
    this.cfg = merged;
  }

  /** Release the in-flight guard once this coalescer's own batch is consumed. */
  turnEnded(deliveredBatchIds: ReadonlySet<string> = new Set()): void {
    if (this.inflight && deliveredBatchIds.has(this.inflight.id))
      this.inflight = undefined;
    this.scheduleFlush();
  }

  send(shellId: string, lines: readonly string[]): void {
    if (this.disposed) return;
    const meaningful: string[] = [];
    for (const raw of lines) {
      const line = raw.trimEnd();
      if (!line || this.cfg.heartbeatPattern?.test(line)) continue;
      if (this.lastMeaningfulLine.get(shellId) === line) continue;
      this.lastMeaningfulLine.set(shellId, line);
      meaningful.push(this.cfg.redact ? redactMonitorLine(line) : line);
    }
    if (meaningful.length === 0) return;
    const pending = this.pending.get(shellId) ?? { lines: [], omitted: 0 };
    pending.lines.push(...meaningful);
    if (pending.lines.length > MAX_PENDING_LINES_PER_MONITOR) {
      const overflow = pending.lines.length - MAX_PENDING_LINES_PER_MONITOR;
      pending.lines.splice(0, overflow);
      pending.omitted += overflow;
    }
    this.pending.set(shellId, pending);
    this.scheduleFlush();
  }

  dispose(): void {
    this.disposed = true;
    this.cancelScheduled?.();
    this.cancelScheduled = undefined;
    this.pending.clear();
    this.lastMeaningfulLine.clear();
    this.inflight = undefined;
  }

  private scheduleFlush(): void {
    if (
      this.disposed ||
      this.inflight ||
      this.cancelScheduled ||
      this.pending.size === 0
    ) {
      return;
    }
    const cooldownRemaining =
      this.lastDeliveryAt + this.cfg.cooldownMs - Date.now();
    const delay = Math.max(0, this.cfg.debounceMs, cooldownRemaining);
    this.cancelScheduled = schedule(() => {
      this.cancelScheduled = undefined;
      this.flush();
    }, delay);
  }

  /** One wake-batch body and whether it is chatty. */
  private formatBatch(batch: Array<[string, PendingMonitor]>): {
    message: string;
    chatty: boolean;
  } {
    const sections = batch.map(([shellId, pending]) => {
      const omitted =
        pending.omitted > 0
          ? `… ${pending.omitted} earlier lines coalesced\n`
          : "";
      return `[monitor ${shellId}]\n${omitted}${pending.lines.join("\n")}`;
    });
    const meaningfulLineCount = batch.reduce(
      (count, [, pending]) => count + pending.lines.length,
      0,
    );
    const prefix =
      sections.length > 1
        ? `${sections.length} monitors emitted new output.\n\n`
        : "";
    const body = prefix + sections.join("\n\n");
    const chatty = meaningfulLineCount >= MONITOR_NOISE_REMINDER_LINES;
    const budget = this.cfg.maxBytes;
    return {
      message: clip(body, chatty ? budget - NOISE_RESERVE_BYTES : budget),
      chatty,
    };
  }

  private flush(): void {
    if (this.disposed || this.inflight || this.pending.size === 0) return;
    const batch = [...this.pending.entries()];
    this.pending.clear();
    const { message, chatty } = this.formatBatch(batch);
    if (!message) return;
    // Invariant: Mark before re-entrant delivery can schedule another turn.
    // Only this batch's message id releases the guard, never unrelated turns.
    const batchId = randomUUID();
    this.inflight = { id: batchId };
    this.lastDeliveryAt = Date.now();
    try {
      this.deliver(message, { monitorBatchId: batchId, chatty });
    } catch {
      this.inflight = undefined;
      // Invariant: Restore failed delivery ahead of callback-queued output,
      // preserving per-shell order.
      const newer = new Map(this.pending);
      this.pending.clear();
      for (const [shellId, failed] of batch) {
        const next = newer.get(shellId);
        this.pending.set(
          shellId,
          next
            ? {
                lines: [...failed.lines, ...next.lines],
                omitted: failed.omitted + next.omitted,
              }
            : failed,
        );
        newer.delete(shellId);
      }
      for (const entry of newer) this.pending.set(...entry);
      this.scheduleFlush();
    }
  }
}
