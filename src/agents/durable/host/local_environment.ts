// Agent file tools reach files through a pi-env daemon, a child of the server:
// one lazy connection per open Harness, closed with it. The daemon exits with
// its stdin, and its binary is this install's package copy, never PATH. On a
// remote environment they use the agent's tunnel connection there instead.
import {
  Connection,
  localDaemon,
  RemoteExecutionEnv,
} from "@earendil-works/pi-env";
import { asConnection, type EnvironmentClient } from "../../../environments";

/** The file namespace of the local environment. */
const LOCAL_ID = "pi-env:local";

export function localEnvironment(onLog: (text: string) => void): Connection {
  return new Connection({ command: [localDaemon()], onLog });
}

export function localFiles(
  connection: Connection,
  cwd: string,
  shellEnv: Record<string, string>,
): RemoteExecutionEnv {
  return new RemoteExecutionEnv({ connection, id: LOCAL_ID, cwd, shellEnv });
}

/** The agent's files on remote environment `label`, in `cwd` or else its folder there. */
export async function remoteFiles(
  connection: ReturnType<EnvironmentClient["connection"]>,
  label: string,
  cwd: string | undefined,
  shellEnv: Record<string, string>,
): Promise<RemoteExecutionEnv> {
  const piEnv = asConnection(connection);
  return new RemoteExecutionEnv({
    connection: piEnv,
    id: `pi-env:machine:${label}`,
    cwd: cwd ?? (await piEnv.info()).cwd,
    shellEnv,
  });
}
