import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import type { TaskId } from "@earendil-works/pi-durable";

export function damageTaskPage(path: string) {
  const db = new Database(path, { readonly: true });
  const { rootpage, id } = db
    .query(
      "SELECT rootpage, (SELECT min(id) FROM tasks) id FROM sqlite_schema WHERE name='tasks'",
    )
    .get() as { rootpage: number; id: TaskId };
  db.close();
  const damaged = readFileSync(path);
  damaged[(rootpage - 1) * damaged.readUInt16BE(16)] = 0;
  return { damaged: Uint8Array.from(damaged), id };
}
