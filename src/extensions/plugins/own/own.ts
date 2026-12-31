// Source plugins and saved user builds share one running set. An update
// replaces the running version only after the new one can start.
import { randomBytes } from "node:crypto";
import { mkdir, readdir, rename, symlink } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Extension, Registry } from "@earendil-works/pi-durable";
import { runPluginsWith, setWraps } from "../../../shared/extension_points";
import { type PagePlugin, useContract } from "../../../shared/plugin_api";
import type { OpenAgent, Contract, Agent } from "../../../plugin";
import type { PermissionSet } from "../../../permissions";
import { compatible, type Shapes } from "./contracts";
import { scripts } from "./scripts";
import { linkPackages, SHIPPED_PAGES } from "../../../plugin_bundle";
import { agentParts, openParts, wrappedSnapshot, hostLayers } from "./parts";
import {
  abortable,
  anyAbortSignal,
  Cancelled,
  checkAbort,
  atomicJson,
} from "../../../utils";
import { extensionOn, pluginOn, sources, nameTaken, byOrder } from "../index";
import { PluginCalls } from "./calls";
import {
  afterCrash,
  clearNotes,
  clearStart,
  noteEnded,
  noteStart,
} from "./crash";
import { changesIn, hasNewest, isFolder } from "./fetch";
import { checkName, DOWNLOAD, PluginFiles } from "./files";
import { PluginGuard } from "./guard";
import {
  fits,
  type Loaded,
  type Services,
  loadBuild,
  type PluginSender,
} from "./load";
import { Value } from "typebox/value";
import { Lifetime } from "./cleanup";
import { masked, recordFailure, text } from "./state";
import { ChangedPage } from "./page";
import { PluginAccess, parts, checksAccess } from "./access";
import { updateProviders } from "./providers";
import type { ProviderSignIns } from "../../../auth";
import type { ModelCatalog } from "../../../models";

import type { Config } from "../../../config";
import { type Saved, NAME, restore, agentOnly, migrateSources } from "./state";
interface Options {
  providers?: { models: ModelCatalog; signIns: ProviderSignIns };
  dataDir: string;
  trashDir: string;
  /** The server's own; Git gets it, for its sign-ins. */
  env: Readonly<Record<string, string | undefined>>;
  /** Send an agent a message as the plugin's, or throw why not. */
  message: PluginSender;
  /** Whether agents can take messages; not yet while Recurse starts. */
  ready(): boolean;
  services: Services;
  sources?: boolean;
  sourceBuild?: string;
  events?: import("../../../events").RecurseEvents;
  config: Config;
  reservedSettings?: ReadonlySet<string>;
  settingsChanged?(): void;
  request?(path: string, init: RequestInit): Promise<Response>;
  /** Changes with Recurse's own page. */
  pageVersion(): Promise<string>;
  /** Start with all of them off, whatever was saved. */
  off?: boolean;
  /** `said`: a plugin's own line, not a problem. */
  log(event: string, fields: Record<string, unknown>, said?: boolean): void;
  /** How long the server may be blocked while plugins are on. */
  blockedMs?: number;
}

/** A start that lasts this long was not broken by a plugin. */
const SETTLED_MS = 20_000;
const NOT_UPDATED = "Couldn't update";
const NO_PAGE = "Couldn't change the page";
const missing = (provider: string) => `Needs ${provider}, which is off.`;

/** Guide for agents working on Recurse. */
export const PLUGINS_SKILL = fileURLToPath(
  new URL("./skills/recurse-plugins/SKILL.md", import.meta.url),
);

/** What allows a plugin's tools in a permission set; undefined: not a plugin. */
export const pluginEntry = ({ name }: Pick<Extension, "name">) =>
  /^plugin-[a-z0-9-]+/.exec(name)?.[0].replace("-", ":");
export class OwnPlugins {
  private readonly files: PluginFiles;
  private readonly loaded = new Map<string, Loaded>();
  private readonly listeners = new Set<(started: boolean) => void>();
  private readonly guard: PluginGuard;
  hostLayers = hostLayers(this.loaded);
  readonly page: ChangedPage;
  readonly access: PluginAccess;
  private saved = new Map<string, Saved>();
  private readonly secrets = new Map<string, Set<string>>();
  /** Builds that threw after they were stopped. */
  private readonly strays = new Set<string>();
  /** How often they were all turned off at once. */
  private allOffs = 0;
  private loading?: string;
  private readiness?: Promise<void>;
  private readonly closing = new AbortController();
  private unsubscribeEvents?: () => void;
  private changes = Promise.resolve();
  private release!: () => void;
  private readonly pending = new Set<Promise<unknown>>();
  private readonly preparing = new Map<string, AbortController>();
  private writes: Promise<void> = Promise.resolve();
  private settle?: ReturnType<typeof setTimeout>;

