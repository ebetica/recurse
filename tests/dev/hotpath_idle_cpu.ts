import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { counters, delta, quiet } from "./hotpath_cpu";
import { measureSearch } from "./hotpath_driver";

const [repoInput, reportInput, sourceInput] = process.argv.slice(2);
if (!repoInput || !reportInput)
  throw new Error("Usage: hotpath_idle_cpu.ts REPO REPORT [SOURCE_CHECKOUT]");
const repo = resolve(repoInput);
const reportPath = resolve(reportInput);
const source = sourceInput ? resolve(sourceInput) : undefined;
const ALLOWANCE = 120;

await measureSearch(repo, 90_000, { source }, async (pid, run, deadline) => {
  const startupBefore = await counters(pid);
  await run("warm");
  await run("find");
  const startupQuiet = await quiet(deadline, "idle startup", pid);
  const startup = delta(startupBefore, await counters(pid));
  const before = await counters(pid);
  const end = Date.now() + 15_000;
  let churn = 0;
  while (Date.now() < end) {
    deadline.throwIfAborted();
    await writeFile(
      join(repo, "src", `idle_churn_${churn++}.ts`),
      "export const churn = true;\n",
    );
    await writeFile(join(repo, ".gitignore"), `absent-idle-${churn}\n`);
    await Bun.sleep(50);
  }
  const settled = await quiet(deadline, "idle post-churn", pid);
  const idle = delta(before, await counters(pid));
  const report = {
    allowance: ALLOWANCE,
    startup,
    startupQuiet,
    idle,
    settled,
  };
  await writeFile(reportPath, JSON.stringify(report, null, 2));
  if (idle.ticks > ALLOWANCE)
    throw new Error(`idle CPU gate failed: ${idle.ticks} > ${ALLOWANCE}`);
  console.log(`PASS isolated idle CPU: ${JSON.stringify(report)}`);
});
