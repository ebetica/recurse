// Bound CPU-sized pools by both process affinity and the tightest visible Linux
// cgroup quota. A fractional CPU still needs a worker; missing files impose no cap.
import { readFile } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { dirname, join, posix } from "node:path";

const read = (path: string) => readFile(path, "utf8").catch(() => "");

export async function usableCpus({
  root = "/sys/fs/cgroup",
  membership = "/proc/self/cgroup",
} = {}): Promise<number> {
  let count = availableParallelism();
  const groups = await read(membership);
  if (!groups) return count;
  const mounts = (await read(join(dirname(membership), "mountinfo"))).split(
    "\n",
  );
  for (const line of groups.split("\n")) {
    const match = line.match(/^\d+:([^:]*):(\/.*)$/);
    if (!match) continue;
    const controllers = match[1]!;
    if (controllers && !controllers.split(",").includes("cpu")) continue;
    // A container can mount only its subtree while /proc still names the host path.
    const path = match[2]!;
    let mount = controllers ? join(root, "cpu") : root;
    let prefix: string | undefined;
    for (const row of mounts) {
      if (!row.includes(controllers ? " - cgroup " : " - cgroup2 ")) continue;
      const fields = row.split(" ");
      if (controllers && !fields.at(-1)?.split(",").includes("cpu")) continue;
      const [, , , base, target] = fields;
      if (!base || !target || (prefix && base.length >= prefix.length))
        continue;
      if (base !== "/" && path !== base && !path.startsWith(`${base}/`))
        continue;
      mount = target;
      prefix = base;
    }
    const relative =
      prefix && prefix !== "/" ? path.slice(prefix.length) || "/" : path;
    for (
      let group = posix.normalize(relative);
      ;
      group = posix.dirname(group)
    ) {
      const dir = join(mount, group);
      const [quota, period] = controllers
        ? await Promise.all([
            read(join(dir, "cpu.cfs_quota_us")),
            read(join(dir, "cpu.cfs_period_us")),
          ])
        : (await read(join(dir, "cpu.max"))).trim().split(/\s+/);
      const cpus = Math.ceil(Number(quota) / Number(period));
      if (cpus > 0) count = Math.min(count, cpus);
      if (group === "/") break;
    }
  }
  return count;
}
