// A saved build must remember its imports even if it runs only in the browser,
// or the first call to use() is still in the future.
import { unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { bundle } from "../../../plugin_bundle";

export type Shapes = Record<string, Record<string, string>>;
export function compatible(expected: Shapes[string], offered?: Shapes[string]) {
  return Object.entries(expected).every(
    ([key, shape]) => offered?.[key] === shape,
  );
}
export function checkProvided(
  name: string,
  shapes: Shapes,
  methods?: Record<string, unknown>,
) {
  for (const [key, shape] of Object.entries(shapes[name] ?? {})) {
    if (key === "settings" || key === `part:${shape}`) continue;
    const call = key.slice(key.indexOf(":") + 1);
    const method = call.slice(name.length + 1);
    if (
      !call.startsWith(name + ".") ||
      JSON.stringify(methods?.[method]) !== shape
    )
      throw new Error(`Missing or incompatible function ${call}`);
  }
}
/** Source servers aren't bundled. Follow local imports, including re-exports. */
export async function sourceContracts(dir: string) {
  const scanner = new Bun.Transpiler({ loader: "ts" });
  const pending = new Set<string>(),
    contracts = new Set<string>();
  for (const entry of ["web.ts", "server.ts", "contract.ts"]) {
    const path = join(dir, entry);
    if (await Bun.file(path).exists()) pending.add(path);
  }
  for (const path of pending) {
    if (basename(path) === "contract.ts") contracts.add(path);
    for (const entry of scanner.scanImports(await Bun.file(path).text())) {
      if (!entry.path.startsWith(".")) continue;
      const file = await Bun.resolve(entry.path, dirname(path));
      if (file.endsWith(".ts")) pending.add(file);
    }
  }
  return describeContracts(contracts);
}
export async function describeContracts(files: Set<string>, out?: string) {
  const shapes: Shapes = {};
  for (const file of files) {
    const manifest = Bun.file(join(dirname(file), "plugin.json"));
    const owner = (await manifest.exists())
      ? ((await manifest.json()) as { name: string }).name
      : basename(dirname(file));
    const definitions: Record<string, string> = {};
    const entry = out ? join(out, `.contract-${crypto.randomUUID()}.js`) : file;
    if (out) await Bun.write(entry, (await bundle(file, false)).outputs[0]!);
    const exports = (await import(entry).finally(() =>
      out ? unlink(entry) : undefined,
    )) as Record<string, { name?: string; methods?: Record<string, unknown> }>;
    if (exports.settings)
      definitions.settings = JSON.stringify(exports.settings);
    for (const [key, value] of Object.entries(exports)) {
      // Exported helpers have a function name, but are not parts.
      if (!value || typeof value !== "object" || typeof value.name !== "string")
        continue;
      if (value.methods) {
        for (const [method, schema] of Object.entries(value.methods))
          definitions[`${key}:${value.name}.${method}`] =
            JSON.stringify(schema);
      } else definitions[`part:${value.name}`] = value.name;
    }
    shapes[owner] = definitions;
  }
  return shapes;
}
