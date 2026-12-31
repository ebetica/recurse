import { createConfig } from "../../../src/config";
import { writeFileSync } from "node:fs";
import { OwnPlugins } from "../../../src/extensions/plugins/own";
import { point } from "../../../src/shared/extension_points";

const [dataDir, action, name] = process.argv.slice(2) as [
  string,
  string,
  string,
];
const unavailable = (): never => {
  throw new Error("No agent service");
};
const own = new OwnPlugins({
  dataDir,
  trashDir: `${dataDir}/trash`,
  env: process.env,
  sources: false,
  config: createConfig({ env: { CHAT_DATA_DIR: dataDir } }),
  services: {
    home: "local",
    instanceDir: dataDir,
    agentDir: dataDir,
    trashDir: dataDir + "/trash",
    mutate: (work) => work(),
    activity: unavailable,
    files: unavailable,
    connection: unavailable,
    agents: () => null,
    agentRequest: unavailable,
    environmentSupplier: unavailable,
    environmentsChanged: unavailable,
    treeRoot: unavailable,
    withQuestions: unavailable,
    checkMarkdown: unavailable,
    providerFetch: unavailable,
    tasks: unavailable,
  },
  message: async () => {},
  ready: () => true,
  pageVersion: async () => "1",
  blockedMs: 400,
  log: (event, fields) => console.log(JSON.stringify({ event, ...fields })),
});
const title = point("agent.title", (text) => text);
const listeners = () =>
  process.listenerCount("uncaughtExceptionMonitor") +
  process.listenerCount("uncaughtException") +
  process.listenerCount("unhandledRejection");
const say = async (fields = {}) =>
  console.log(
    JSON.stringify({
      ready: action,
      listeners: listeners(),
      on: Object.fromEntries(
        (await own.list()).map((plugin) => [plugin.name, plugin.on]),
      ),
      errors: (await own.list()).flatMap(({ error }) => error ?? []),
      ...fields,
    }),
  );

await own.start();
if (action === "wait")
  process.on("message", async () => {
    await say();
    await own.apply(name, "on");
    const { again } = globalThis as unknown as { again(): Promise<void> };
    await again();
    await say();
    await own.close();
    process.exit(0);
  });
if (action === "apply" || action === "wait")
  await own.apply(name, "if new").catch(() => {});
if (action === "off-while-building") {
  const building = own.apply(name, "on");
  await own.allOff();
  await say();
  writeFileSync(`${dataDir}/go`, "");
  await building;
}
if (action === "call") {
  const [method, ...args] = JSON.parse(name) as ["install", string];
  const result = await own[method](...args).catch((error: Error) => ({
    refused: error.message,
  }));
  const now = await title("built in", { id: "a", message: "" });
  await say({ result, title: now });
}
await say();
if (action === "apply-and-die") {
  await own.apply(name, "on");
  process.kill(process.pid, "SIGKILL");
}
if (action === "title") void title("start", { id: "a", message: "" });
if (action === "toggle")
  for (let on = false; ; on = !on)
    await Promise.all([own.turn(name, on), own.turn("notes", on)]);
if (action === "throw")
  setTimeout(() => {
    throw new TypeError("Recurse's own");
  });
if (action === "untraced")
  setTimeout(() => {
    throw "no code named";
  });
if (action === "reject")
  setTimeout(async () => {
    await null;
    throw new TypeError("Recurse's own");
  });
if (["list", "apply", "call", "off-while-building"].includes(action)) {
  await own.close();
  process.exit(0);
}
