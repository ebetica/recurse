// `bun build.cli.ts <plugin folder> <out>`: install what bun.lock
// lists, bundle server.ts and web.ts, copy the skills, and load what runs
// in the server once, so that code which can't load fails here and not there.
import { cp, mkdir, readdir, stat } from "node:fs/promises";
import { describeContracts } from "./contracts";
import { bundle } from "../../../plugin_bundle";
import { join, relative } from "node:path";

const [source, out] = process.argv.slice(2) as [string, string];
const present = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  );
const fail = (text: string): never => {
  console.error(text);
  process.exit(1);
};

await mkdir(out, { recursive: true });
if (await present(join(source, "bun.lock"))) {
  const install = [
    "env",
    "BUN_CONFIG_HTTP_IDLE_TIMEOUT=60",
    process.execPath,
    "install",
    "--frozen-lockfile",
    "--ignore-scripts",
    "--production",
  ];
  const child = Bun.spawn(install, {
    cwd: source,
    stdout: "ignore",
    stderr: "pipe",
  });
  const said = await new Response(child.stderr).text();
  if (await child.exited) fail(`Its packages can't be installed: ${said}`);
}
const needsDefault = (part: string) =>
  `${part}.ts must export a function as its default.`;
let server = false;
const contracts = new Set<string>();
const contract = join(source, "contract.ts");
if (await present(contract)) contracts.add(contract);
let parts = 0;
const files = await readdir(source);
const assets: unknown =
  (await Bun.file(join(source, "plugin.json")).json()).files ?? [];
if (!Array.isArray(assets)) throw new Error("files must list plugin files.");
for (const name of assets) {
  if (!files.includes(name) || /\.js$|^(contracts|plugin)\.json$/.test(name))
    fail(`Not a plugin file: ${name}`);
  await cp(join(source, name), join(out, name));
}
const workers = files
  .filter((name) => name.endsWith(".worker.ts"))
  .map((name) => name.slice(0, -3));
for (const part of ["server", "web", ...workers]) {
  const page = part === "web";
  const entry = join(source, `${part}.ts`);
  if (!(await present(entry))) continue;
  parts++;
  // One file without a source map: a stack trace then names the build's folder,
  // and so the plugin (guard.ts), wherever its source is.
  const built = await bundle(entry, page, { out, contracts }).catch(
    (failure: { errors?: (BuildMessage | ResolveMessage)[] }) =>
      fail(
        failure.errors
          ?.map(({ message, position }) =>
            position
              ? `${relative(source, position.file)}:${position.line}:${position.column}: ${message}`
              : message,
          )
          .join("\n") || String(failure),
      ),
  );
  if (page) {
    const { exports } = new Bun.Transpiler().scan(
      await built.outputs[0]!.text(),
    );
    if (!exports.includes("default")) fail(needsDefault(part));
    continue;
  }
  if (part === "server") server = true;
}
const child = join(source, "child.ts");
if (await present(child)) {
  const built = await bundle(child, false);
  await Bun.write(join(out, "child.ts"), built.outputs[0]!);
}
if (await present(join(source, "skills"))) {
  parts++;
  await cp(join(source, "skills"), join(out, "skills"), { recursive: true });
}
if (await present(join(source, "page"))) {
  parts++;
  await cp(join(source, "page"), join(out, "page"), { recursive: true });
  // Pages report on, and give up, only plugins with a web.ts.
  if (!(await present(join(out, "web.js"))))
    await Bun.write(join(out, "web.js"), "export default () => {};");
}
if (!parts) fail("Nothing to load: add server.ts, web.ts, page/ or skills/.");
await cp(join(source, "plugin.json"), join(out, "plugin.json"));
if (server || contracts.size) {
  // Imports and the callbacks they start can block this thread until exit.
  new Worker(
    'data:text/javascript,setTimeout(() => process.kill(-process.pid, "SIGKILL"), 5000)',
  );
  if (contracts.size)
    await Bun.write(
      join(out, "contracts.json"),
      JSON.stringify(await describeContracts(contracts, out)),
    );
  if (server) {
    const loaded = (await import(join(out, "server.js")).catch((error) =>
      fail(`server.ts: ${String(error)}`),
    )) as { default?: unknown };
    if (typeof loaded.default !== "function") fail(needsDefault("server"));
  }
}
process.exit(0);
