// `bun page.cli.ts <work> <a build's page folder>...`: copy web/, put the plugins'
// files in place of Recurse's, which stay beside them as <name>.original.ts, check
// the types of the whole page and bundle it into <work>/out.
import * as fs from "node:fs/promises";
import { basename, join, resolve } from "node:path";

const [work, ...folders] = process.argv.slice(2) as [string, ...string[]];
const ROOT = resolve(import.meta.dir, "../../../..");
const WEB = join(ROOT, "web");
const CHECKER = join(ROOT, "node_modules/.bin/tsgo");
const BUILDER = join(ROOT, "src/launcher/frontend_assets.ts");
const isFile = (path: string) => Bun.file(path).exists();
const fail = (text: string): never => {
  console.error(text);
  process.exit(1);
};
/** What one of the two writes when run in the copy; fails with that if it does. */
async function run(...command: string[]): Promise<string> {
  const child = Bun.spawn([process.execPath, ...command], {
    cwd: work,
    stderr: "inherit",
  });
  let said = await new Response(child.stdout).text();
  for (const [file, plugin] of replaced)
    said = said.replaceAll(`${file}(`, `${plugin}: ${file}(`);
  if (await child.exited) fail(said);
  return said;
}

/** Which plugin's file is in place of each of Recurse's. */
const replaced = new Map<string, string>();
/** If memory runs out, Linux ends this process and its children first. */
const FIRST = "1000";
await fs.writeFile("/proc/self/oom_score_adj", FIRST).catch(() => {});
if (!(await isFile(join(WEB, "app.ts"))) || !(await isFile(CHECKER)))
  fail(
    "This install has no page sources, so plugins can't replace parts of the page.",
  );
const filter = (path: string) => path !== join(WEB, "dist");
await fs.cp(WEB, join(work, "web"), { recursive: true, filter });
for (const name of ["src", "node_modules", "package.json", "tsconfig.json"])
  await fs.symlink(join(ROOT, name), join(work, name));

const check = {
  extends: "./tsconfig.json",
  compilerOptions: { noUnusedLocals: false, noUnusedParameters: false },
  include: [],
  files: ["web/app.ts", "web/types.ts"],
};
await fs.writeFile(join(work, "check.json"), JSON.stringify(check));
// Without files that only a worker or the server loads, as those aren't built.
const used = await run(CHECKER, "-p", "check.json", "--listFilesOnly");
for (const folder of folders) {
  const plugin = folder.split("/").at(-3)!;
  for (const path of await fs.readdir(folder, { recursive: true })) {
    if (/(^|\/)\./.test(path) || !(await isFile(join(folder, path)))) continue;
    const file = `web/${path}`;
    const target = join(work, file);
    if (replaced.has(file))
      fail(`${replaced.get(file)} and ${plugin} both replace ${file}.`);
    if (!used.includes(`/${basename(work)}/${file}\n`))
      fail(`${plugin}: there is no ${file} that a plugin can replace.`);
    await fs.rename(target, target.replace(/\.ts$/, ".original.ts"));
    await fs.copyFile(join(folder, path), target);
    replaced.set(file, plugin);
  }
}
await run(CHECKER, "-p", "check.json");
await run(BUILDER, "--page", "--out", "out");
