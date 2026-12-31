// The command sandbox and the folders an agent can ask to write in.
import type { PluginServer } from "recurse/plugin";
import { inFolders } from "recurse/permissions";
import { requestFolders } from "./contract";
import { nonoSandbox, prepareSandbox, sweepSandbox } from "./nono";

export default ({
  wrap,
  signal,
  beforeEnable,
  waitUntil,
  instanceDir,
}: PluginServer) => {
  beforeEnable((signal) => prepareSandbox(instanceDir, signal));
  signal.addEventListener("abort", () => waitUntil(sweepSandbox(instanceDir)), {
    once: true,
  });
  wrap("command.sandbox", () => nonoSandbox);
  wrap(requestFolders, () => (agent) => async (folders) => {
    const host = agent.permissions!();
    const outside: string[] = [];
    for (const path of folders) {
      const folder = await host.destination(path);
      if (/\p{Cc}/u.test(folder)) throw new Error(`unusual path: ${path}`);
      if (!(await inFolders([...(await host.writable()), ...outside], folder)))
        outside.push(folder);
    }
    return outside;
  });
};
