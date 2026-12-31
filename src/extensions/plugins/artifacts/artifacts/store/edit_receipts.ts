// Browser save receipts are shared by save retries and Doc notification recovery.
import {
  ArtifactCorrupt,
  ArtifactNotFound,
  FULL_SHA_RE,
  readFileBounded,
} from "./layout";

export type Receipt = {
  key: string;
  digest: string;
  draft: string;
  version: string;
  state: "blocked" | "advancing" | "saved" | "conflict";
};
export const KEY = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;
// Advancing saves must not expire.
export const DRAFT_LIMIT = 16;

export async function receipts(path: string): Promise<Receipt[]> {
  try {
    const rows: Receipt[] = JSON.parse(
      (await readFileBounded(path, 32 * 1024)).toString("utf8"),
    );
    if (
      Array.isArray(rows) &&
      rows.length <= 64 + DRAFT_LIMIT &&
      rows.every(
        (row) =>
          KEY.test(row.key) &&
          /^[a-f0-9]{64}$/u.test(row.digest) &&
          FULL_SHA_RE.test(row.draft) &&
          FULL_SHA_RE.test(row.version) &&
          ["blocked", "advancing", "saved", "conflict"].includes(row.state),
      )
    )
      return rows;
  } catch (error) {
    if (error instanceof ArtifactNotFound) return [];
  }
  throw new ArtifactCorrupt("artifact edit ledger is invalid");
}
