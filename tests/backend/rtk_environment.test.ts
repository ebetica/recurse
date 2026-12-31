import { expect, test } from "bun:test";
import { join } from "node:path";

// Regression: #4579 Bash on another environment ran the server's pinned RTK.
test("only local bash uses the server's pinned RTK", async () => {
  const child = Bun.spawn(
    [
      process.execPath,
      join(import.meta.dir, "fixtures/durable_host/rtk_environment.ts"),
    ],
    { stdout: "pipe", stderr: "inherit" },
  );
  const output = await new Response(child.stdout).text();
  expect(await child.exited).toBe(0);
  const { current, dataDir, results } = JSON.parse(output) as {
    current: string;
    dataDir: string;
    results: string[];
  };
  expect(current).toBe("box");
  expect(results.map((result) => result.includes("pinned"))).toEqual([
    false,
    false,
    true,
    false,
  ]);
  expect(results[0]).toContain(dataDir);
  expect(results[1]).toContain(dataDir);
  expect(results[3]).toContain(
    "Tool call blocked: Environment missing isn't set up on this Recurse",
  );
});
