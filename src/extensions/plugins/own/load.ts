// Load a source folder or a completed user build before replacing the running version.
import { START_SECONDS, type Lifetime } from "./cleanup";
import { mkdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { Value } from "typebox/value";
import {
  customPart,
  type NamedWrapper,
  wrapsIn,
} from "../../../shared/extension_points";
import type { AddressHandler } from "../../../shared/browser_request";
import type { PluginEvent } from "../../../plugin";
import type {
  Contract,
  PluginServer,
  AgentNotes,
  FinishedScope,
  ToolCall,
} from "../../../plugin";
import type { Part } from "../../../shared/plugin";
import { pluginApi, useContract } from "../../../shared/plugin_api";
import { cleanTitle } from "../../../title_text";
import { escapeReminderMarkers } from "../../../reminder_text";
import { sourceContracts, checkProvided, type Shapes } from "./contracts";
import { scripts } from "./scripts";
import { loadSettings } from "./settings";

export type PluginSender = (
  name: string,
  title: string,
  agent: string,
  text: string,
  note?: "platform" | "plugin",
) => Promise<void>;
type RouteHandler = Parameters<PluginServer["route"]>[2];
type Implementation = Record<
  string,
  (values: unknown, tool?: ToolCall, signal?: AbortSignal) => Promise<unknown>
>;
export type Services = Pick<
  PluginServer,
  | "files"
  | "home"
  | "agents"
  | "agentRequest"
  | "environmentSupplier"
  | "environmentsChanged"
  | "treeRoot"
  | "tasks"
  | "activity"
  | "providerFetch"
  | "trashDir"
  | "withQuestions"
  | "agentDir"
  | "instanceDir"
  | "checkMarkdown"
  | "mutate"
  | "connection"
  | "gitReady"
  | "toolHelp"
>;
type Listener = (
  event: PluginEvent,
  agent?: FinishedScope,
) => void | Promise<void>;
export interface Loaded {
  readonly beforeEnable?: Parameters<PluginServer["beforeEnable"]>[0];
  readonly listeners: Map<PluginEvent["type"], Listener[]>;
  readonly environmentSources?: Parameters<
    PluginServer["environmentSources"]
  >[0];
  readonly build: string;
  readonly title: string;
  readonly order?: number;
  readonly stop: Lifetime;
  readonly wraps: readonly NamedWrapper[];
  readonly routes: ReadonlyMap<string, RouteHandler>;
  readonly addresses: ReadonlyMap<string, AddressHandler>;
  readonly needs: string[];
  readonly shapes: Shapes;
  readonly settings?: Awaited<ReturnType<typeof loadSettings>>;
  readonly contract?: Contract;
  readonly implementation?: Implementation;
  readonly skills?: string;
  readonly onDemandSkills: boolean;
  readonly web: boolean;
  readonly guests: boolean;
  readonly composerStart: boolean;
  readonly page: boolean;
  readonly tasks: Parameters<PluginServer["task"]>[];
  readonly code: boolean;
  readonly source: boolean;
  readonly agentSwitch: boolean;
}
export function fits(expected: Contract, provided?: Contract) {
  if (!provided) return false;
  return Object.entries(expected.methods).every(
    ([name, schema]) =>
      JSON.stringify(provided.methods[name]) === JSON.stringify(schema),
  );
}
export async function callMethod(
  loaded: Loaded | undefined,
  method: string,
  values: unknown,
  {
    owner = true,
    tool,
    signal,
  }: { owner?: boolean; tool?: ToolCall; signal?: AbortSignal } = {},
) {
  const schema = loaded?.contract?.methods[method];
  if (
    !schema ||
    !loaded?.implementation ||
    !Object.hasOwn(loaded.contract!.methods, method)
  )
    throw Object.assign(new Error("No such plugin function"), { status: 404 });
  if (schema.ownerOnly && !owner)
    throw Object.assign(new Error("Only the owner can call this function."), {
      status: 403,
    });
  if (!Value.Check(schema.input, values))
    throw Object.assign(new Error("Invalid function arguments"), {
      status: 422,
    });
  const result = await loaded.stop.invoke(
    loaded.implementation[method]!,
    values,
    tool,
    signal,
  );
  if (!Value.Check(schema.output, result))
    throw new Error(`Invalid result from ${method}`);
  return result;
}
export async function loadBuild(options: {
  name: string;
  dir: string;
  build: string;
  dataDir: string;
  source: boolean;
  services: Services & Pick<PluginServer, "instanceEnv">;
  stop: Lifetime;
  request(path: string, init: RequestInit): Promise<Response>;
  inspect(shapes: Shapes, needs: string[], agentSwitch: boolean): void;
  lookup(name: string): Loaded | undefined;
  call(
    name: string,
    method: string,
    values: unknown,
    tool?: ToolCall,
    signal?: AbortSignal,
  ): Promise<unknown>;
  on(): boolean;
  loading(): void;
  open(plugin: Loaded): Promise<void>;
  settingsChanged(): void;
  secrets: Set<string>;
  message(
    title: string,
    signal: AbortSignal,
    agent: string,
    text: string,
    note?: "platform" | "plugin",
  ): Promise<boolean>;
  log: PluginServer["log"];
}): Promise<Loaded> {
  const { name, dir, build, dataDir, source, stop } = options;
  const has = (file: string) =>
    stat(join(dir, file)).then(
      () => true,
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return false;
        throw error;
      },
    );
  let waiting = false;
  const started = Promise.withResolvers<void>();
  const load = async (): Promise<Loaded> => {
    if (!(await has("plugin.json")))
      throw new Error("Its build is missing. Update it.");
    const about = (await Bun.file(join(dir, "plugin.json")).json()) as {
      title?: unknown;
      order?: unknown;
      needs?: unknown;
      skills?: unknown;
      guests?: unknown;
      composerStart?: unknown;
      switch?: unknown;
    };
    const needs = about.needs ?? [];
    if (!Array.isArray(needs) || !needs.every((n) => typeof n === "string"))
      throw new Error("needs must list plugin names");
    const title = cleanTitle(about.title)?.trim().slice(0, 60) || name;
    const wraps: NamedWrapper[] = [];
    const routes = new Map<string, RouteHandler>();
    const addresses = new Map<string, AddressHandler>();
    const shapes: Shapes = source
      ? await sourceContracts(dir)
      : (await has("contracts.json"))
        ? ((await Bun.file(join(dir, "contracts.json")).json()) as Shapes)
        : {};
    stop.signal.throwIfAborted();
    options.inspect(shapes, needs, about.switch === "agent");
    let contract: Contract | undefined,
      implementation: Implementation | undefined;
    const tasks: Loaded["tasks"] = [];
    let beforeEnable: Loaded["beforeEnable"];
    const listeners: Loaded["listeners"] = new Map();
    let environmentSources: Loaded["environmentSources"];
    const declaration = shapes[name]?.settings;
    if (declaration) await mkdir(dataDir, { recursive: true });
    const settings = declaration
      ? await loadSettings(
          name,
          title,
          declaration,
          dataDir,
          options.settingsChanged,
          options.secrets,
          stop.signal,
        )
      : undefined;
    const plugin: PluginServer = {
      beforeEnable: (check) => {
        beforeEnable = check;
      },
      settings: settings?.values ?? {},
      on: (type, listener) => {
        const list = listeners.get(type) ?? [];
        list.push(listener as Listener);
        listeners.set(type, list);
      },
      environmentSources: (list) => {
        environmentSources = list;
      },
      task: (...registration) => void tasks.push(registration),
      name,
      dataDir,
      signal: stop.signal,
      scripts: (agent, handlers) => scripts(agent).add(agent, stop, handlers),
      log: options.log,
      ...options.services,
      waitUntil: stop.track,
      api: pluginApi(name, async (path, init) => {
        waiting = true;
        await started.promise;
        stop.signal.throwIfAborted();
        return options.request(path, init);
      }),
      escapeReminderMarkers,
      wrap: wrapsIn("src/", wraps),
      provide: ((
        part: Contract | Part<(...args: never[]) => unknown>,
        base: Implementation | ((...args: never[]) => unknown),
      ) => {
        if (!("methods" in part) && typeof base === "function")
          return customPart(part, base, stop);
        if (!("methods" in part) || typeof base === "function")
          throw new Error("Expected contract functions.");
        if (part.name !== name || contract)
          throw new Error(`Expected one contract for ${name}`);
        for (const method of Object.keys(part.methods))
          if (
            !Object.hasOwn(base, method) ||
            typeof base[method] !== "function"
          )
            throw new Error(`Missing function ${method}`);
        contract = part;
        implementation = base;
        return undefined;
      }) as PluginServer["provide"],
      use: useContract(
        (expected) => fits(expected, options.lookup(expected.name)?.contract),
        options.call,
      ),
      route: ((
        method: string,
        path: string | AddressHandler,
        handler?: RouteHandler,
      ) => {
        if (typeof path === "string") routes.set(`${method} ${path}`, handler!);
        else if (source) addresses.set(method, path);
      }) as PluginServer["route"],
      message: (agent, text, send) =>
        options.message(
          title,
          stop.signal,
          agent,
          text,
          send?.startTurn === false
            ? source
              ? "platform"
              : "plugin"
            : undefined,
        ),
    };
    const suffix = source ? "ts" : "js";
    const entry = `server.${suffix}`;
    const code = await has(entry);
    if (code) {
      await mkdir(dataDir, { recursive: true });
      stop.signal.throwIfAborted();
      options.loading();
      const server = (await import(join(dir, entry))) as {
        default: (server: PluginServer) => unknown;
      };
      await stop.invoke(server.default, plugin);
    }
    checkProvided(name, shapes, contract?.methods);
    started.resolve();
    const skills = (await has("skills")) ? join(dir, "skills") : undefined;
    const web = await has(`web.${suffix}`);
    const page = await has("page");
    return {
      build,
      beforeEnable,
      listeners,
      environmentSources,
      title,
      order: typeof about.order === "number" ? about.order : undefined,
      stop,
      // Existing Doc receipts already have durable ids.
      wraps: wraps.map(([part, wrap]): NamedWrapper => {
        if (part === "message.notes" && about.switch === "agent")
          return [
            part,
            (next) => (input) =>
              options.on() ? wrap(next)(input) : next(input),
          ];
        if (part !== "agent.notes") return [part, wrap];
        return [
          part,
          (next) => (value) => {
            const input = value as AgentNotes;
            return wrap(() => next(input))({
              ...input,
              send: (text: string, id: string) =>
                input.send(
                  text,
                  name === "artifacts" ? id : `plugin:${name}:${id}`,
                ),
              accepted: (ack: () => Promise<void>) =>
                input.accepted(async () => {
                  if (!stop.signal.aborted) await stop.invoke(ack);
                }),
            });
          },
        ];
      }),
      routes,
      addresses,
      source,
      shapes,
      settings,
      needs,
      contract,
      implementation,
      skills,
      onDemandSkills: about.skills === "on-demand",
      tasks,
      web,
      guests: about.guests === true,
      composerStart: about.composerStart === true,
      agentSwitch: about.switch === "agent",
      page,
      code,
    };
  };
  try {
    return await Promise.race([
      load().then(async (plugin) => {
        stop.signal.throwIfAborted();
        await options.open(plugin);
        return plugin;
      }),
      Bun.sleep(START_SECONDS * 1000).then(() => {
        throw new Error(
          `It didn't start in ${START_SECONDS} seconds.${waiting ? " Calls wait for startup; don't await api in the default function." : ""}`,
        );
      }),
    ]);
  } catch (error) {
    stop.abort();
    throw error;
  }
}
