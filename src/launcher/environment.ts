/** Server-safe subprocess environments shared by Settings and the launcher. */
import { isolatedSubprocessEnvironment } from "../local_roots";

/** The subprocess environment without the data-directory lock descriptor or the
 * launch id of an agent's shell that started the launcher. */
export function subprocessEnv(inheritDataLock = false): Record<string, string> {
  const env = isolatedSubprocessEnvironment(process.env);
  delete env.RECURSE_SHELL_LAUNCH;
  if (!inheritDataLock) delete env.RECURSE_DATA_DIR_LOCK_FD;
  return env;
}

/** Environment for checkout entrypoints (ensure-rtk.sh, src/local.ts). */
export function entrypointEnv(inheritDataLock = false): Record<string, string> {
  const env = subprocessEnv(inheritDataLock);
  if (!("RECURSE_ISOLATED_ROOT" in env)) delete env.RECURSE_CODE_HOME;
  return env;
}