  constructor(private readonly options: Options) {
    const { dataDir, trashDir, env } = options;
    const { signal } = this.closing;
    this.files = new PluginFiles({ dataDir, trashDir, env, signal });
    this.guard = new PluginGuard({
      blockedFile: this.files.file("blocked.json"),
      limitMs: options.blockedMs ?? 10_000,
      debugging:
        Boolean(options.env.BUN_INSPECT) ||
        process.execArgv.some((arg) => arg.startsWith("--inspect")),
      thrown: (name, build, error) => {
        if (this.loaded.get(name)?.build !== build) {
          if (this.strays.has(build)) return;
          this.strays.add(build);
          const fields = {
            plugin: name,
            error: masked(error, this.secrets.get(name)),
          };
          return options.log("plugin_failed_while_off", fields);
        }
        this.unload(name);
        void this.disable([name])
          .then(() => this.save())
          .catch((error) =>
            this.options.log("plugin_state_unsaved", { error: text(error) }),
          );
        this.failed(name, "Background work", error);
      },
      ending: (error) => {
        noteEnded(
          this.files.builds,
          this.suspects(),
          masked(
            error,
            [...this.secrets.values()].flatMap((values) => [...values]),
          ),
        );
      },
    });
    this.access = new PluginAccess({
      guard: this.guard,
      loaded: this.loaded,
      switches: () => options.config.pluginSwitches(),
      failed: (...args) => this.failed(...args),
    });
    this.page = new ChangedPage(
      this.files.builds,
      options.pageVersion,
      (path) => this.files.retire(path),
      this.closing.signal,
    );
    runPluginsWith({
      during: (name, run) => this.guard.during(name, run),
      failed: (name, where, error, build) => {
        if (this.loaded.get(name)?.stop === build)
          this.failed(name, where, error);
        else
          this.options.log("plugin_start_failed", {
            plugin: name,
            where,
            error: masked(error, this.secrets.get(name)),
          });
      },
      wait: abortable,
      check: Value.Check,
    });
  }

  // A stopped consumer still constrains updates while its switch is on.
  private readonly enabled = new Map<
    string,
    { shapes: Shapes; agentSwitch: boolean; waitingFor?: string }
  >();
  private version = 0;

  async startSources() {
    await migrateSources(this.options.config, this.options.log);
    await this.serial(() => this.startEnabled());
  }
  private on(name: string) {
    return pluginOn(name, this.options.config.pluginSwitches());
  }

  private async disable(names: string[]) {
    for (const name of names) {
      const saved = this.saved.get(name);
      if (saved && (await agentOnly(this.files.builds, name, saved)))
        delete saved.build;
    }
    await this.options.config.setPluginSwitches((saved) => {
      for (const name of names) saved[name] = false;
    });
  }

  private order() {
    const priority = (name: string) => ({
      name,
      order: sources.get(name)?.order ?? this.loaded.get(name)?.order,
    });
    return [...new Set([...sources.keys(), ...this.saved.keys()])].sort(
      (a, b) => byOrder(priority(a), priority(b)),
    );
  }
  private ordered(order = this.order()) {
    const result = new Map<string, Loaded>();
    for (const name of order) {
      const loaded = this.loaded.get(name);
      if (loaded) result.set(name, loaded);
    }
    return result;
  }
  use<C extends Contract>(contract: C) {
    return useContract<AbortSignal>(
      (expected) => fits(expected, this.loaded.get(expected.name)?.contract),
      (name, method, values, signal) =>
        this.calls.call(name, method, values, { signal }),
    )(contract);
  }
  readonly calls = new PluginCalls(
    this.loaded,
    (name) => this.on(name),
    (...args) => this.failed(...args),
  );
  // A field so that callers can take only this part of OwnPlugins.
  readonly address: PluginCalls["address"] = (...args) =>
    this.calls.address(...args);

  private startupError?: Error;

  async start(): Promise<void> {
    this.options.config.loadingPlugins = true;
    await this.refreshPages();
    await this.serial(async () => {});
  }

  private async checkSwitches() {
    if (this.startupError) throw this.startupError;
    const { config } = this.options;
    if (config.pluginSwitches().sandbox !== null) return;
    await config.refreshSettings();
    if (config.pluginSwitches().sandbox === null)
      throw new Error(
        `Cannot read ${join(config.paths.CONFIG_DIR, "plugins.json")}. Fix or delete the file, then reopen Plugins in Settings.`,
      );
  }
  private async loadSaved() {
    for (const left of await readdir(this.files.source).catch(() => []))
      if (left.startsWith(DOWNLOAD))
        this.files.retire(join(this.files.source, left));
    this.saved = await restore(
      this.files.builds,
      this.options.config,
      this.options.log,
    );
    await migrateSources(this.options.config, this.options.log);
    if (!this.saved.size) return this.startEnabled();
    if (!this.options.off && [...this.saved.values()].some((s) => s.build))
      await linkPackages(this.files.builds).catch((cause: unknown) =>
        this.options.log("plugin_packages_failed", { error: text(cause) }),
      );
    const { disabled, changed, tries } = await afterCrash(
      this.files.builds,
      this.saved,
    );
    if (disabled.length) await this.disable(disabled);
    let stale = false;
    for (const saved of this.saved.values())
      if (saved.error?.startsWith("On the page:")) {
        delete saved.error;
        stale = true;
      }
    if (changed || stale) await this.save();
    await clearNotes(this.files.builds);
    const note = (loading: string | null) =>
      noteStart(this.files.builds, { tries, loading });
    await this.startEnabled(note);
    if (this.options.off || !this.suspects().length) return;
    await note(null);
    this.renewPage();
    this.settle = setTimeout(
      () => void clearStart(this.files.builds),
      SETTLED_MS,
    );
    this.settle.unref();
  }

