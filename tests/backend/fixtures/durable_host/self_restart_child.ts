/**
 * bun self_restart_child.ts DATA_DIR old|new: "old" is a server whose agent
 * starts a detached script that stops it and starts "new" on the same data.
 * "new" starts a child, recovers the conversation, and writes both pids to
 * DATA_DIR/restarted.
 */
import { renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { fauxHost } from "./host.ts";

const [dataDir, role] = process.argv.slice(2) as [string, string];
const { faux, host } = fauxHost(dataDir);
if (role === "old") {
  process.on("SIGTERM", () => void host.close().then(() => process.exit(0)));
  const script = join(dataDir, "restart.sh");
  writeFileSync(
    script,
    `kill ${process.pid}
while kill -0 ${process.pid}; do sleep 0.05; done
"${process.execPath}" "${import.meta.path}" "${dataDir}" new
`,
  );
  faux.setResponses([
    fauxAssistantMessage(
      fauxToolCall("bash", {
        command: `setsid sh "${script}" >"${dataDir}/restart.log" 2>&1 & echo restarting`,
      }),
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage("restarting"),
  ]);
  await host.send("c1", "restart the server", "restart");
} else {
  const child = Bun.spawn(["sleep", "60"]);
  faux.setResponses([fauxAssistantMessage("restarted")]);
  await host.open("c1");
  const file = join(dataDir, "restarted");
  writeFileSync(`${file}.tmp`, `${process.pid} ${child.pid}`);
  renameSync(`${file}.tmp`, file);
}
await new Promise(() => {});
