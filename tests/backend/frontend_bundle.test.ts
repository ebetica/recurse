import { afterAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { bundleFrontend } from "../../src/launcher/frontend_assets";

const dirs: string[] = [];
afterAll(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

async function chunks(dir: string): Promise<string[]> {
  return (await readdir(dir)).filter((name) => /-[a-z0-9]{8}\.js$/.test(name));
}

test("keeps the previous build's chunks and prunes older ones with their source maps", async () => {
  const codeDir = await mkdtemp(join(tmpdir(), "frontend-bundle-"));
  dirs.push(codeDir);
  await mkdir(join(codeDir, "web"));
  const dist = join(codeDir, "web", "dist");
  await mkdir(dist);
  await writeFile(join(dist, "vendor-abcdefgh.css"), "asset");
  await writeFile(join(dist, "notebook.js"), "asset");
  await writeFile(
    join(codeDir, "web", "app.ts"),
    'import("./lazy").then((m) => console.log(m.value));',
  );
  const builds: string[][] = [];
  for (const value of ["first", "second", "third"]) {
    await writeFile(
      join(codeDir, "web", "lazy.ts"),
      `export const value = "${value}";`,
    );
    await bundleFrontend(codeDir, dist, ["web/app.ts"], true);
    builds.push(await chunks(dist));
  }
  const [first, second, third] = builds as [string[], string[], string[]];
  expect(first).toHaveLength(1);
  expect(second).toContain(first[0]!);
  expect(second).toHaveLength(2);
  expect(third).not.toContain(first[0]!);
  expect(third).toHaveLength(2);
  const maps = (await readdir(dist)).filter((name) => name.endsWith(".js.map"));
  expect(maps.sort()).toEqual(
    ["app.js.map", ...third.map((name) => `${name}.map`)].sort(),
  );
  expect(await readdir(dist)).toEqual(
    expect.arrayContaining(["app.js", "notebook.js", "vendor-abcdefgh.css"]),
  );
});