  /** Stop them all, and record that this start ended as it should. */
  async close(): Promise<void> {
    clearTimeout(this.settle);
    this.closing.abort();
    for (const check of this.preparing.values()) check.abort();
    this.unsubscribeEvents?.();
    await Promise.allSettled(this.pending);
    // Open pages and agents outlive this server, so to them nothing is turned off.
    const pages = this.forPages(),
      guestPages = this.forPages(true);
    this.forPages = (guest) => (guest ? guestPages : pages);
    this.listeners.clear();
    for (const name of this.loaded.keys()) this.unload(name);
    await Promise.all([...this.cleanup].map((build) => build.drain()));
    await clearStart(this.files.builds);
    await this.writes;
  }

  /** Build the plugin's folder and run that version. One that is off is only
   * built, unless `turnOn` says "on", or "if new" and it is. */
  apply(
    name: string,
    turnOn: "on" | "if new" | "as it was",
  ): Promise<{ running: boolean; error?: string }> {
    return this.serial(async (asked) => {
      checkName(name);
      this.preparing.get(name)?.abort();
      if (!NAME.test(name) || !(await this.names()).includes(name))
        throw new Error(
          `There is no plugin folder called "${name}". A name has only lowercase letters, digits and dashes.`,
        );
      return this.reporting(name, "Couldn't load", (attempt) =>
        this.renew(name, this.files.folder(name), turnOn, asked, attempt),
      );
    });
  }

  /** Build `folder` as the plugin's new version, and run it if that is wanted. */
  private async renew(
    name: string,
    folder: string,
    turnOn: "on" | "if new" | "as it was",
    asked: number,
    attempt: { build?: string },
  ): Promise<{ running: boolean; error?: string }> {
    attempt.build = "not built";
    const build = await this.files.build(name, folder);
    attempt.build = build;
    const old = this.saved.get(name) ?? {};
    // Saved before it runs, so that a start after a crash knows its name.
    const saved = { ...old };
    this.saved.set(name, saved);
    await this.save();
    const run =
      turnOn === "on" || this.on(name) || (turnOn === "if new" && !old.build);
    delete saved.error;
    const running = run && (await this.swap(name, build, asked, true));
    if (!run && this.loaded.get(name)?.agentSwitch && old.build) {
      if (await agentOnly(this.files.builds, name, { build }))
        await this.swap(name, build, asked);
      else this.unload(name);
    }
    saved.build = build;
    delete saved.endedAt;
    await this.save();
    if (running) await this.startEnabled();
    await this.files.prune(name, [build, old.build]);
    return { running, error: saved.error };
  }

  /** Add the plugin at a Git address, or link to one in a folder, and run it. */
  async install(from: string): Promise<void> {
    const asked = this.allOffs;
    const add = (folder: string) =>
      this.serial(async () => {
        const about = await this.files.about(folder).catch(() => null);
        const name = String(about?.name ?? "");
        if (!NAME.test(name))
          throw new Error(
            `There is no plugin at ${isFolder(from) ? from : "that address"}. It needs a plugin.json with a name in lowercase letters, digits and dashes.`,
          );
        checkName(name);
        this.preparing.get(name)?.abort();
        if ((await this.names()).includes(name))
          throw new Error(`You already have a plugin called ${name}.`);
        this.saved.set(name, { from });
        await this.save();
        if (isFolder(from)) await symlink(folder, this.files.folder(name));
        else await rename(folder, this.files.folder(name));
        await this.reporting(name, "Couldn't load", (attempt) =>
          this.renew(name, this.files.folder(name), "on", asked, attempt),
        );
      });
    await mkdir(this.files.source, { recursive: true });
    await (isFolder(from) ? add(from) : this.files.downloaded(from, null, add));
  }

  /** Get the newest version from Git, if it is from there, and build and run it.
   * What was `changed` here stops it, until `discard` says whether to lose it. */
  async update(name: string, discard?: boolean) {
    checkName(name);
    this.preparing.get(name)?.abort();
    const from = this.saved.get(name)?.from;
    const present = () => this.apply(name, "as it was");
    if (discard === false || !from || isFolder(from)) {
      await present();
      return {};
    }
    const asked = this.allOffs;
    const { env } = this.options;
    return this.reporting(name, NOT_UPDATED, (attempt) =>
      this.files.downloaded(from, discard ? null : present, (next) =>
        this.serial(async () => {
          this.preparing.get(name)?.abort();
          const folder = this.files.folder(name);
          const saved = this.saved.get(name);
          if (!saved) return {}; // It was removed during the download.
          if (saved.error?.startsWith(NOT_UPDATED)) delete saved.error;
          await this.save();
          if (await hasNewest(folder, next, env)) {
            await this.renew(name, folder, "as it was", asked, attempt);
            return { newer: false };
          }
          const changed = async () =>
            discard ? null : await changesIn(folder, env);
          let lost = await changed();
          if (!lost) {
            await this.renew(name, next, "if new", asked, attempt);
            lost = await changed();
          }
          if (lost) return { newer: true, changed: lost };
          this.files.retire(folder);
          await rename(next, folder);
          return { newer: true };
        }),
      ),
    );
  }

