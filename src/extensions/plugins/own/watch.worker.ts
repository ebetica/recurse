// Count missed heartbeats, not elapsed time: the watcher can be suspended too.
// Give the server longer if no one plugin call accounts for the whole delay.
import { rm, writeFile } from "node:fs/promises";

declare const self: Worker;

self.onmessage = ({ data }: MessageEvent) => {
  const { running, limitMs, file, debugging, plugins } = data as {
    running: SharedArrayBuffer;
    limitMs: number;
    file: string;
    debugging: boolean;
    plugins: string[];
  };
  const state = new Int32Array(running);
  let names = plugins;
  self.onmessage = ({ data }: MessageEvent) => {
    names = data as string[];
  };
  if (debugging) return;
  let answered = -1;
  let missed = 0;
  let call = 0;
  let sameCall = 0;
  let writing = false;
  const checks = 20;
  const interval = limitMs / checks;
  let last = performance.now();
  setInterval(async () => {
    if (writing) return;
    const now = Atomics.load(state, 1);
    const current = Atomics.load(state, 2);
    const resumed = performance.now() - last > 2 * interval;
    last = performance.now();
    if (resumed || now !== answered) {
      answered = now;
      call = current;
      missed = sameCall = 0;
      self.postMessage(null);
      return;
    }
    sameCall = current === call ? sameCall + 1 : 0;
    call = current;
    const plugin =
      sameCall >= checks ? names[Atomics.load(state, 0) - 1] : undefined;
    if (++missed < checks * 3 && !plugin) return;
    writing = true;
    const ms = plugin ? limitMs : limitMs * 3;
    await writeFile(
      file,
      JSON.stringify({ plugin, plugins: names, ms, at: Date.now() }),
    );
    if (
      Atomics.load(state, 1) === now &&
      (!plugin || Atomics.load(state, 2) === current)
    )
      process.kill(process.pid, "SIGKILL");
    else await rm(file);
    writing = false;
  }, interval);
};
