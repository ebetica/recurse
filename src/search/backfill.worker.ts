// Startup child: syncs one store or warms files per parent request; a sync does
// not warm transcript data. Archive transcripts are done-markers; IPC loss exits.
import { statSync } from "node:fs";
import { sync } from "./sync.worker";
import { readAhead } from "./read_ahead.worker";
import { searchFile } from "./transcript";
import type { BackfillReply, BackfillWork } from "./backfill";
import type { SyncStats } from "./types";

if (!process.send)
  throw new Error("Message search startup requires parent IPC");
process.on("disconnect", () => process.exit(0));

process.on("message", (request: BackfillWork & { id: number }) => {
  try {
    let value: SyncStats | number | undefined;
    if (request.op === "warm") value = readAhead(request.paths);
    if (request.op === "sync") {
      const started = performance.now();
      const file = searchFile(request.target.path);
      const existing = statSync(file, { throwIfNoEntry: false });
      const stats: SyncStats =
        request.target.archived && existing?.isFile()
          ? {
              entries: 0,
              bytes: 0,
              ms: 0,
              file: { path: file, bytes: existing.size },
            }
          : sync(request.target);
      stats.ms = performance.now() - started;
      value = stats;
    }
    process.send!({ id: request.id, value } satisfies BackfillReply);
  } catch (error) {
    process.send!({
      id: request.id,
      error: (error as Error).message,
    } satisfies BackfillReply);
  }
});