  /** Delete the plugin, its builds and, if `withData`, what it saved. */
  async remove(name: string, withData: boolean): Promise<void> {
    await this.serial(async () => {
      if (!(await this.names()).includes(name))
        throw new Error(`There is no plugin called "${name}".`);
      if (nameTaken(name)) {
        const saved = this.saved.get(name);
        if (saved?.from) {
          delete saved.from;
          await this.save();
        }
        return this.files.retire(this.files.folder(name));
      }
      this.preparing.get(name)?.abort();
      this.unload(name);
      await Promise.all(
        [...this.cleanup]
          .filter((build) => build.owner.plugin === name)
          .map((build) => build.drain()),
      );
      await this.options.providers?.signIns.remove(name);
      this.saved.delete(name);
      this.secrets.delete(name);
      await this.options.config.setPluginSwitch(name, false);
      await this.save();
      this.files.retire(this.files.folder(name));
      this.files.retire(this.files.file(name));
      if (withData) this.files.retire(this.files.dataDir(name));
    });
  }

  /** Do `work`; what it throws is also the plugin's error in Settings. */
  private async reporting<T>(
    name: string,
    where: string,
    work: (attempt: { build?: string }) => Promise<T>,
  ): Promise<T> {
    const attempt: { build?: string } = {};
    try {
      return await work(attempt);
    } catch (error) {
      // Closing ends downloads and builds; that is not the plugin's error.
      if (!this.closing.signal.aborted && !(error instanceof Cancelled)) {
        const detail = this.failed(name, where, error, attempt.build);
        if (detail !== text(error)) throw new Error(detail);
      }
      throw error;
    }
  }

  private choose(name: string, on: boolean) {
    return this.options.services.mutate(() =>
      this.options.config.setPluginSwitch(name, on),
    );
  }
  /** Turn a plugin on, as it was last built, or off. */
  async turn(name: string, on: boolean): Promise<void> {
    await this.serial(async (asked) => {
      this.preparing.get(name)?.abort();
      const saved = this.saved.get(name);
      const current = this.loaded.get(name);
      if (!saved?.build && !sources.get(name)?.dir) {
        checkName(name);
        if (!(await this.names()).includes(name))
          throw new Error("No such plugin.");
        if (on)
          return void (await this.reporting(name, "Couldn't load", (attempt) =>
            this.renew(name, this.files.folder(name), "on", asked, attempt),
          ));
      }
      await this.reporting(name, "Couldn't load", async () => {
        if (on && !current) await this.swap(name, saved?.build, asked, true);
        else {
          if (on && current?.beforeEnable) await this.prepare(name, current);
          const starting = on && !this.on(name);
          await this.choose(name, on);
          if (!on && !this.enabled.get(name)?.agentSwitch) this.unload(name);
          else this.changed(starting);
        }
        if (saved?.error) {
          delete saved.error;
          await this.save();
        }
        if (on) await this.startEnabled();
      });
    });
  }

  /** At once, whatever is queued; what was asked for before stays off too. */
  async allOff(): Promise<void> {
    this.allOffs++;
    for (const check of this.preparing.values()) check.abort();
    const names = [...this.saved].flatMap(([name, saved]) =>
      saved.build ? name : [],
    );
    await this.disable(names);
    for (const name of names) {
      this.unload(name);
      delete this.saved.get(name)?.error;
    }
    await this.save();
    await this.startEnabled();
  }

