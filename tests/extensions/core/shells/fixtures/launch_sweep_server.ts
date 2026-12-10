/**
 * A "server" started from an agent's shell: it carries the launch id, starts a
 * setsid child that carries it too, sweeps that launch, and prints the result.
 */
import { spawn } from "node:child_process";
import {
  LAUNCH_ENV,
  sweepLocalLaunches,
} from "../../../../../src/extensions/core/shells/launch_sweep.ts";

const child = spawn("setsid", ["sleep", "60"], { stdio: "ignore" });
const pending = await sweepLocalLaunches(new Set([process.env[LAUNCH_ENV]!]));
console.log(JSON.stringify({ child: child.pid, pending }));
process.exit(0);
