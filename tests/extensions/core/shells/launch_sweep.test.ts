import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { LAUNCH_ENV } from "../../../../src/extensions/core/shells/launch_sweep.ts";

// Feature: #3903 the launch sweep spares the server that runs it
test("a sweep run by a server carrying the launch id kills its setsid child but not the server or its parent shell", async () => {
  const fixture = join(import.meta.dir, "fixtures", "launch_sweep_server.ts");
  const proc = Bun.spawn(
    ["sh", "-c", `"${process.execPath}" "${fixture}"; echo parent-alive`],
    {
      stdout: "pipe",
      env: { ...process.env, [LAUNCH_ENV]: `test-${process.pid}` },
    },
  );
  const stdout = await new Response(proc.stdout).text();
  const status = await proc.exited;
  const [report, parent] = stdout.trim().split("\n");
  const { orphan, spared, pending } = JSON.parse(report!) as {
    orphan: number;
    spared: boolean;
    pending: number[];
  };
  expect(pending).toEqual([]);
  expect(existsSync(`/proc/${orphan}`)).toBe(false);
  expect(spared).toBe(true);
  expect(parent).toBe("parent-alive");
  expect(status).toBe(0);
});