  /** Load `build` beside the running version, then replace that in one step.
   * False if they were all turned off since this was `asked` for. */
  private async swap(
    name: string,
    selected: string | undefined,
    asked: number,
    enable = false,
  ) {
    if (asked !== this.allOffs) return false;
    const source = !selected;
    const build = selected ?? randomBytes(6).toString("hex");
    if (
      enable &&
      selected &&
      (
        await readdir(this.files.file(`${name}/${build}`)).catch(
          (): string[] => [],
        )
      ).includes("page")
    ) {
      const paged = this.paged();
      const others = paged.filter((each) => !each.startsWith(`${name}/`));
      await this.page.build([...others, `${name}/${build}`], paged);
    }
    const secrets = this.secrets.get(name) ?? new Set<string>();
    this.secrets.set(name, secrets);
    try {
      const next = await loadBuild({
        on: () => this.on(name),
        name,
        build,
        source,
        dir: source
          ? sources.get(name)!.dir!
          : this.files.file(`${name}/${build}`),
        dataDir: this.files.dataDir(name),
        stop: new Lifetime(this.options.log, { plugin: name }, this.cleanup),
        services: {
          ...this.options.services,
          instanceEnv: this.options.env,
        },
        request: async (path, init) => {
          await this.untilReady();
          if (!this.options.request || this.closing.signal.aborted)
            throw new Error("Recurse is not running.");
          return this.guard.during(null, () =>
            this.options.request!(path, init),
          );
        },
        secrets,
        settingsChanged: () => {
          this.changed();
          this.options.settingsChanged?.();
        },
        inspect: (shapes, needs, agentSwitch) => {
          if (
            shapes[name]?.settings &&
            this.options.reservedSettings?.has(name)
          )
            throw new Error(
              `Recurse already has a settings group called ${name}. Choose another plugin name.`,
            );
          const paths = new Map(needs.map((n) => [n, [name, n]]));
          for (const [provider, path] of paths) {
            if (provider === name)
              throw new Error(`Circular needs: ${path.join(" → ")}.`);
            for (const next of this.loaded.get(provider)?.needs ?? [])
              if (!paths.has(next)) paths.set(next, [...path, next]);
          }
          const waitingFor = needs.find((needed) => !this.loaded.has(needed));
          const saved = this.saved.get(name);
          if (
            !this.loaded.has(name) &&
            asked === this.allOffs &&
            (source || saved?.build === build)
          )
            this.enabled.set(name, { shapes, agentSwitch, waitingFor });
          if (waitingFor) throw new Error(missing(waitingFor));
        },
        open: async (plugin) => {
          if (!plugin.wraps.some(([part]) => part === "agent.open")) return;
          const active = new Map([[name, plugin]]);
          for (const agent of this.agents) {
            if (asked !== this.allOffs || plugin.stop.signal.aborted) return;
            await openParts(active, agent);
          }
        },
        lookup: (other) => this.loaded.get(other),
        call: (name, method, values, tool, signal) =>
          this.calls.call(name, method, values, { tool, signal }),
        loading: () => {
          if (source || this.loading) return;
          this.loading = name;
          this.watch();
        },
        message: (...sent) => this.message(name, ...sent),
        log: (line, fields) =>
          fields && /^[a-z][a-z0-9_]*$/.test(line)
            ? this.options.log(
                line,
                { ...fields, plugin: name },
                !line.endsWith("_failed"),
              )
            : this.options.log("plugin", { plugin: name, text: line }, true),
      });
      if (asked !== this.allOffs) {
        next.stop.abort();
        return false;
      }
      try {
        if (
          next.beforeEnable &&
          enable &&
          (!this.on(name) || !this.loaded.has(name))
        )
          await this.prepare(name, next);
        const incompatible: string[] = [];
        for (const [other, consumer] of this.enabled) {
          if (other === name) continue;
          const expected = consumer.shapes[name];
          if (expected && !compatible(expected, next.shapes[name]))
            incompatible.push(other);
          const required = next.shapes[other];
          if (required && !compatible(required, consumer.shapes[other]))
            throw new Error(`Incompatible contract: ${other}.`);
        }
        if (incompatible.length)
          throw new Error(
            `This version no longer fits ${incompatible.join(", ")}.`,
          );
        const trial = this.trial?.deref()?.();
        agentParts(
          name,
          next,
          trial?.values ?? {
            id: "",
            agentOf: () => "",
            environment: () => "local",
          },
          trial?.extensions ?? [],
          this.guard,
          true,
        );
        if (next.wraps.some(([part]) => part === "models.providers"))
          await this.options.providers?.signIns.load();
        if (!source && asked !== this.allOffs) {
          next.stop.abort();
          return false;
        }
        if (enable) await this.choose(name, true);
        const activate = () => {
          if (!source && asked !== this.allOffs) {
            next.stop.abort();
            return;
          }
          this.loaded.get(name)?.stop.abort();
          this.enabled.set(name, {
            shapes: next.shapes,
            agentSwitch: next.agentSwitch,
          });
          this.loaded.set(name, next);
          setWraps(
            name,
            next.wraps.filter(
              ([part]) =>
                !checksAccess.has(part) &&
                part !== "models.providers" &&
                !this.hostLayers.has(part),
            ),
            this.order(),
            next.stop,
          );
        };
        if (next.settings) await next.settings.activate(activate);
        else activate();
        if (next.stop.signal.aborted) return false;
      } catch (error) {
        next.stop.abort();
        throw error;
      }
    } finally {
      this.loading = undefined;
      this.watch();
    }
    this.changed(true);
    return true;
  }

  /** Never rejects: in a timer that would turn the plugin off. */
  private async message(
    name: string,
    title: string,
    signal: AbortSignal,
    agent: string,
    line: string,
    note?: "platform" | "plugin",
  ): Promise<boolean> {
    const { message, ready } = this.options;
    const where = `Couldn't message agent ${Bun.inspect(agent).slice(0, 40)}`;
    const send = async () => {
      try {
        await this.untilReady();
        if (signal.aborted || !ready()) return false;
        const earlier = this.saved.get(name)?.error;
        await this.guard.during(null, () =>
          message(name, title, agent, line, note),
        );
        const saved = this.saved.get(name);
        if (earlier?.startsWith(`${where}:`) && saved?.error === earlier) {
          delete saved.error;
          this.saveSoon();
        }
        return true;
      } catch (error) {
        this.failed(name, where, error);
        return false;
      }
    };
    const sent = send();
    // A start that awaited a held message would never end.
    return ready() ? sent : true;
  }

