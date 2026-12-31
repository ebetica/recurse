// Build the Bash spawn arguments and environment for one shell command.
import { dirname, isAbsolute, join, resolve } from "node:path";
import {
  HOOK_ENVIRONMENT_KEY,
  takeCheckedEnvironment,
} from "../checked_environment/index.ts";

const OPEN_DESCRIPTORS =
  process.platform === "linux" ? "/proc/self/fd" : "/dev/fd";
// Publish ownership call id; never inherited when a shell has no call id.
export const TOOL_CALL_ID_ENV = "RECURSE_TOOL_CALL_ID";
const TOOL_CALL_ID = /^[\x21-\x7e]{1,256}$/;
/** Holds checked `export` lines, whose values must not stand on a command line. */
const EXPORTS_ENV = "RECURSE_CHECKED_EXPORTS";

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

export function trustedEnvironmentFile(
  file: string | undefined,
  tempDir: string | undefined,
): string | undefined {
  if (!file || !tempDir || !isAbsolute(file) || !isAbsolute(tempDir))
    return undefined;
  return resolve(file) === file &&
    resolve(tempDir) === tempDir &&
    dirname(file) === tempDir &&
    file === join(tempDir, "env.sh")
    ? file
    : undefined;
}

export function bashLaunch(
  command: string,
  env: NodeJS.ProcessEnv,
  fallbackFile: string | undefined,
  toolCallId: string | undefined,
  args: (command: string, env: NodeJS.ProcessEnv) => string[],
) {
  // Invariant: Strip runner-owned descriptor names; undeclared fds would be
  // stale capabilities in tools and descendant processes.
  for (const name of Object.keys(env)) {
    if (/^RECURSE_.*_FD$/.test(name)) delete env[name];
  }
  delete env[TOOL_CALL_ID_ENV];
  if (toolCallId && TOOL_CALL_ID.test(toolCallId))
    env[TOOL_CALL_ID_ENV] = toolCallId;
  const environmentFile =
    trustedEnvironmentFile(
      env.RECURSE_AGENT_ENV_FILE,
      env.RECURSE_AGENT_TMPDIR,
    ) ?? fallbackFile;
  const checked = environmentFile
    ? takeCheckedEnvironment(environmentFile, toolCallId)
    : undefined;
  // Invariant: Run only the hook lines safety review kept for this call; a
  // call checked with none gets none. env.sh follows, so the agent's wins.
  const hooks = takeCheckedEnvironment(HOOK_ENVIRONMENT_KEY, toolCallId);
  const exports = [hooks, checked].filter(Boolean).join("\n");
  if (exports) env[EXPORTS_ENV] = exports;
  return args(
    [
      `for _recurse_fd_path in ${OPEN_DESCRIPTORS}/*; do`,
      "  _recurse_fd=${_recurse_fd_path##*/}",
      '  case $_recurse_fd in 0|1|2) ;; *) eval "exec ${_recurse_fd}>&-" 2>/dev/null || : ;; esac',
      "done",
      "unset _recurse_fd _recurse_fd_path",
      ...(exports ? [`eval "$${EXPORTS_ENV}"; unset ${EXPORTS_ENV}`] : []),
      // Invariant: Source only private per-agent scratch. This isolates
      // siblings, not this agent's own same-uid reviewed Bash injection.
      ...(checked === undefined && environmentFile
        ? [
            `if [ -r ${shellQuote(environmentFile)} ]; then . ${shellQuote(environmentFile)}; fi`,
          ]
        : []),
      command,
    ].join("\n"),
    env,
  );
}
