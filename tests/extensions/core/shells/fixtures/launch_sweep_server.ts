/**
 * A "server" started from an agent's shell: it carries the launch id, starts a
 * child, leaves a setsid orphan, both carrying the id too, sweeps that launch,
 * and prints the result.
 */
import { existsSync } from "node:fs";
import {
  LAUNCH_ENV,
  sweepLocalLaunches,
} from "../../../../../src/extensions/core/shells/launch_sweep.ts";

const launches = new Set([process.env[LAUNCH_ENV]!]);
const child = Bun.spawn(["sleep", "60"]);
const shell = Bun.spawn([
  "sh",
  "-c",
  "setsid sleep 60 >/dev/null 2>&1 & echo $!",
]);
const orphan = Number(await new Response(shell.stdout).text());
await shell.exited;
const pending = await sweepLocalLaunches(launches);
const spared = existsSync(`/proc/${child.pid}`);
child.kill();
console.log(JSON.stringify({ orphan, spared, pending }));
process.exit(0);