  /** One wait for all, so that held messages keep their order. */
  private untilReady(): Promise<void> {
    return (this.readiness ??= (async () => {
      while (!this.options.ready() && !this.closing.signal.aborted)
        await Bun.sleep(250);
    })());
  }

  /** Start providers first, even when the provider and consumer come from different folders. */
  private async startEnabled(note?: (name: string) => Promise<void>) {
    if (this.closing.signal.aborted) return;
    this.unsubscribeEvents ??= this.options.events?.subscribe((event) => {
      // Finished is delivered with the session's scope before a clear can run.
      return event.type === "agent.finished"
        ? undefined
        : this.calls.notify(event);
    });
    const pending = new Map<string, { build?: string; needs: string[] }>();
    const asked = this.allOffs;
    for (const name of this.order()) {
      if (this.loaded.has(name)) continue;
      const build = this.saved.get(name)?.build;
      const dir = build
        ? this.files.file(`${name}/${build}`)
        : sources.get(name)?.dir;
      if (!dir || (build ? this.options.off : this.options.sources === false))
        continue;
      if (build && !note && !this.enabled.get(name)?.waitingFor) continue;
      const about = await this.files.about(dir).catch(() => null);
      if (!this.on(name) && about?.switch !== "agent") continue;
      const needs = about?.needs;
      pending.set(name, {
        build,
        needs: Array.isArray(needs) ? needs : [],
      });
    }
    while (pending.size) {
      const [name, { build }] =
        [...pending].find(([, v]) => !v.needs.some((n) => pending.has(n))) ??
        [...pending][0]!;
      pending.delete(name);
      if (build) await note?.(name);
      delete this.enabled.get(name)?.waitingFor;
      try {
        await this.swap(name, build, asked);
        const saved = this.saved.get(name);
        if (saved?.error?.startsWith("Couldn't start:")) {
          delete saved.error;
          this.saveSoon();
        }
      } catch (error) {
        if (this.enabled.get(name)?.waitingFor) continue;
        this.failed(name, "Couldn't start", error);
      }
    }
  }

  dependents(name: string) {
    const names = new Set([name]);
    for (const provider of names)
      for (const [other, plugin] of this.loaded)
        if (plugin.needs.includes(provider)) names.add(other);
    return [...names].slice(1);
  }
  private unload(name: string, waitingFor?: string): void {
    const active = this.enabled.get(name);
    if (waitingFor && active) active.waitingFor = waitingFor;
    else this.enabled.delete(name);
    this.loaded
      .get(name)
      ?.stop.abort(this.closing.signal.aborted ? "server shutdown" : undefined);
    if (!this.loaded.delete(name)) return;
    setWraps(name, [], this.order());
    for (const [other, plugin] of this.loaded)
      if (!this.closing.signal.aborted && plugin.needs.includes(name))
        this.unload(other, name);
    this.watch();
    this.changed();
    this.renewPage();
  }

  /** The running builds with files for the page. */
  private paged(): string[] {
    return [...this.loaded].flatMap(([name, { build, page }]) =>
      page ? `${name}/${build}` : [],
    );
  }

  /** Build it after a start, as Recurse may be new, or without one that stopped. */
  private renewPage(): void {
    void this.serial(async () => {
      const paged = this.paged();
      try {
        await this.page.build(paged);
        for (const saved of this.saved.values())
          if (saved.error?.startsWith(NO_PAGE)) delete saved.error;
      } catch (error) {
        if (this.closing.signal.aborted) return;
        for (const each of paged)
          this.failed(each.split("/")[0]!, NO_PAGE, error);
      }
    });
  }

  changedPage(): Promise<string | null> {
    return this.page.current(this.paged());
  }

  private suspects(): string[] {
    const names = [...this.loaded].flatMap(([name, { code, source }]) =>
      code && !source ? name : [],
    );
    return [
      ...new Set([
        ...names,
        ...this.preparing.keys(),
        ...(this.loading ? [this.loading] : []),
      ]),
    ];
  }

  private watch(): void {
    this.guard.watch(this.suspects());
  }

  async errors(plugin: string | null) {
    if (this.options.config.loadingPlugins) await this.serial(async () => {});
    return [...this.saved]
      .flatMap(([name, saved]) =>
        plugin === null || name === plugin
          ? (saved.errors ?? []).map((error) => ({ name, ...error }))
          : [],
      )
      .sort((a, b) => b.at - a.at);
  }

  /** Keep what went wrong for Settings, and log it. */
  failed(
    name: string,
    where: string,
    error: unknown,
    build?: string,
    stack?: unknown,
  ): string {
    const secrets = this.secrets.get(name);
    const detail = masked(error, secrets);
    where = masked(where, secrets);
    const message = `${where}: ${detail}`;
    const saved = this.saved.get(name) ?? {};
    if (where === "environments" && saved.error === message) return detail;
    this.options.log("plugin_failed", { plugin: name, error: message });
    if (error instanceof Error) stack = error.stack;
    this.saved.set(name, saved);
    recordFailure(
      saved,
      build ??
        saved.build ??
        (sources.has(name) ? this.options.sourceBuild : undefined) ??
        "unknown",
      where,
      detail,
      {
        stack:
          typeof stack === "string" ? masked(stack, secrets, 4000) : undefined,
      },
    );
    saved.error = message;
    this.saveSoon();
    return detail;
  }

