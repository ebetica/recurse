import { writeFile } from "node:fs/promises";
import { counters, delta, quiet } from "./hotpath_cpu";
import { measureSearch } from "./hotpath_driver";

const [repo, reportPath, refreshMs] = process.argv.slice(2);
if (!repo || !reportPath)
  throw new Error("Usage: hotpath_search_cpu.ts REPO REPORT [REFRESH_MS]");
await measureSearch(
  repo,
  120_000,
  { refreshMs },
  async (pid, run, deadline) => {
    await run("warm");
    await quiet(deadline, "search driver", pid);
    const coldBefore = await counters(pid);
    await run("find");
    await quiet(deadline, "search driver", pid);
    const cold = delta(coldBefore, await counters(pid));
    const burstBefore = await counters(pid);
    await run("burst");
    await quiet(deadline, "search driver", pid);
    const burst = delta(burstBefore, await counters(pid));
    const burstAllowance = 8 * cold.ticks + 50;
    const report = {
      singleTicks: cold.ticks,
      burstTicks: burst.ticks,
      burstAllowance,
      cold,
      burst,
    };
    await writeFile(reportPath, JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report));
    if (burst.ticks > burstAllowance) throw new Error("search CPU gate failed");
  },
);
