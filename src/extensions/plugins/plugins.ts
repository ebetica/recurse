// The built-in plugins. plugin.json describes one for Settings → Plugins;
// server.ts gives agents its tools and prompt text, as one of the user's own does.
// An extension named `recurse-<plugin>` is that plugin's. Switches cover the whole instance
// and are read at each model request, so running conversations follow them.
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { apiRoute } from "../../shared/api";
import { compile, type Router } from "../../web/router";

type Policy = NonNullable<Parameters<Router["api"]>[2]> & {
  owner?: string;
  reader?: boolean;
  comment?: boolean;
  limit?: number;
  tool?: boolean;
  unlisted?: boolean;
};
type Entry = Policy & {
  name: string;
  method: string;
  path: string;
  pattern: RegExp;
};
const addresses = new Map<string, Entry>();
export const pluginAddresses: ReadonlyMap<string, Entry> = addresses;
interface Plugin {
  name: string;
  title: string;
  description: string;
  icon: string;
  /** Whether it is on until the user chooses. */
  default: boolean;
  legacySwitch?: string;
  reviewer?: boolean;
  order?: number;
  dir?: string;
  error?: string;
}

export const sources = new Map<string, Plugin>();
const internalFolders = new Set(["own", "shared"]);
const folders = (await readdir(import.meta.dir, { withFileTypes: true }))
  .filter((entry) => entry.isDirectory() && !internalFolders.has(entry.name))
  .map((entry) => entry.name)
  .sort();
for (const folder of folders) {
  const dir = join(import.meta.dir, folder);
  const file = join(dir, "addresses.ts");
  let routes: [string, Policy][] = [];
  try {
    if (await Bun.file(file).exists())
      routes = Object.entries((await import(file)).addresses);
    const plugin = JSON.parse(
      await readFile(join(dir, "plugin.json"), "utf8"),
    ) as Plugin;
    if (plugin.name !== folder)
      throw new Error("The name in plugin.json must match the folder.");
    sources.set(folder, { ...plugin, dir });
  } catch (error) {
    sources.set(folder, {
      name: folder,
      title: folder,
      description: "",
      icon: "plugin",
      default: false,
      error: String(error),
    });
  }
  for (const [key, policy] of routes) {
    const { method, path } = apiRoute(key);
    const { pattern } = compile(path);
    for (const previous of addresses.values())
      if (
        previous.method === method &&
        previous.pattern.source === pattern.source
      )
        throw new Error(`${folder} and ${previous.name} both declare ${key}`);
    addresses.set(key, { ...policy, name: folder, method, path, pattern });
  }
}

/** Every plugin, in the order Settings lists them. */
export function byOrder(
  a: { name: string; order?: number },
  b: { name: string; order?: number },
) {
  return (
    (a.order ?? 1000) - (b.order ?? 1000) ||
    (a.order === undefined || b.order === undefined
      ? Number(a.order === undefined) - Number(b.order === undefined)
      : a.name.localeCompare(b.name))
  );
}
export const pluginOffMessage = (title: string) =>
  `${title} is off. Turn it on first.`;
export const nameTaken = (name: string) =>
  name === "shared" || sources.has(name)
    ? `Recurse already uses “${name}”; choose another name for your plugin.`
    : undefined;

/** `switches` holds the user's choices (Config.pluginSwitches). */
export function pluginOn(
  name: string,
  switches: Record<string, unknown>,
): boolean {
  const chosen = switches[name];
  return typeof chosen === "boolean"
    ? chosen
    : (sources.get(name)?.default ?? false);
}

/** Whether agents get the extension: all do, except a switched-off plugin's. */
export function extensionOn(
  extension: string,
  switches: Record<string, unknown>,
): boolean {
  const plugin =
    extension.startsWith("recurse-") &&
    sources.get(extension.slice("recurse-".length));
  return !plugin || pluginOn(plugin.name, switches);
}
