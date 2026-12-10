// Kill processes carrying a shell launch id: descendants that left their
// command's group (setsid), which the daemon's group kill misses. Reads the
// local process table; a remote environment runs it on its side. A sweep returns
// the pids not proven gone.
import {
  HAS_PROCESS_TABLE,
  PROC,
  procIds,
  procText,
} from "../../../utils/process_table.ts";

/** Every shell descendant inherits its bash call's launch id. */
export const LAUNCH_ENV = "RECURSE_SHELL_LAUNCH";

export type LaunchSweep = (launches: ReadonlySet<string>) => Promise<number[]>;

/** A live process's start time, from its stat line. */
async function startOf(pid: number): Promise<string | undefined> {
  try {
    const raw = await procText(pid, "stat");
    const fields = raw.slice(raw.lastIndexOf(")") + 2).split(" ");
    return fields[0] === "Z" ? undefined : fields[19];
  } catch {
    return undefined;
  }
}

export const sweepLocalLaunches: LaunchSweep = async (launches) => {
  if (launches.size === 0 || !HAS_PROCESS_TABLE) return [];
  // Invariant: Never kill this server or its ancestors; a server started from
  // an agent's shell (self-deploy) carries that call's launch id.
  const ancestors = new Set<number>();
  for (let pid = process.pid; pid > 0 && !ancestors.has(pid); ) {
    ancestors.add(pid);
    const raw = await procText(pid, "stat").catch(() => "");
    pid = Number(raw.slice(raw.lastIndexOf(")") + 2).split(" ")[1]) || 0;
  }
  const marked: { pid: number; start: string }[] = [];
  for (const name of await procIds()) {
    if (!/^\d+$/.test(name)) continue;
    // Invariant: Read stat/environ/stat to prove the marker belongs to this
    // process, not a reused pid.
    const pid = Number(name);
    if (ancestors.has(pid)) continue;
    const start = await startOf(pid);
    if (!start) continue;
    const environ = await procText(name, "environ", PROC, "latin1").catch(
      () => "",
    );
    const launch = environ
      .split("\0")
      .find((item) => item.startsWith(`${LAUNCH_ENV}=`));
    if (!launch || !launches.has(launch.slice(LAUNCH_ENV.length + 1))) continue;
    if ((await startOf(pid)) === start) marked.push({ pid, start });
  }
  for (const { pid, start } of marked) {
    if ((await startOf(pid)) !== start) continue;
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
  const pending: number[] = [];
  const deadline = Date.now() + 1000;
  for (const { pid, start } of marked) {
    while ((await startOf(pid)) === start && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 25));
    if ((await startOf(pid)) === start) pending.push(pid);
  }
  return pending;
};
