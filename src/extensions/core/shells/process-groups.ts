// Process identity and group liveness for owned shell groups: start-time and
// boot tokens, /proc group snapshots, verified group signals. A missing or
// mismatched identity never authorizes a signal.

import {
  HAS_PROCESS_TABLE,
  bootIdText,
  PROC,
  procEntry,
  procIds,
  procText,
  procTextSync,
} from "../../../utils/process_table.ts";

interface OwnedGroup {
  pid: number | undefined;
  pgid: number | undefined;
  identity: string | undefined;
  bootId?: string | undefined;
}

let cachedBootId: string | undefined;
let bootIdReady: Promise<void> | undefined;

/** Prepare the immutable boot token once, before any child is spawned. */
export function prepareBootId(): Promise<void> {
  return (bootIdReady ??= bootIdText().then(
    (text) => {
      const raw = text.trim();
      if (/^[0-9a-f-]{8,64}$/i.test(raw)) cachedBootId = raw.toLowerCase();
    },
    () => {},
  ));
}

/** Cached boot token; unavailable tokens refuse boot-tagged signals. */
export function getBootId(): string | undefined {
  return cachedBootId;
}

// Read stat field 22 (Linux start jiffies, macOS unique process id) for
// PID-reuse protection. Absent without a process table or on read failure;
// detached ownership handoff fails closed.
export function procStartTime(pid: number): string | undefined {
  if (!HAS_PROCESS_TABLE) return undefined;
  try {
    const stat = procTextSync(pid, "stat");
    // Spec: comm can contain spaces/parens; split at the LAST ')'. Field 22 is
    // index 19 after it.
    const rparen = stat.lastIndexOf(")");
    if (rparen < 0) return undefined;
    const after = stat
      .slice(rparen + 1)
      .trim()
      .split(/\s+/);
    const starttime = after[19];
    return starttime && /^\d+$/.test(starttime) ? starttime : undefined;
  } catch {
    return undefined;
  }
}

// Veto signals on mismatched leader start time or boot id. A missing leader can
// pass only with the caller's owned-group membership proof covering surviving
// descendants.
export function verifySignalIdentity(shell: {
  pid: number | undefined;
  pgid: number | undefined;
  identity: string | undefined;
  bootId?: string | undefined;
}): boolean {
  if (shell.pgid === undefined || shell.pid !== shell.pgid) return false;
  if (typeof shell.bootId === "string" && shell.bootId) {
    const boot = getBootId();
    if (boot === undefined || boot !== shell.bootId.toLowerCase()) return false;
  }
  if (shell.identity !== undefined && HAS_PROCESS_TABLE) {
    let current: string | undefined;
    try {
      current = procStartTime(shell.pgid);
    } catch {
      current = undefined;
    }
    if (current !== undefined && current !== shell.identity) return false;
  }
  return true;
}

interface ProcGroupStat {
  pid: number;
  pgrp: number;
  sid: number;
  state: string;
  start: string;
}

/** Parse the /proc stat fields that group snapshots need. */
function parseGroupStat(pid: number, raw: string): ProcGroupStat | undefined {
  const end = raw.lastIndexOf(")");
  const fields = raw
    .slice(end + 1)
    .trim()
    .split(/\s+/);
  if (end < 0 || fields.length < 20) return undefined;
  return {
    pid,
    state: fields[0],
    pgrp: Number(fields[2]),
    sid: Number(fields[3]),
    start: fields[19],
  };
}

interface GroupSnapshot {
  members: number;
  leaderStart?: string;
}

/** One /proc traversal shared by every leader-exited shell in this registry. */
function addGroupStat(
  groups: Map<number, GroupSnapshot>,
  stat: ProcGroupStat | undefined,
): void {
  if (!stat || stat.state === "Z" || stat.pgrp <= 1 || stat.sid !== stat.pgrp)
    return;
  const group = groups.get(stat.pgrp) ?? { members: 0 };
  group.members++;
  if (stat.pid === stat.pgrp) group.leaderStart = stat.start;
  groups.set(stat.pgrp, group);
}

// Invariant: Async and batched so a scan never blocks the event loop. A
// verified scan returns an empty map, like an unreadable table, when any entry
// that still exists cannot be parsed; otherwise unreadable entries are skipped.
export async function processGroupSnapshotAsync({
  verified = false,
}: { verified?: boolean } = {}): Promise<Map<number, GroupSnapshot>> {
  const groups = new Map<number, GroupSnapshot>();
  if (!HAS_PROCESS_TABLE) return groups;
  let names: string[];
  try {
    names = await procIds();
  } catch {
    return groups;
  }
  let unreadable = false;
  for (let start = 0; start < names.length && !unreadable; start += 64) {
    const stats = await Promise.all(
      names.slice(start, start + 64).map(async (name) => {
        if (!/^\d+$/.test(name)) return undefined;
        const pid = Number(name);
        let stat: ProcGroupStat | undefined;
        try {
          stat = parseGroupStat(pid, await procText(name, "stat"));
        } catch {}
        if (!stat && verified && (await procEntryPresent(pid)))
          unreadable = true;
        return stat;
      }),
    );
    for (const stat of stats) addGroupStat(groups, stat);
  }
  return unreadable ? new Map() : groups;
}

/** Whether a /proc entry may exist; only ENOENT proves it gone. */
async function procEntryPresent(pid: number): Promise<boolean> {
  try {
    await procEntry(PROC, pid);
    return true;
  } catch (error) {
    return (error as { code?: string }).code !== "ENOENT";
  }
}

/** Unknown liveness retains teardown ownership; only ESRCH proves absence. */
export function processGroupExists(shell: OwnedGroup): boolean {
  const pgid = shell.pgid;
  if (pgid === undefined || pgid <= 1 || shell.pid !== pgid) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code !== "ESRCH";
  }
}

export function ownedGroupHasMembers(
  shell: OwnedGroup,
  groups: Map<number, GroupSnapshot>,
): boolean {
  const pgid = shell.pgid;
  if (pgid === undefined || pgid <= 1 || shell.pid !== pgid) return false;
  const group = groups.get(pgid);
  if (!group || group.members === 0) return false;
  return !group.leaderStart || group.leaderStart === shell.identity;
}

// Note: there is no per-shell kill API. The agent stops a shell itself with
// its normal bash using the pgid we surface in every message
// (`kill -- -<pgid>`). The registry only kills groups collectively on an
// explicit stop or shutdown so nothing is orphaned when pi goes away.
export function signalGroup(shell: OwnedGroup, sig: NodeJS.Signals): void {
  const pgid = shell.pgid;
  if (
    pgid === undefined ||
    !Number.isSafeInteger(pgid) ||
    pgid <= 1 ||
    shell.pid !== pgid
  )
    return;
  // Invariant: Never signal reused numeric groups; owned-group proof covers
  // exited leaders.
  if (!verifySignalIdentity(shell)) return;
  try {
    process.kill(-pgid, sig);
  } catch {
    // Invariant: Never fall back to a potentially recycled leader PID.
  }
}
