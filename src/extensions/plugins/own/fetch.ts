// Get a plugin's files from Git, and tell whether they were changed since. Git
// uses the sign-in it already has here, and runs none of the repository's code.
import { readFile, stat } from "node:fs/promises";
import { CREDENTIAL_HELPER, gitEnv, gitText } from "../../../git";

type Env = Readonly<Record<string, string | undefined>>;

const ADDRESS =
  /^(https?:\/\/[^/@]+\/|(ssh|file):\/\/(?![^/]*:[^/]*@)|\w[\w.-]*@\w[\w.-]*:)\S+$/i;
// Reap the detached group even if the server is killed.
const WATCH_PARENT =
  '(while kill -0 "$0"; do sleep 1; done; kill -9 0) & exec "$@"';

/** Run `command`, end what it started, and throw what it wrote if it failed. */
export async function runChild(
  command: string[],
  log: string,
  signal: AbortSignal,
  env?: Env,
  watchProgress = false,
): Promise<void> {
  signal.throwIfAborted();
  const child = Bun.spawn(
    ["sh", "-c", WATCH_PARENT, String(process.pid), ...command],
    {
      env,
      stdout: "ignore",
      // A file: a pipe stays open as long as what the plugin's code started.
      stderr: Bun.file(log),
      detached: true,
      killSignal: "SIGKILL",
      signal,
    },
  );
  // Git has no low-speed setting for SSH. Watch its transfer progress instead.
  let stalled = false;
  const timer = watchProgress
    ? setInterval(async () => {
        const info = await stat(log).catch(() => null);
        if (
          info &&
          Date.now() - info.mtimeMs >= 60_000 &&
          child.exitCode === null
        ) {
          stalled = true;
          child.kill("SIGKILL");
        }
      }, 1000)
    : undefined;
  const code = await child.exited;
  clearInterval(timer);
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {} // It left nothing running.
  signal.throwIfAborted();
  if (stalled) throw new Error("No download progress for a minute.");
  if (code === 0) return;
  const errors = (await readFile(log, "utf8")).trim();
  throw new Error(errors.slice(-2000) || "The process stopped unexpectedly.");
}

export const isFolder = (from: string): boolean => from.startsWith("/");

/** Copy the newest version at a Git address into `folder`, a new one. */
export async function download(
  from: string,
  folder: string,
  signal: AbortSignal,
  server: Env,
): Promise<void> {
  if (!ADDRESS.test(from))
    throw new Error(
      "Enter a Git address without a sign-in, such as https://github.com/name/plugin, or a folder's full path.",
    );
  const env = {
    ...gitEnv(server),
    GIT_TERMINAL_PROMPT: "0",
    GIT_HTTP_LOW_SPEED_LIMIT: "1",
    GIT_HTTP_LOW_SPEED_TIME: "60",
  };
  // Only GitHub gets its token: this address may be anyone's.
  const signIn = `credential.https://github.com.helper=${CREDENTIAL_HELPER}`;
  const ssh = !/^(?:https?|file):/i.test(from);
  const clone = [
    "clone",
    ssh ? "--progress" : "--quiet",
    "--depth",
    "1",
    "--",
    from,
    folder,
  ];
  await runChild(
    ["git", "-c", signIn, ...clone],
    `${folder}.log`,
    signal,
    env,
    ssh,
  ).catch((error: Error) => {
    // The address can hold a password, and this is saved, logged and listed.
    const said = error.message.replaceAll(from, "its address");
    throw new Error(`Git couldn't copy it: ${said}`);
  });
}

/** Whether `folder` is at the commit that `next` is at, or at one made after. */
export async function hasNewest(folder: string, next: string, env: Env) {
  const newest = (await git(next, env, "rev-parse", "HEAD"))!.trim();
  const has = ["merge-base", "--is-ancestor", newest, "HEAD"];
  return (await git(folder, env, ...has)) !== null;
}

/** What replacing `folder` would lose of what was changed in it, or null. */
export async function changesIn(folder: string, env: Env) {
  if (!(await stat(folder).catch(() => null))) return null;
  // Building installs its packages; everything else that isn't Git's counts.
  const status = ["status", "--porcelain", "--ignored", "--", "."];
  const files = await git(folder, env, ...status, ":!node_modules");
  if (files) return files.trimEnd().replace(/^.{3}/gm, "").replace(/\n/g, ", ");
  // Commits that aren't from the address, on any branch or in the stash.
  const own = ["rev-list", "--max-count=1", "--all", "--not", "--remotes"];
  return (await git(folder, env, ...own)) === "" ? null : "its Git history";
}

async function git(folder: string, env: Env, ...args: string[]) {
  // Without --git-dir, Git would look in the folders above for a repository.
  const command = ["--git-dir=.git", ...args];
  const said = await gitText(env, command, folder, 1_000_000, 10);
  return said.code === 0 ? said.text : null;
}
