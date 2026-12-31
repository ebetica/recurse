// The plugins' folders, their builds, and what each saves, on disk. Nothing here
// knows which plugins are on or running.
import { randomBytes } from "node:crypto";
import { mkdir, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { linkPackages } from "../../../plugin_bundle";
import { retire } from "../../../utils";
import { nameTaken } from "../index";
import { download, runChild } from "./fetch";
import { text } from "./state";

/** In the plugins folder, while a download is there. */
export const DOWNLOAD = ".new-";
export function checkName(name: string) {
  const error = nameTaken(name);
  if (error) throw new Error(error);
}

export class PluginFiles {
  /** Where plugins are written, installed and downloaded to. */
  readonly source: string;
  readonly builds: string;

  constructor(
    private readonly options: {
      dataDir: string;
      trashDir: string;
      /** Git gets it, for its sign-ins. */
      env: Readonly<Record<string, string | undefined>>;
      /** Ends downloads and builds. */
      signal: AbortSignal;
    },
  ) {
    this.source = join(options.dataDir, "plugins");
    this.builds = join(options.dataDir, "plugin_builds");
  }

  file(name: string): string {
    return join(this.builds, name);
  }

  folder(name: string): string {
    return join(this.source, name);
  }

  retire(path: string): void {
    retire(path, this.options.trashDir);
  }

  async build(name: string, folder: string): Promise<string> {
    const about = await this.about(folder);
    checkName(String(about.name));
    if (about.name !== name)
      throw new Error(
        `plugin.json calls it "${String(about.name)}", but its folder is "${name}".`,
      );
    // A new folder each time: an import never sees an earlier build's module.
    const build = randomBytes(6).toString("hex");
    const out = this.file(`${name}/${build}`);
    await linkPackages(this.builds);
    await mkdir(this.file(name), { recursive: true });
    const cli = join(import.meta.dir, "build.cli.ts");
    await runChild(
      [process.execPath, cli, folder, out],
      `${out}.log`,
      this.options.signal,
    );
    return build;
  }

  /** Retire builds but `keep`; agents may still read the last one's skills. */
  async prune(name: string, keep: (string | undefined)[]) {
    for (const build of await readdir(this.file(name)))
      if (!keep.includes(build)) this.retire(this.file(`${name}/${build}`));
  }

  dataDir(name: string): string {
    return join(this.options.dataDir, "plugin_data", name);
  }

  /** Give `use` a copy of what is at `from`, for it to move or leave. Without
   * one, do what is `instead`, and throw why. */
  async downloaded<T>(
    from: string,
    instead: (() => Promise<unknown>) | null,
    use: (folder: string) => T,
  ) {
    const id = `${DOWNLOAD}${randomBytes(6).toString("hex")}`;
    const folder = join(this.source, id);
    try {
      const { signal } = this.options;
      await download(from, folder, signal, this.options.env).catch(
        async (error: Error) => {
          const also = await instead?.().then(() => "", text);
          throw also ? new Error(`${error.message}\n${also}`) : error;
        },
      );
      return await use(folder);
    } finally {
      this.retire(folder);
      this.retire(`${folder}.log`);
    }
  }

  async about(folder: string): Promise<Record<string, unknown>> {
    const path = join(folder, "plugin.json");
    return JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
  }
}
