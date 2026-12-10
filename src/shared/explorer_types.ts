// Explorer reply shapes the file service sends and the browser Explorer reads.

export interface ExplorerEntry {
  name: string;
  type: "directory" | "file" | "symlink" | "other";
  size: number;
  ignored: boolean;
}
export interface ExplorerListing {
  root: string;
  path: string;
  entries: ExplorerEntry[];
  cursor: string | null;
}
export interface ExplorerPreview {
  root: string;
  path: string;
  canonicalPath: string;
  size: number;
  version: string;
  /** `missing`: the file does not exist but its folder does. */
  kind: "text" | "binary" | "missing";
  /** The file's folder is gone too, so the file can't be created here. */
  folderMissing?: boolean;
  text?: string;
  next: number | null;
  /** The environment named in the request, when it overrode the agent's own. */
  machine?: string;
}
