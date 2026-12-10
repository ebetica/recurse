/**
 * bun shell_child.ts DATA_DIR: a Durable conversation reads and edits
 * notes.txt through the local environment, starts a background `sleep 60`, then
 * holds the next model response; prints the shell's pgid, the read result
 * and the edited file once all are recorded, and waits to be killed. A
 * completed command without a shell task fails setup instead.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { fauxHost } from "./host.ts";

const waiting = Promise.withResolvers<void>();
const released = Promise.withResolvers<void>();
const { faux, host, work } = fauxHost(process.argv[2]!);
const notes = join(work, "notes.txt");
writeFileSync(notes, "alpha\n");
let read = "";
faux.setResponses([
  fauxAssistantMessage(fauxToolCall("read", { path: "notes.txt" }), {
    stopReason: "toolUse",
  }),
  (request) => {
    const last = request.messages.at(-1) as { content?: { text?: string }[] };
    read = last.content?.map((part) => part.text ?? "").join("") ?? "";
    return fauxAssistantMessage(
      fauxToolCall("edit", {
        path: "notes.txt",
        edits: [{ oldText: "alpha", newText: "beta" }],
      }),
      { stopReason: "toolUse" },
    );
  },
  fauxAssistantMessage(
    fauxToolCall("bash", { command: "sleep 60", background: true }),
    { stopReason: "toolUse" },
  ),
  async () => {
    waiting.resolve();
    await released.promise;
    return fauxAssistantMessage("Fixture setup failed.");
  },
]);
await host.send("c1", "start a shell", "op:operator::k1");
const { harness } = await host.open("c1");
await waiting.promise;
const task = (await harness.inspect(context)).tasks.find(
  ({ record }) => record.kind === "recurse.shell",
);
const pgid = (task?.record.input as { pgid?: number } | undefined)?.pgid;
if (typeof pgid !== "number") {
  released.resolve();
  await host.close();
  throw new Error("Background shell setup failed: no recorded shell task");
}
console.log(JSON.stringify({ pgid, read, notes: readFileSync(notes, "utf8") }));
await new Promise(() => {});
