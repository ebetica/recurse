// Readable, bounded transcript bodies with SQLite cursor headers.
import { dirname, join } from "node:path";

export const SEARCH_FILE = "transcript.txt";
export const STATE_FILE = "message-search-state.json";

/** The transcript beside a store's session.sqlite. */
export function searchFile(path: string): string {
  return join(dirname(path), SEARCH_FILE);
}
const BODY_BYTES = 256 * 1024;
const HEADER_BYTES = 1024;
export type TranscriptRole =
  | "user"
  | "assistant"
  | "agent"
  | "tool"
  | "tool-result";
export interface TranscriptHeader {
  seq: number;
  time: number;
  role: TranscriptRole | "checkpoint";
  entry: number;
  conversation: number;
  part: number;
  parts: number;
  bytes: number;
}
interface Segment {
  role: TranscriptHeader["role"];
  name?: string;
  time: number;
  text: string;
}
interface Block {
  type?: string;
  text?: string;
  name?: string;
  arguments?: Record<string, unknown>;
}
interface Message {
  role?: string;
  timestamp?: number;
  toolName?: string;
  content?: string | Block[];
}
export interface TranscriptRow {
  id: number;
  conversation_id: number;
  commit_seq: number;
  record: string | null;
}

export function parseHeader(line: string): TranscriptHeader | undefined {
  const match =
    /^--- #(\d+) (\S+) (user|assistant|agent|tool result|tool|checkpoint)(?: [^\[\r\n]*)? \[entry=(\d+) conversation=(\d+) part=(\d+)\/(\d+) bytes=(\d+)\]$/.exec(
      line,
    );
  if (!match) return;
  const role =
    match[3] === "tool result"
      ? "tool-result"
      : (match[3] as TranscriptHeader["role"]);
  return {
    seq: Number(match[1]),
    time: match[2] === "-" ? 0 : Date.parse(match[2]!),
    role,
    entry: Number(match[4]),
    conversation: Number(match[5]),
    part: Number(match[6]),
    parts: Number(match[7]),
    bytes: Number(match[8]),
  };
}

/** Find the segment header at or before byte `offset`, reading back 4 KiB and
 * then one full segment. `read` fills `into` from file position `at` like
 * readSync; a short read fails unless `partial`. Returns the header, its line
 * start and its segment end. */
export function headerBefore(
  read: (into: Uint8Array, at: number) => number,
  offset: number,
  partial = false,
): { header: TranscriptHeader; start: number; end: number } | undefined {
  for (const length of [4096, BODY_BYTES + HEADER_BYTES]) {
    const start = Math.max(0, offset - length);
    const storage = new Uint8Array(offset - start);
    let count = 0;
    while (count < storage.length) {
      const got = read(storage.subarray(count), start + count);
      if (!got) {
        if (partial) break;
        return;
      }
      count += got;
    }
    const bytes = Buffer.from(storage.buffer, 0, count);
    const index = bytes.lastIndexOf("\n--- #");
    const at = index >= 0 ? index + 1 : start === 0 ? 0 : -1;
    if (at < 0) continue;
    const end = bytes.indexOf(10, at);
    if (end < 0) return;
    const header = parseHeader(bytes.subarray(at, end).toString("utf8"));
    return (
      header && {
        header,
        start: start + at,
        end: start + end + 1 + header.bytes,
      }
    );
  }
  return undefined;
}

/** Body lines starting `--- #` gain a space so text cannot forge a header;
 * CR/CRLF become newlines and NUL becomes `\0`. Clipping never splits UTF-8. */
