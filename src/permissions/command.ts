// Limits an agent's command to what the agent may do, and says so when the
// command looks refused. Beyond its folders a command may write in package caches
// and the Git data of repositories the agent works in.
import { mkdir, readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { gitText } from "../git";
import { inFolders } from "./folders";
import type { PermissionSet } from "./sets";
import type { Points } from "../shared/extension_points/points";

/** Package caches below the home folder, and the program that makes each. */
const CACHES: Readonly<Record<string, string>> = {
  ".cache": "sh",
  ".npm": "npm",
  ".bun/install/cache": "bun",
  ".cargo/registry": "cargo",
  ".cargo/git": "cargo",
  "go/pkg/mod": "go",
  ...(process.platform === "darwin"
    ? { "Library/Caches": "sh", "Library/pnpm": "pnpm" }
    : { ".local/share/pnpm": "pnpm" }),
};

/** The caches in `home`; the sandbox can only allow folders that exist. */
const caches = (home: string, env: Record<string, string>) =>
  Promise.all(
    Object.entries(CACHES).map(async ([cache, program]) => {
      const folder = join(home, cache);
      if (Bun.which(program, { PATH: env.PATH }))
        await mkdir(folder, { recursive: true }).catch(() => undefined);
      return folder;
    }),
  );

/** The Git data of the repositories that have a checkout in `worktrees`. */
async function worktreeGit(worktrees: string): Promise<string[]> {
  const names = await readdir(worktrees).catch(() => []);
  const found = await Promise.all(
    names.map(async (name) => {
      const checkout = join(worktrees, name);
      const text = await readFile(join(checkout, ".git"), "utf8").catch(
        () => "",
      );
      const own = /^gitdir: (.+)$/m.exec(text)?.[1];
      return own ? [dirname(dirname(resolve(checkout, own)))] : [];
    }),
  );
  return [...new Set(found.flat())];
}

const LIMIT_HINT =
  " If the task needs more, ask the user with extend_permissions.";

export async function limitCommand(
  sandbox: Points["command.sandbox"],
  {
    allowed,
    folders,
    worktrees,
    canAsk,
    ...command
  }: {
    allowed: PermissionSet;
    /** The agent's own folders and the ones it was allowed. */
    folders: string[];
    worktrees: string;
    canAsk: boolean;
    dataDir: string;
    scratch: string;
    cwd: string;
    env: Record<string, string>;
    signal: AbortSignal | undefined;
  },
) {
  const { cwd, env, signal } = command;
  const { websites, memory, processes, cores } = allowed;
  const home = env.HOME || homedir();
  const git = (await inFolders(folders, cwd))
    ? await gitText(
        env,
        ["rev-parse", "--path-format=absolute", "--git-common-dir"],
        cwd,
        65_536,
        10,
      )
    : null;
  const sandboxed = await sandbox({
    ...command,
    websites,
    memory,
    processes,
    cores,
    folders: [
      ...folders,
      ...(git?.code === 0 && git.text ? [git.text.trimEnd()] : []),
      ...(await worktreeGit(worktrees)),
      // Files the agent publishes.
      ...(env.RECURSE_COLLECTION_DIR ? [env.RECURSE_COLLECTION_DIR] : []),
      ...(env.XDG_CACHE_HOME ? [env.XDG_CACHE_HOME] : []),
      ...(await caches(home, env)),
    ],
  }).catch((error: Error) => {
    if (signal?.aborted) throw error;
    throw new Error(
      `The command didn't run: the user limited what commands may do, and the sandbox that does it can't start. ${error.message.replace(/\.?$/, ".")} Tell the user.`,
    );
  });
  const texts = {
    folders: `If this is a refused write: your commands may only write in ${[...new Set(folders)].join(", ")}, package caches and the Git data of your repositories.`,
    websites: `If this is a refused connection: your commands may open ${websites?.length ? `only ${websites.join(", ")}` : "no websites"}. Commands must use the proxy in HTTPS_PROXY, also for servers on this computer; plain ssh, scp and rsync can't.`,
    processes: `A command of yours may have at most ${processes} processes and threads at once.`,
  };
  return {
    ...sandboxed,
    refusal(output: string): string | undefined {
      const limits = sandboxed.refusal(output);
      const more = limits.some((limit) => limit !== "processes");
      return limits.length
        ? `${limits.map((limit) => texts[limit]).join(" ")}${more && canAsk ? LIMIT_HINT : ""}`
        : undefined;
    },
  };
}
