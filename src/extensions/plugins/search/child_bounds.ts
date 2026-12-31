// CPU bounds and usage reports for the search child. FFF sizes its native pools
// from CPU affinity (scan pool half, search pool all), so on Linux the child
// applies the cgroup quota and four-CPU cap before loading FFF. Usage is read
// asynchronously; platforms without it report only the pid and scan.
import { readFile } from "node:fs/promises";
import { arch, pid, platform } from "node:process";
import { dlopen, FFIType } from "bun:ffi";
import { lastScan } from "@ff-labs/pi-fff/src/file-picker.ts";
import { usableCpus } from "./usable_cpus.ts";

/** At most two scan and four search threads. */
export const MAX_SEARCH_CPUS = 4;
/** A busy child reports at most this often. */
const USAGE_INTERVAL_MS = 60_000;
/** CPU time per interval above which the child counts as busy. */
const BUSY_CPU_MS = 1_000;
const MASK_BYTES = 128;

/** Keep at most the usable CPU count and MAX_SEARCH_CPUS, offset by pid so
 * children on one host spread out. Returns the CPU count kept, or undefined
 * when the platform or libc offers no affinity call. */
export async function limitCpus(): Promise<number | undefined> {
  if (platform !== "linux") return undefined;
  const call = {
    args: [FFIType.i32, FFIType.u64, FFIType.ptr],
    returns: FFIType.i32,
  } as const;
  let libc;
  for (const name of ["libc.so.6", `libc.musl-${arch}.so.1`]) {
    try {
      libc = dlopen(name, {
        sched_getaffinity: call,
        sched_setaffinity: call,
      }).symbols;
      break;
    } catch {}
  }
  if (!libc) return undefined;
  const mask = new Uint8Array(MASK_BYTES);
  if (libc.sched_getaffinity(0, MASK_BYTES, mask) !== 0) return undefined;
  const allowed: number[] = [];
  for (let cpu = 0; cpu < MASK_BYTES * 8; cpu++)
    if (mask[cpu >> 3]! & (1 << (cpu & 7))) allowed.push(cpu);
  const limit = Math.min(MAX_SEARCH_CPUS, await usableCpus());
  if (allowed.length <= limit) return allowed.length;
  const kept = new Uint8Array(MASK_BYTES);
  for (let i = 0; i < limit; i++) {
    const cpu = allowed[(pid + i) % allowed.length]!;
    kept[cpu >> 3]! |= 1 << (cpu & 7);
  }
  if (libc.sched_setaffinity(0, MASK_BYTES, kept) !== 0) return allowed.length;
  return limit;
}

export type Usage = {
  pid: number;
  cpu_ms?: number;
  rss_bytes?: number;
  threads?: number;
  read_bytes?: number;
  indexed_files: number;
  scan_ms: number;
  cpus?: number;
};

const proc = (file: string) =>
  readFile(`/proc/self/${file}`, "utf8").catch(() => "");
const field = (text: string, pattern: RegExp) => {
  const match = text.match(pattern);
  return match ? Number(match[1]) : undefined;
};

async function usage(cpus: number | undefined): Promise<Usage> {
  const [stat, status, io] = await Promise.all(
    ["stat", "status", "io"].map(proc),
  );
  // utime and stime, in clock ticks of 10 ms on Linux.
  const ticks = stat.split(") ")[1]?.split(" ");
  const cpuMs = ticks && (Number(ticks[11]) + Number(ticks[12])) * 10;
  const rssKb = field(status, /^VmRSS:\s+(\d+)/m);
  const threads = field(status, /^Threads:\s+(\d+)/m);
  const readBytes = field(io, /^rchar:\s+(\d+)/m);
  return {
    pid,
    ...(cpuMs === undefined || isNaN(cpuMs) ? {} : { cpu_ms: cpuMs }),
    ...(rssKb === undefined ? {} : { rss_bytes: rssKb * 1024 }),
    ...(threads === undefined ? {} : { threads }),
    ...(readBytes === undefined ? {} : { read_bytes: readBytes }),
    indexed_files: lastScan.files,
    scan_ms: lastScan.ms,
    ...(cpus === undefined ? {} : { cpus }),
  };
}

/** Report once now, then once per interval while the child used CPU
 * (Linux only: elsewhere CPU time is unknown, so only the first report). */
export function reportUsage(
  cpus: number | undefined,
  send: (u: Usage) => void,
) {
  let lastCpuMs = -Infinity;
  const sample = async () => {
    const current = await usage(cpus);
    const cpuMs = current.cpu_ms ?? 0;
    if (cpuMs - lastCpuMs < BUSY_CPU_MS) return;
    lastCpuMs = cpuMs;
    send(current);
  };
  void sample();
  setInterval(() => void sample(), USAGE_INTERVAL_MS).unref();
}