  private saveSoon(): void {
    void this.save().catch((cause: unknown) =>
      this.options.log("plugin_state_unsaved", { error: text(cause) }),
    );
  }

  private async acquire() {
    const previous = this.changes;
    const next = Promise.withResolvers<void>();
    this.changes = next.promise;
    await previous;
    this.release = next.resolve;
  }

  private async serial<T>(work: (asked: number) => Promise<T>): Promise<T> {
    const asked = this.allOffs;
    const turn = this.acquire().then(async () => {
      await this.checkSwitches();
      if (this.options.config.loadingPlugins) {
        try {
          await this.loadSaved();
        } catch (error) {
          this.startupError = new Error(text(error));
          throw error;
        } finally {
          this.options.config.loadingPlugins = false;
        }
      }
      return work(asked);
    });
    this.pending.add(turn);
    try {
      return await turn;
    } finally {
      this.pending.delete(turn);
      this.release();
    }
  }

  /** Let unrelated changes run during a slow check. Rejoin the queue even on failure. */
  private async prepare(name: string, plugin: Loaded) {
    const stop =
      plugin === this.loaded.get(name) ? new AbortController() : plugin.stop;
    const signal = anyAbortSignal([stop.signal, plugin.stop.signal]);
    checkAbort(this.closing.signal);
    checkAbort(signal);
    this.preparing.set(name, stop);
    const loading = this.loading;
    this.loading = undefined;
    this.release();
    try {
      await abortable(plugin.stop.invoke(plugin.beforeEnable!, signal), signal);
    } finally {
      await this.acquire();
      this.loading = loading;
      if (this.preparing.get(name) === stop) this.preparing.delete(name);
    }
    checkAbort(signal);
    const needed = plugin.needs.find((n) => !this.loaded.has(n));
    if (needed) throw new Error(missing(needed));
  }

  private save(): Promise<void> {
    const write = this.writes.then(() =>
      atomicJson(
        this.files.file("state.json"),
        JSON.stringify(Object.fromEntries(this.saved)),
      ),
    );
    this.writes = write.catch(() => {});
    return write;
  }

  /** The plugins folder's, and those on or installed without a folder there. */
  private async names(): Promise<string[]> {
    const folders = await readdir(this.files.source).catch(() => []);
    const saved = [...this.saved].flatMap(([name, { build, from }]) =>
      build || from ? name : [],
    );
    return [...new Set([...folders, ...saved])]
      .filter((name) => NAME.test(name))
      .sort();
  }

  async list() {
    await this.checkSwitches();
    if (this.options.config.loadingPlugins) await this.serial(async () => {});
    const own = await this.names();
    const shipped = this.options.sources === false ? [] : sources.values();
    const rows = await Promise.all(
      [...own, ...shipped].map(async (entry) => {
        const installed = typeof entry === "string";
        const name = installed ? entry : entry.name;
        const conflict = installed && nameTaken(name);
        const saved = this.saved.get(name);
        const about = installed
          ? await this.files.about(this.files.folder(name)).catch(() => null)
          : entry;
        const loaded = conflict ? undefined : this.loaded.get(name);
        const waiting = this.enabled.get(name)?.waitingFor;
        const page = installed ? undefined : this.versions[name];
        const on = !conflict && this.on(name);
        return {
          name,
          shipped: !installed,
          installed,
          nameTaken: conflict ? (true as const) : undefined,
          order: typeof about?.order === "number" ? about.order : undefined,
          title: String(about?.title ?? loaded?.title ?? name),
          description: String(about?.description ?? ""),
          icon: typeof about?.icon === "string" ? about.icon : undefined,
          on,
          stops: conflict || loaded?.agentSwitch ? [] : this.dependents(name),
          from: installed ? (saved?.from ?? null) : null,
          skipped: !!loaded?.stop.skipped,
          parts: parts(loaded),
          settings: !!loaded?.settings,
          error:
            conflict ||
            (waiting
              ? missing(waiting)
              : ((typeof page === "object" ? page.error : undefined) ??
                saved?.error ??
                (!installed ? entry.error : undefined) ??
                (on && !loaded
                  ? `Not running: ${this.options.off ? "Recurse was started with RECURSE_PLUGINS=off" : "plugins couldn't start, and Recurse's log says why"}.`
                  : about
                    ? null
                    : "Its plugin.json is missing or isn't JSON."))),
        };
      }),
    );
    return rows.sort(byOrder).map((plugin) => {
      const { order: _order, ...row } = plugin;
      return row;
    });
  }

  /** As the running version calls itself. */
  titleOf(name: string): string | undefined {
    return this.loaded.get(name)?.title;
  }

  private forAgents(order = this.order()) {
    const plugins = this.ordered(order);
    const switches = this.options.config.pluginSwitches();
    for (const [name, plugin] of plugins)
      if (plugin.agentSwitch && !pluginOn(name, switches)) plugins.delete(name);
    return plugins;
  }
  skillPaths(forPrompt = false): string[] {
    return [...this.forAgents().values()].flatMap(
      ({ skills, onDemandSkills }) =>
        forPrompt && onDemandSkills ? [] : (skills ?? []),
    );
  }

