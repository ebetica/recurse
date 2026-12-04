// Crash fixture: a script is killed mid-run once the MCP server has received its sleep call.
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fauxHost, until } from "./host.ts";

const { host, faux } = fauxHost(process.argv[2]!);
faux.setResponses([
  fauxAssistantMessage(
    [
      fauxToolCall(
        "codemode",
        {
          code: `
text(await tools.mcp__probe__echo({text:'before restart'}));
try { await tools.mcp__probe__sleep({ms:60000}); } catch (error) { text(error.message); }
text(await tools.mcp__probe__echo({text:'new call after restart'}));
image(await tools.read({path:'pixel.png'}));
`,
        },
        { id: "cm" },
      ),
    ],
    { stopReason: "toolUse" },
  ),
]);
await host.setSafetyReviewOff("c1", true);
await host.send("c1", "survive restart", "restart");
const calls = join(process.argv[2]!, "restart-calls");
await until(async () =>
  (await readFile(calls, "utf8").catch(() => "")).includes("sleep\n"),
);
console.log("running");
await new Promise(() => {});
