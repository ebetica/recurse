import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { ConfiguredEnvironments } from "../../../../src/extensions/plugins/environments";
import { startEnvironment, connectMachines } from "../environment";
import { fauxHost, idle, until } from "./host";

const data = await mkdtemp(join(tmpdir(), "server-"));
const dataDir = await mkdtemp(join(tmpdir(), "box-"));
const token = "rmt_test-token-0123456789abcdef";
const box = await startEnvironment({
  dataDir,
  port: 0,
  hostname: "127.0.0.1",
  token,
  release: "test",
  env: { ...process.env, HOME: dataDir },
});
const environments = await ConfiguredEnvironments.load(data);
const { host, faux, records } = fauxHost(data);
try {
  await environments.add("box", box.address("127.0.0.1"), token);
  await connectMachines(host, environments);
  host.deps.environmentChanged = (id, label) => {
    records[id]!.machine = label;
  };
  const agentEnv = host.deps.agentEnv;
  host.deps.agentEnv = async (...args) => ({
    ...(await agentEnv(...args)),
    HOME: data,
    RECURSE_SRC: data,
  });
  const binary = join(data, "rtk");
  await writeFile(
    binary,
    `#!/bin/sh\nif [ "$1" = rewrite ]; then echo "rtk $2"; else echo pinned; fi\n`,
    { mode: 0o700 },
  );
  await Bun.write(join(data, ".recurse/.rtk-status"), `ready:test:${binary}`);
  const results: string[] = [];
  const bash = (environment?: string) =>
    fauxToolCall("bash", {
      command: "pwd",
      ...(environment && { environment }),
    });
  faux.setResponses([
    ...[
      bash("box"),
      fauxToolCall("chdir", { environment: "box", directory: "." }),
      bash(),
      bash("local"),
      bash("missing"),
    ].map((call) => fauxAssistantMessage([call], { stopReason: "toolUse" })),
    (context) => {
      for (const message of context.messages)
        if (message.role === "toolResult" && message.toolName === "bash")
          results.push(JSON.stringify(message.content));
      return fauxAssistantMessage("done");
    },
  ]);
  await host.send("c1", "run", "r1");
  await until(idle(host));
  console.log(
    JSON.stringify({
      current: host.currentEnvironment("c1"),
      dataDir,
      results,
    }),
  );
} finally {
  await host.close();
  environments.close();
  await box.stop();
}
process.exit(0);
