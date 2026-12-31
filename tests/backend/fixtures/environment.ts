// Exercise the shipped server plugin, including when a faux host reopens a pairing.
import { join } from "node:path";
import { copyFile } from "node:fs/promises";
import { retire, sweepTrash } from "../../../src/utils";
import type { DurableHost } from "../../../src/agents/durable/host";
import {
  EnvironmentClient,
  type ConfiguredEnvironments,
} from "../../../src/extensions/plugins/environments";
import { startEnvironment as start } from "../../../src/extensions/plugins/environments/serve";
import { until } from "./durable_host/host";

export const startEnvironment = (
  options: Omit<
    Parameters<typeof start>[0],
    "retire" | "sweepTrash" | "env"
  > & { env?: NodeJS.ProcessEnv },
) => start({ env: process.env, ...options, retire, sweepTrash });

export async function serverIdentity(host: DurableHost): Promise<string> {
  return (await Bun.file(join(host.deps.piAgentDir, "machines.json")).json())
    .server_id;
}
export function machineClient(host: DurableHost, label: string) {
  const connection = host.places.place(label)?.connection("_home");
  if (
    !connection ||
    !("transport" in connection) ||
    !(connection.transport instanceof EnvironmentClient)
  )
    throw new Error("Missing machine: " + label);
  return connection.transport;
}

export async function connectMachines(
  host: DurableHost,
  source: ConfiguredEnvironments,
) {
  const labels = source.places();
  source.close();
  const path = join(host.deps.piAgentDir, "machines.json");
  if (path !== source.path) await copyFile(source.path, path);
  await host.agentPlugins();
  await until(
    () => labels.every((label) => host.places.place(label)?.state().connected),
    30000,
  );
}
