// Find and kill processes carrying a shell launch id: descendants that left
// their command's group (setsid), which the daemon's group kill misses. Reads
// the local process table. A sweep returns the pids not proven gone.
import {
  HAS_PROCESS_TABLE,
  PROC,
  procIds,
  procText,
} from "../../../utils/process_table.ts";

/** Every shell descendant inherits its bash call's launch id. */
export const LAUNCH_ENV = "RECURSE_SHELL_LAUNCH";

export type Launched = {
  pid: number;
  /** Tells it from a later process with its pid. */
  start: string;
  ppid: number;
  pgid: number;
  name: string;
};

/** Undefined if `reading` fails with one of `codes`; others, like EMFILE, reject. */
const unless = <T>(codes: string[], reading: Promise<T>) =>
  reading.catch((error: NodeJS.ErrnoException) => {
    if (codes.includes(error.code ?? "")) return undefined;
    throw error;
  });
const GONE = ["ENOENT", "ESRCH"];
const UNREADABLE = [...GONE, "EPERM", "EACCES"];

async function read(pid: number): Promise<Launched | undefined> {
  const raw = await unless(GONE, procText(pid, "stat"));
  if (raw === undefined) return undefined;
  const end = raw.lastIndexOf(")");
  const fields = raw.slice(end + 2).split(" ");
  if (fields[0] === "Z" || !fields[19]) return undefined;
  return {
    pid,
    start: fields[19],
    ppid: Number(fields[1]),
    pgid: Number(fields[2]),
    name: raw.slice(raw.indexOf("(") + 1, end),
  };
}

export async function alive({ pid, start }: Launched): Promise<boolean> {
  return (await read(pid))?.start === start;
}

/** The launch id `pid` was started with. */
async function launchOf(pid: number): Promise<string | undefined> {
  const environ = await unless(
    UNREADABLE,
    procText(pid, "environ", PROC, "latin1"),
  );
  return environ
    ?.split("\0")
    .find((item) => item.startsWith(`${LAUNCH_ENV}=`))
    ?.slice(LAUNCH_ENV.length + 1);
}

/** `pid` and its ancestors. */
async function lineage(pid: number): Promise<Set<number>> {
  const pids = new Set<number>();
  while (pid > 0 && !pids.has(pid)) {
    pids.add(pid);
    pid = (await unless(UNREADABLE, read(pid)))?.ppid ?? 0;
  }
  return pids;
}

/** Processes carrying one of `launches` or in `command`'s group: never this
 * server, the command's wrapper or an ancestor of either. */
export async function findLaunched(
  launches: ReadonlySet<string>,
  command?: { pgid: number | undefined; wrapper: number },
): Promise<Launched[]> {
  if (!HAS_PROCESS_TABLE) return [];
  const spared = await lineage(process.pid);
  if (command)
    for (const pid of await lineage(command.wrapper)) spared.add(pid);
  // What the command started is no older than its wrapper.
  const since = Number(command && (await read(command.wrapper))?.start);
  // A process that ended meanwhile may have started one not listed yet.
  for (let tries = 3; ; tries--) {
    const found: Launched[] = [];
    const pids = (await procIds()).map(Number).filter((pid) => pid > 0);
    const listed = await Promise.all(
      pids.map((pid) => unless(UNREADABLE, read(pid))),
    );
    for (const candidate of listed) {
      if (!candidate || spared.has(candidate.pid)) continue;
      if (Number(candidate.start) < since) continue;
      const { pid } = candidate;
      if (!command || candidate.pgid !== command.pgid) {
        const launch = await launchOf(pid);
        if (!launch || !launches.has(launch)) continue;
        // Invariant: A server started from an agent's shell carries that call's
        // launch id, and so may what the server starts for itself.
        if (
          launch === (await launchOf(process.pid)) &&
          (await lineage(pid)).has(process.pid)
        )
          continue;
        // Invariant: The environment read was this process's, not that of a
        // later one with its pid.
        if (!(await alive(candidate))) continue;
      }
      found.push(candidate);
    }
    if (found.length > 0 || tries === 1 || !listed.includes(undefined))
      return found;
  }
}

export async function sweepLocalLaunches(
  launches: ReadonlySet<string>,
): Promise<number[]> {
  if (launches.size === 0) return [];
  const marked = await findLaunched(launches);
  for (const found of marked) {
    if (!(await alive(found))) continue;
    try {
      process.kill(found.pid, "SIGKILL");
    } catch {}
  }
  const pending: number[] = [];
  const deadline = Date.now() + 1000;
  for (const found of marked) {
    while ((await alive(found)) && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 25));
    if (await alive(found)) pending.push(found.pid);
  }
  return pending;
}
