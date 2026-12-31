import { on } from "node:events";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { stopPrivateServer } from "./private_server";

type Run = (command: "warm" | "find" | "burst") => Promise<void>;

export async function measureSearch(
  repo: string,
  timeoutMs: number,
  options: { source?: string; refreshMs?: string },
  measure: (pid: number, run: Run, deadline: AbortSignal) => Promise<void>,
) {
  let done = Promise.withResolvers<void>();
  const child = Bun.spawn(
    [
      process.execPath,
      import.meta.path,
      options.source ?? "",
      options.refreshMs ?? "",
    ],
    {
      cwd: repo,
      detached: true,
      stdout: "inherit",
      stderr: "inherit",
      ipc() {
        done.resolve();
      },
    },
  );
  const stopping = new AbortController();
  const deadline = stopping.signal;
  const stop = () => stopping.abort(new Error("search CPU driver interrupted"));
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  const timeout = setTimeout(
    () => stopping.abort(new Error("search CPU driver timed out")),
    timeoutMs,
  );
  const aborted = Promise.withResolvers<never>();
  const abort = () => aborted.reject(deadline.reason);
  deadline.addEventListener("abort", abort, { once: true });
  const run: Run = async (command) => {
    done = Promise.withResolvers<void>();
    child.send(command);
    await done.promise;
  };
  try {
    deadline.throwIfAborted();
    await Promise.race([
      done.promise.then(() => measure(child.pid, run, deadline)),
      child.exited.then((code) => {
        throw new Error(`search driver exited early (${code})`);
      }),
      aborted.promise,
    ]);
    child.disconnect();
    const code = await Promise.race([child.exited, aborted.promise]);
    if (code) throw new Error(`search driver exited (${code})`);
  } finally {
    clearTimeout(timeout);
    process.off("SIGTERM", stop);
    process.off("SIGINT", stop);
    deadline.removeEventListener("abort", abort);
    stopping.abort();
    await stopPrivateServer(child.pid, child.exited, 1000);
  }
}

if (import.meta.main) {
  const [source, refreshMs] = process.argv.slice(2);
  const module = source
    ? pathToFileURL(join(source, "src/extensions/plugins/search/fff_worker.ts"))
    : new URL(
        "../../src/extensions/plugins/search/fff_worker.ts",
        import.meta.url,
      );
  const { FffWorker } = (await import(
    module.href
  )) as typeof import("../../src/extensions/plugins/search/fff_worker");
  const worker = new FffWorker(process.env);
  const repo = process.cwd();
  const context = { cwd: repo } as ExtensionToolContext;
  let bundle: Awaited<ReturnType<typeof worker.open>>;
  const search = async (name: "find" | "grep") => {
    const pattern = name === "find" ? "module" : "idle_gate_value";
    const result = await bundle.definitions
      .find((tool) => tool.name === name)!
      .execute(name, { pattern }, undefined, undefined, context);
    if (result.isError || !JSON.stringify(result.content).includes(pattern))
      throw new Error(`search failed: ${JSON.stringify(result)}`);
  };
  const commands = on(process, "message");
  process.once("disconnect", () => void commands.return?.());
  try {
    process.send!("ready");
    for await (const [command] of commands) {
      switch (command) {
        case "warm":
          await worker.warm();
          bundle = await worker.open(
            repo,
            refreshMs ? { "fff-refresh-interval-ms": refreshMs } : {},
          );
          break;
        case "find":
          await search("find");
          break;
        case "burst":
          for (let i = 0; i < 30; i++) {
            await Bun.sleep(1100);
            await search(i % 2 ? "grep" : "find");
          }
          break;
        default:
          throw new Error(`unexpected command: ${command}`);
      }
      process.send!("done");
    }
  } finally {
    await worker.close();
    if (process.connected) process.disconnect?.();
  }
}
