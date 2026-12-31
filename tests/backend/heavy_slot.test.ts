import { afterEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { retire } from "../../src/utils/trash";

const MODULE = join(import.meta.dir, "../dev/heavy_slot.ts");
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

// Feature: #4363 agents on one machine run at most two heavy commands at once.
test("a third heavy command names the holders, waits, and runs once a holder is killed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "heavy-slot-"));
  cleanups.push(() => retire(dir, join(tmpdir(), ".trash")));
  const start = (name: string, env: Record<string, string> = {}) => {
    const { RECURSE_HEAVY_SLOT: _, ...inherited } = process.env;
    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        `const { heavySlot } = await import(${JSON.stringify(MODULE)});
         await heavySlot(${JSON.stringify(name)}, ${JSON.stringify(dir)});
         console.log("running");
         setInterval(() => {}, 1000);`,
      ],
      {
        env: { ...inherited, RECURSE_AGENT_ID: `agent-${name}`, ...env },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    cleanups.push(async () => {
      child.kill("SIGKILL");
      await child.exited;
    });
    const until = async (
      stream: ReadableStream<Uint8Array>,
      expected: string,
    ) => {
      let text = "";
      const reader = stream.getReader();
      while (!text.includes(expected)) {
        const { done, value } = await reader.read();
        if (done) throw new Error(`ended before "${expected}": ${text}`);
        text += new TextDecoder().decode(value);
      }
      reader.releaseLock();
      return text;
    };
    return {
      child,
      running: () => until(child.stdout, "running"),
      says: (expected: string) => until(child.stderr, expected),
    };
  };

  const first = start("first");
  await first.running();
  const second = start("second");
  await second.running();
  const third = start("third");
  const waiting = await third.says("agent-second");
  expect(waiting).toContain("agent agent-first");

  const nested = start("nested", { RECURSE_HEAVY_SLOT: "held" });
  await nested.running();
  const developer = start("developer", { RECURSE_AGENT_ID: "" });
  await developer.running();

  first.child.kill("SIGKILL");
  await third.running();
  await third.says("waited");
});
