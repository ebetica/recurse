/**
 * bun kill_child.ts DATA_DIR: sends "hello" to a Durable conversation whose
 * model never answers, prints "running" once the run is committed, and
 * waits to be killed.
 */
import { rejects } from "node:assert/strict";
import { basename, join } from "node:path";
const step = process.argv[3];
const readError = step === "archive stat error" || step === "clear read error";
const retry = step === "rotation write retry" || readError;
let retired = false;
let failed = false;
const stop = (step: string) => {
  if (step === process.argv[3]) {
    console.log(step);
    process.kill(process.pid, "SIGKILL");
  }
};

if (process.argv[3]) {
  const fs: typeof import("node:fs/promises") = require("node:fs/promises");
  const { mkdir, rename } = fs;
  if (readError) {
    const archive = step === "archive stat error";
    const path = archive
      ? /\/agent-archive\/c1\.clear-[a-f0-9]+$/
      : /\/clear\.json$/;
    let injected = false;
    const failOnce = {
      async apply(target, that, args) {
        if (failed && !injected && path.test(String(args[0]))) {
          injected = true;
          throw Object.assign(new Error("disk read failed"), { code: "EIO" });
        }
        return Reflect.apply(target, that, args);
      },
    } satisfies ProxyHandler<typeof fs.stat | typeof fs.readFile>;
    if (archive) fs.stat = new Proxy<typeof fs.stat>(fs.stat, failOnce);
    else fs.readFile = new Proxy<typeof fs.readFile>(fs.readFile, failOnce);
  }
  fs.mkdir = new Proxy(mkdir, {
    async apply(target, that, args) {
      const result = await Reflect.apply(target, that, args);
      if (String(args[0]).includes("/agent-archive/c1.clear-"))
        stop("directory");
      if (args[0] === join(process.argv[2]!, "agent-archive")) stop("metadata");
      return result;
    },
  });
  fs.rename = async (from, to) => {
    if (retry && retired && !failed && String(to).endsWith("/clear.json"))
      throw new Error("no space left");
    try {
      await rename(from, to);
    } finally {
      if (String(to).includes("/agent-archive/c1.clear-"))
        stop(basename(String(to)));
    }
  };
}
const { fauxHost, held, until } = await import("./host.ts");
const { fauxAssistantMessage } = await import("@earendil-works/pi-ai");
const { faux, host, records, work } = fauxHost(process.argv[2]!);
if (process.argv[3]) {
  const old = held(fauxAssistantMessage("old answer"));
  faux.setResponses([old.step]);
  await host.send("c1", "old input", "r1");
  await old.started;
  await host.clear("c1");
  await host.send("c1", "second", "r2");
  await host.send("c1", "third", "r3");
  const keep = host.archive.keep.bind(host.archive);
  host.archive.keep = async (...args) => {
    stop("closed");
    const result = await keep(...args);
    stop("indexed");
    return result;
  };
  const retire = host.keepStore.bind(host);
  host.keepStore = async (...args) => {
    const result = await retire(...args);
    retired = true;
    stop("retired");
    return result;
  };
  host.deps.cwdChanged = () => stop("rotated");
  let submissions = 0;
  host.deps.deliverNotes = async () => async () => {
    if (failed) stop("rotation write retry");
    stop("submitted-" + ++submissions);
  };
  host.deps.log = (event) => {
    if (event === "durable_clear_failed") failed = true;
    if (event === "durable_open") throw new Error("missed crash step");
  };
  old.release();
  if (retry) {
    await until(() => failed);
    if (readError) {
      await host.close();
      const next = fauxHost(process.argv[2]!).host;
      await rejects(next.open("c1"), { code: "EIO" });
      next.deps.deliverNotes = async () => async () => stop(step);
      await next.open("c1");
    } else await host.open("c1");
  }
  await until(() => !host.pendingActions("c1").length);
  throw new Error("did not reach " + process.argv[3]);
}
for (const cid of ["idle1", "idle2", "idle3"]) {
  records[cid] = { id: cid, backend: "durable", workdir: work };
  faux.setResponses([fauxAssistantMessage(`settled ${cid}`)]);
  await host.send(cid, `hello ${cid}`, `op:operator::${cid}`);
  await until(() => host.runningCount() === 0);
}
faux.setResponses([() => new Promise(() => {})]);
await host.send("c1", "hello", "op:operator::k1");
while (host.runningCount() !== 1) await Bun.sleep(10);
console.log("running");
await new Promise(() => {});
