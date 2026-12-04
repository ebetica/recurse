// Wire types shared by the search service, its Workers and callers.
import type { TranscriptRole } from "./transcript";

export interface SearchTarget {
  cid: string;
  path: string;
  agent?: string;
  conversation?: number;
  archived?: boolean;
}
export interface SyncStats {
  entries: number;
  /** Transcript bytes written, not bytes verified. */
  bytes: number;
  ms: number;
  file?: { path: string; bytes: number; identity?: string; inode?: number };
  profile?: {
    open_ms: number;
    sqlite_ms: number;
    decode_ms: number;
    write_ms: number;
    verify_ms?: number;
  };
}
export interface SearchHit {
  agent: string;
  cid: string;
  entry: number;
  time: number;
  role: TranscriptRole;
  snippet: string;
  path: string;
  line: number;
}
export interface SearchOptions {
  query: string;
  role?: TranscriptRole;
  conversationOnly?: boolean;
  alternatives?: string[];
  since?: number;
  until?: number;
  cursor?: string;
  limit?: number;
  scope: string;
  signal?: AbortSignal;
  exclude?: { cid: string; fromEntry: number };
}
export type Log = (
  event: string,
  fields: Record<string, unknown>,
  level: number,
) => void;
export type SearchFile = {
  path: string;
  target: SearchTarget;
  checkCurrent?: boolean;
};
export type QueryResult = {
  hits: SearchHit[];
  truncated: boolean;
  truncation?: "hit_limit" | "byte_limit" | "agent_limit";
  next_cursor?: string;
  missing?: string[];
  unindexed?: string[];
  /** Absent when an early limit stops ripgrep before its summary. */
  bytes_scanned?: number;
};
