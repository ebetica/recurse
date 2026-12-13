// The conversation Files list and text preview the server serves. Stored
// files keep a manifest's legacy boolean `size`; path files show a publication
// live from disk; unavailable ones (copied away or missing) have no id, and the
// list serves only records with an id.

export type FilePreview =
  | "image"
  | "text"
  | "audio"
  | "video"
  | "pdf"
  | "document"
  | "none";

interface StoredFile {
  id: string;
  name: string;
  size: number | boolean;
  media_type: string;
  preview: FilePreview;
  created_at: number;
  source_path?: string;
}

interface UnavailableFile {
  name: string;
  size: number | boolean;
  media_type: string;
  unavailable: "copied" | "missing";
}

interface PathFile {
  id: string;
  name: string;
  path: string;
  created_at: number;
  machine?: string;
  /** Set when the publication is a raster this server can show from disk. */
  preview?: "image";
}

export type FileRecord = StoredFile | UnavailableFile | PathFile;

export type ServedFile = (StoredFile | PathFile) & {
  key: string;
  storage: "upload" | "published" | "path";
  references: number;
  sources: string[];
};

export interface FilePage {
  files: ServedFile[];
  cursor: string | null;
  generation: number;
  stale: boolean;
  done: boolean;
  capped: boolean;
  records: number;
  bytes: 0;
}

export interface TextSnippet {
  kind: "text";
  text: string;
  truncated: boolean;
  bytes: number;
}
