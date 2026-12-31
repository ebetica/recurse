// Recurse's page with the files of plugins' page/ folders in place of its own, in
// plugin_builds/_page/<id>/. The id is made from the plugins' builds and Recurse's
// version, so a page that isn't there wasn't built yet, or the files don't fit.
import { createHash } from "node:crypto";
import { mkdir, readdir, rename } from "node:fs/promises";
import { join } from "node:path";
import { runChild } from "./fetch";

/** `plugins` has their builds as <name>/<build>; `version` is of Recurse's own page. */
export class ChangedPage {
  private readonly folder: string;

  constructor(
    private readonly plugins: string,
    private readonly version: () => Promise<string>,
    private readonly retire: (path: string) => void,
    private readonly signal: AbortSignal,
  ) {
    this.folder = join(plugins, "_page");
  }

  /** The id for these builds, if their page is there. */
  async current(builds: readonly string[]): Promise<string | null> {
    const id = builds.length ? await this.id(builds) : null;
    return id && (await this.built()).includes(id) ? id : null;
  }

  /** Build it for `builds` if it isn't there. Keep that of the `running` ones:
   * open tabs still load parts of it. */
  async build(builds: readonly string[], running = builds): Promise<void> {
    if (!builds.length || (await this.current(builds))) return;
    const work = join(this.folder, "new");
    for (const left of [work, `${work}.log`]) this.retire(left);
    await mkdir(work, { recursive: true });
    const cli = join(import.meta.dir, "page.cli.ts");
    const folders = builds.map((each) => join(this.plugins, each, "page"));
    const command = [process.execPath, cli, work, ...folders];
    await runChild(command, `${work}.log`, this.signal);
    const [id, kept] = [await this.id(builds), await this.current(running)];
    await rename(join(work, "out"), join(this.folder, id));
    for (const old of await this.built())
      if (old !== id && old !== kept) this.retire(join(this.folder, old));
  }

  script(id: string, file: string): string | null {
    const named = /^\w+\/[\w.-]+\.js$/.test(`${id}/${file}`);
    return named ? join(this.folder, id, file) : null;
  }

  private built(): Promise<string[]> {
    return readdir(this.folder).catch(() => []);
  }

  private async id(builds: readonly string[]): Promise<string> {
    const parts = [await this.version(), ...[...builds].sort()].join("\n");
    return createHash("sha256").update(parts).digest("hex").slice(0, 20);
  }
}
