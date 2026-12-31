import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { storeCopiedPublication } from "../../backend/fixtures/copied_publication";

const call = process.env.RECURSE_TOOL_CALL_ID!;
for (const [index, argument] of process.argv.slice(2).entries()) {
  const path = resolve(argument);
  await storeCopiedPublication(
    process.env.RECURSE_COLLECTION_DIR!,
    process.env.RECURSE_AGENT_ID!,
    path,
    {
      id: createHash("sha256")
        .update(`${call}\n${index}`)
        .digest("hex")
        .slice(0, 32),
      run_id: process.env.RECURSE_RUN_ID!,
      tool_call_id: call,
      created_at: Date.now() / 1000 + index / 1000,
      source_path: path,
    },
  );
}
