#!/usr/bin/env bun
/**
 * bun tests/dev/heavy_slot.ts COMMAND... runs at most 2 heavy commands at once
 * for a machine's agents; RECURSE_HEAVY_SLOT=held skips the wait.
 */
import {
  closeSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { flockExclusive, TreeLifecycleBusy } from "../../src/utils/flock";

/** Not $TMPDIR, which differs between agents. */
const DIR = `/tmp/recurse-heavy-${process.getuid?.() ?? 0}`;
const SLOTS = ["slot-1", "slot-2"];
const POLL_MS = 500;

/** Lock the file until its descriptor closes; null if a process holds it. */
async function lock(path: string, flags: "a" | "r"): Promise<number | null> {
  let fd: number;
  try {
    fd = openSync(path, flags, 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  try {
    await flockExclusive(fd, path, { timeoutMs: 0, log: () => {} });
    return fd;
  } catch (error) {
    closeSync(fd);
    if (error instanceof TreeLifecycleBusy) return null;
    throw error;
  }
}

const describe = (command: string) =>
  `agent ${process.env.RECURSE_AGENT_ID}, pid ${process.pid}, since ${new Date().toISOString().slice(11, 19)} UTC: ${command.slice(0, 200)}`;

/** The first command waiting ahead of `ticket`, dropping those whose process
 * is gone. */
async function ahead(dir: string, ticket: string): Promise<string | null> {
  for (const name of readdirSync(dir).sort()) {
    if (!name.endsWith(".wait") || name >= ticket) continue;
    const path = join(dir, name);
    const abandoned = await lock(path, "r");
    if (abandoned !== null) {
      rmSync(path, { force: true });
      closeSync(abandoned);
      continue;
    }
    try {
      return readFileSync(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return null;
}

/** Who holds each slot; null for a free one. */
async function holders(dir: string): Promise<(string | null)[]> {
  const found: (string | null)[] = [];
  for (const slot of SLOTS) {
    const free = await lock(join(dir, slot), "a");
    if (free !== null) closeSync(free);
    found.push(free === null ? readFileSync(join(dir, slot), "utf8") : null);
  }
  return found;
}

/** Wait for one of the slots, then hold it until this process ends. Children
 * started later need `env: process.env`, or they wait for a slot of their own. */
export async function heavySlot(command: string, dir = DIR): Promise<void> {
  if (
    !process.env.RECURSE_AGENT_ID ||
    process.env.RECURSE_HEAVY_SLOT === "held"
  )
    return;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const started = Date.now();
  const ticket = `${started}-${process.pid}.wait`;
  // Invariant: The ticket is locked before others can see and drop it.
  const hidden = join(dir, `${ticket}.new`);
  const waiting = await lock(hidden, "a");
  writeFileSync(hidden, describe(command));
  renameSync(hidden, join(dir, ticket));
  let shown = "";
  try {
    for (;;) {
      const next = await ahead(dir, ticket);
      if (next === null)
        for (const slot of SLOTS) {
          if ((await lock(join(dir, slot), "a")) === null) continue;
          writeFileSync(join(dir, slot), describe(command));
          process.env.RECURSE_HEAVY_SLOT = "held";
          if (shown)
            console.error(
              `heavy slot: waited ${Math.round((Date.now() - started) / 1000)}s`,
            );
          return;
        }
      const held = await holders(dir);
      const state = [
        ...held.map((holder) => `  running: ${holder ?? "(free)"}`),
        ...(next === null ? [] : [`  next in line: ${next}`]),
      ].join("\n");
      if (state !== shown && (next !== null || !held.includes(null))) {
        shown = state;
        console.error(
          `heavy slot: waiting; ${SLOTS.length} heavy commands run at once on this machine:\n${state}`,
        );
      }
      await Bun.sleep(POLL_MS);
    }
  } finally {
    rmSync(join(dir, ticket), { force: true });
    if (waiting !== null) closeSync(waiting);
  }
}

if (import.meta.main) {
  const command = process.argv.slice(2);
  if (!command.length || command[0] === "--help") {
    console.log("Usage: bun tests/dev/heavy_slot.ts COMMAND...");
    process.exit(command.length ? 0 : 2);
  }
  await heavySlot(command.join(" "));
  const child = Bun.spawn(command, {
    env: process.env,
    stdio: ["inherit", "inherit", "inherit"],
  });
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
    process.on(signal, () => child.kill(signal));
  const code = await child.exited;
  process.exit(code);
}