  private readonly cleanup = new Set<Lifetime>();
  private readonly agents = new Set<OpenAgent>();

  async openAgent(values: Omit<OpenAgent, "signal" | "waitUntil">) {
    const stop = new Lifetime(this.options.log, { agent: values.id });
    const agent: OpenAgent = Object.assign(values, {
      signal: stop.signal,
      waitUntil: stop.track,
    });
    this.agents.add(agent);
    const close = async () => {
      this.agents.delete(agent);
      stop.abort();
      await stop.drain();
    };
    try {
      await openParts(this.ordered(), agent);
      return close;
    } catch (error) {
      await close();
      throw error;
    }
  }

  private trial?: WeakRef<() => { values: Agent; extensions: Extension[] }>;
  wrapRegistry(
    registry: Registry,
    values: Agent,
    allowed: () => PermissionSet,
    permitted: (ext: Extension, set: PermissionSet) => Extension,
  ) {
    const subscribe = registry.subscribe.bind(registry);
    registry.subscribe = (listener) => {
      const stop = subscribe(listener),
        changed = this.onChange(listener);
      return () => {
        stop();
        changed();
      };
    };
    const snapshot = registry.snapshot.bind(registry);
    let cached:
      | {
          from: ReturnType<typeof snapshot>;
          key: string;
          value: ReturnType<typeof wrappedSnapshot>;
        }
      | undefined;
    const get = () => {
      const permissions = allowed();
      const from = snapshot(),
        switches = this.options.config.pluginSwitches();
      const key = JSON.stringify([
        this.version,
        scripts(values).version,
        permissions,
        switches,
      ]);
      if (cached?.from === from && cached.key === key) return cached.value;
      const order = this.order();
      const value = wrappedSnapshot(
        from,
        order,
        this.forAgents(order),
        values,
        this.guard,
        (name) => extensionOn(name, switches),
        permissions.tools ? (ext) => permitted(ext, permissions) : (ext) => ext,
      );
      cached = { from, key, value };
      return value;
    };
    const trial = () => ({
      values,
      extensions: [...get().visible.installed()],
    });
    registry.snapshot = () => {
      this.trial = new WeakRef(trial);
      return get().visible;
    };
    return () => get().inventory;
  }

  settings() {
    return [...this.loaded.values()].flatMap(({ settings }) =>
      settings ? [settings] : [],
    );
  }

  private versions: Record<string, string | { error: string }> = {};
  async refreshPages() {
    this.versions = await Bun.file(join(SHIPPED_PAGES, "versions.json"))
      .json()
      .catch(() => ({}));
  }
  private pageBuild(name: string) {
    const loaded = this.loaded.get(name);
    if (!loaded?.web) return;
    if (!loaded.source) return loaded.build;
    const page = this.versions[name];
    return typeof page === "string" ? page : undefined;
  }

  /** The plugins with a web.ts, for a page to load. */
  forPages(guest = false): PagePlugin[] {
    const contracts = [...this.loaded].flatMap(([name, value]) =>
      value.contract && (!guest || value.guests) ? name : [],
    );
    return this.order().flatMap((name) => {
      const loaded = this.loaded.get(name);
      const build = this.pageBuild(name);
      return loaded && build && (!guest || loaded.guests)
        ? {
            name,
            build,
            ...(!guest && !loaded.source && { installed: true }),
            ...(loaded.composerStart && { composerStart: true }),
            contracts,
            ...(!guest &&
              loaded.settings && { settings: loaded.settings.page }),
          }
        : [];
    });
  }

  async pageFile(path: string, guest: boolean) {
    const [, name, build, file] =
      /^plugins\/([a-z][a-z0-9-]*)\/(\w+)\/(web\.js|part-\w+\.js)$/.exec(
        path,
      ) ?? [];
    if (!name || !build || !file) return;
    const loaded = this.loaded.get(name);
    if (!loaded?.web || (guest && !loaded.guests)) return;
    const dir = join(
      loaded.source ? SHIPPED_PAGES : this.files.builds,
      name,
      build,
    );
    if (file === "web.js" && build !== this.pageBuild(name)) return;
    if (
      guest &&
      (await this.files.about(dir).catch(() => null))?.guests !== true
    )
      return;
    return join(dir, file);
  }

  failedOnPage(
    name: string,
    build: string,
    error: string,
    stack?: unknown,
  ): void {
    if (this.pageBuild(name) === build)
      this.failed(name, "On the page", error, build, stack);
  }

  onChange(listener: (started: boolean) => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  private changed(started = false): void {
    const plugins = this.ordered();
    this.access.update(plugins);
    const previous = this.hostLayers.get("environments")!;
    this.hostLayers = hostLayers(plugins);
    if (previous.length || this.hostLayers.get("environments")!.length)
      this.options.services.environmentsChanged();
    const providers = this.options.providers;
    if (providers)
      updateProviders(
        providers.models,
        providers.signIns,
        plugins,
        this.guard,
        (name, where, error) => this.failed(name, where, error),
      );
    this.version++;
    for (const listener of this.listeners) listener(started);
  }
}
