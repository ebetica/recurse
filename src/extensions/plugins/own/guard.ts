// Catches a blocked server (watch.worker.ts) and errors from a plugin's timers
// and unawaited promises. The watcher runs while server plugin code is loaded.
// The listeners stay until exit once one was: a plugin that is
// off may ignore its stop signal and still throw.

import { resolve } from "node:path";

const RECURSE = `${resolve(import.meta.dir, "../../../..")}/`;
/** A frame in a build: <data>/plugin_builds/<name>/<build>/<part>.js. */
const BUILT = /\/plugin_builds\/([a-z][a-z0-9-]*)\/([0-9a-f]+)\/server\.js:/;

export class PluginGuard {
  /** [the running plugin's number or 0, heartbeats answered, call changes]. */
  private readonly running = new Int32Array(new SharedArrayBuffer(12));
  private names: string[] = [];
  private worker?: Worker;
  private listening = false;

  constructor(
    private readonly options: {
      /** Where the watcher leaves the plugin that blocked the server. */
      blockedFile: string;
      limitMs: number;
      debugging: boolean;
      /** An error from a plugin's code that no call was waiting for. */
      thrown(plugin: string, build: string, error: unknown): void;
      /** The server is ending on an error that names no code, with one loaded. */
      ending(error: unknown): void;
    },
  ) {}

  watch(plugins: string[]): void {
    this.names = plugins;
    if (!plugins.length) {
      this.worker?.terminate();
      this.worker = undefined;
      return;
    }
    if (this.worker) return this.worker.postMessage(plugins);
    this.worker = new Worker(
      new URL("./watch.worker.ts", import.meta.url).href,
    );
    this.worker.onmessage = () => Atomics.add(this.running, 1, 1);
    this.worker.postMessage({
      running: this.running.buffer,
      limitMs: this.options.limitMs,
      file: this.options.blockedFile,
      plugins,
      debugging: this.options.debugging,
    });
    if (this.listening) return;
    this.listening = true;
    process.on("uncaughtExceptionMonitor", this.exception);
    process.on("unhandledRejection", this.rejection);
  }

  /** Run `plugin`'s code, or with null Recurse's own code that it called. */
  during<T>(plugin: string | null, run: () => T): T {
    const number = plugin === null ? 0 : this.names.indexOf(plugin) + 1;
    const before = Atomics.exchange(this.running, 0, number);
    Atomics.add(this.running, 2, 1);
    try {
      return run();
    } finally {
      Atomics.add(this.running, 2, 1);
      Atomics.store(this.running, 0, before);
    }
  }

  private readonly exception = (error: unknown, origin: string): void => {
    // Invariant: any other error ends the server as it does without plugins. A
    // listener for uncaughtException would stop that, so only a plugin's adds one.
    if (origin !== "uncaughtException") return;
    const from = this.source(error);
    if (from)
      process.once("uncaughtException", () =>
        this.options.thrown(...from, error),
      );
  };

  private readonly rejection = (error: unknown): void => {
    const from = this.source(error);
    if (from) return this.options.thrown(...from, error);
    process.off("unhandledRejection", this.rejection);
    void Promise.reject(error);
  };

  /** Whose code threw `error`: the innermost frame outside packages. Without a
   * plugin's or Recurse's, a plugin may have caused it: say so at the next start. */
  private source(error: unknown): [plugin: string, build: string] | undefined {
    // Reading error.stack would change how Bun prints a rejection later.
    const frame = Bun.inspect(error)
      .split("\n")
      .map((line) => line.trim())
      .find(
        (line) =>
          /^at (.*\()?\//.test(line) && !line.includes("/node_modules/"),
      );
    const [, plugin, build] = (frame && BUILT.exec(frame)) || [];
    if (plugin && build) return [plugin, build];
    if (this.worker && !frame?.includes(RECURSE)) this.options.ending(error);
    return undefined;
  }
}