function body(value: string): string {
  const normalized = value
    .replace(/\r\n?/g, "\n")
    .replaceAll("\u0000", "\\0")
    .replace(/^--- #/gm, " --- #");
  const size = Buffer.byteLength(normalized);
  if (size <= BODY_BYTES - 1) return normalized + "\n";
  const prefix = new TextEncoder().encode(normalized.slice(0, BODY_BYTES));
  const kept = new TextDecoder().decode(prefix.subarray(0, BODY_BYTES - 64), {
    stream: true,
  });
  return `${kept}\n[… ${size - Buffer.byteLength(kept)} bytes omitted]\n`;
}

function argumentsText(args: Record<string, unknown> | undefined): string {
  if (!args) return "{}";
  const key =
    typeof args.command === "string"
      ? "command"
      : typeof args.code === "string"
        ? "code"
        : undefined;
  if (!key) return JSON.stringify(args, null, 2);
  const { [key]: raw, ...rest } = args;
  return (
    String(raw) +
    (Object.keys(rest).length ? `\n${JSON.stringify(rest, null, 2)}` : "")
  );
}

/** User/assistant text, agent messages with their sender, tool-call arguments
 * (bash commands and code unescaped) and tool-result text become segments.
 * Thinking, images and binary content leave an omitted marker; entries without
 * readable text become a checkpoint segment. */
function segments(row: TranscriptRow): Segment[] {
  const parts: Segment[] = [];
  const entry: { kind: string; model?: Message[] } = row.record
    ? JSON.parse(row.record)
    : { kind: "checkpoint" };
  const models = ["pi.user", "pi.assistant", "pi.tool-result"].includes(
    entry.kind,
  )
    ? entry.model
    : [];
  for (const message of Array.isArray(models) ? models : []) {
    const role = message.role === "toolResult" ? "tool-result" : message.role;
    if (role !== "user" && role !== "assistant" && role !== "tool-result")
      continue;
    const time =
      typeof message.timestamp === "number" &&
      Number.isFinite(message.timestamp)
        ? message.timestamp
        : 0;
    let text: string[] = [];
    const flush = () => {
      if (!text.length) return;
      const value = text.join("\n");
      const sender =
        role === "user"
          ? /^\[recurse-origin: (?:agent|app|plugin)\]\n\[recurse-from: ([A-Za-z0-9_@.:-]+)\]/m.exec(
              value,
            )?.[1]
          : undefined;
      parts.push({
        role: sender ? "agent" : role,
        name: sender ?? message.toolName,
        time,
        text: value,
      });
      text = [];
    };
    if (typeof message.content === "string") text.push(message.content);
    else
      for (const block of Array.isArray(message.content)
        ? message.content
        : []) {
        if (block.type === "text" && typeof block.text === "string")
          text.push(block.text);
        else if (block.type === "toolCall") {
          flush();
          parts.push({
            role: "tool",
            name: block.name,
            time,
            text: argumentsText(block.arguments),
          });
        } else
          text.push(
            `[${block.type === "thinking" ? "thinking" : block.type === "image" ? "image" : "binary or non-text content"} omitted]`,
          );
      }
    flush();
  }
  return parts.length
    ? parts
    : [
        {
          role: "checkpoint",
          name: entry.kind,
          time: 0,
          text: `[${entry.kind} entry; no transcript text]`,
        },
      ];
}

/** Each segment starts with commit sequence, time, role, name, entry id,
 * Durable conversation id, segment number/count and body bytes:
 * `--- #42 2026-11-02T19:27:00.000Z tool bash [entry=81 conversation=1 part=1/1 bytes=10]`.
 * The last complete entry's final segment header is the append cursor. */
export function formatEntry(row: TranscriptRow): string {
  const parts = segments(row);
  return parts
    .map((part, index) => {
      const text = body(part.text);
      const time =
        part.time > 0 && part.time < 8640000000000000
          ? new Date(part.time).toISOString()
          : "-";
      const role = part.role === "tool-result" ? "tool result" : part.role;
      const name = part.name
        ? ` ${part.name.replace(/[^A-Za-z0-9_@.:-]/g, "_").slice(0, 128)}`
        : "";
      return `--- #${row.commit_seq} ${time} ${role}${name} [entry=${row.id} conversation=${row.conversation_id} part=${index + 1}/${parts.length} bytes=${Buffer.byteLength(text)}]\n${text}`;
    })
    .join("");
}
