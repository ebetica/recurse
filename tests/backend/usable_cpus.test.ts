import { expect, test } from "bun:test";
import { mkdtemp, writeFile, mkdir } from "node:fs/promises";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { usableCpus } from "../../src/extensions/plugins/search/usable_cpus";
import { retire } from "../../src/utils/trash";

// Regression: #4113 search and test pools ignored CPU quotas below host affinity.
test("CPU pools respect the tightest visible cgroup quota", async () => {
  const root = await mkdtemp(join(tmpdir(), "cpu-quota-"));
  try {
    const membership = join(root, "cgroup");
    const count = () => usableCpus({ root, membership });
    const affinity = availableParallelism();
    expect(await count()).toBe(affinity);
    await writeFile(membership, "0::/pod/worker\n");
    const leaf = join(root, "pod/worker");
    await mkdir(leaf, { recursive: true });
    expect(await count()).toBe(affinity);
    await writeFile(join(leaf, "cpu.max"), "max 100000\n");
    expect(await count()).toBe(affinity);
    await writeFile(join(leaf, "cpu.max"), "150000 100000\n");
    expect(await count()).toBe(Math.min(2, affinity));
    await writeFile(join(root, "pod/cpu.max"), "50000 100000\n");
    expect(await count()).toBe(1);
    await writeFile(membership, "2:cpuacct,cpu:/pod/worker\n");
    await writeFile(
      join(root, "mountinfo"),
      `25 24 0:10 /other ${root}/other rw - cgroup none rw,cpu,cpuacct\n` +
        `26 25 0:10 /pod ${root}/cpu,cpuacct rw - cgroup none rw,cpu,cpuacct\n`,
    );
    const cpu = join(root, "cpu,cpuacct/worker");
    await mkdir(cpu, { recursive: true });
    await writeFile(join(cpu, "cpu.cfs_period_us"), "100000\n");
    await writeFile(join(cpu, "cpu.cfs_quota_us"), "-1\n");
    expect(await count()).toBe(affinity);
    await writeFile(join(cpu, "cpu.cfs_quota_us"), "100000\n");
    expect(await count()).toBe(1);
  } finally {
    retire(root, join(tmpdir(), ".trash"));
  }
});
