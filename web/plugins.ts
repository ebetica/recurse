// Loads web.ts for each plugin listed by the server for this page.
// The page names them (src/web/static.ts), and the tree's event stream when they
// change. One that breaks leaves Recurse's own part, an error in Settings and a
// notice; if the page stops, all stay off here until one changes (plugin_page.ts).
import {
  pluginPane,
  canStopPanes,
  guardStop,
  tabOwners,
} from "./panes/index.js";
import type { PluginWeb } from "../src/shared/plugin.js";
import {
  type PagePlugin,
  installedKey,
  pageScript,
  pluginApi,
  useContract,
} from "../src/shared/plugin_api.js";
import * as lit from "lit";
import * as repeat from "lit/directives/repeat.js";
import * as ref from "lit/directives/ref.js";
import * as guard from "lit/directives/guard.js";
import * as unsafeHTML from "lit/directives/unsafe-html.js";
import {
  type Directive,
  type DirectiveResult,
  directive,
  type Part,
} from "lit/directive.js";
import { AsyncDirective } from "lit/async-directive.js";
import { setChildPartValue } from "lit/directive-helpers.js";
import {
  POINTS,
  customPart,
  isSkipped,
  type NamedWrapper,
  type Pane,
  pluginFailed,
  runPluginsWith,
  setWraps,
  wrappers,
  wrapsIn,
} from "../src/shared/extension_points/index.js";
import { askToConfirm } from "./confirm-dialog.js";
import { api as request, call } from "./api.js";
import { guest } from "./access.js";
import { findBackend } from "./backends/index.js";
import { pasteSignInForm } from "./paste-sign-in.js";
import { copyText } from "./tool_details.js";
import { embedded } from "./state.js";
import { clearReplyCache } from "./thread-render/index.js";
import { PLUGINS_CHANGED } from "./ui-events.js";

const { html, nothing, render } = lit;
const START_MS = 5000;
const running = new Map<
  string,
  { build: string; stop: AbortController; skipping?: boolean }
>();
let wanted: readonly PagePlugin[] = [];

/** What a plugin must give in each item it adds to one of these lists. */
const ITEMS: Record<string, readonly string[]> = {
  "composer.commands": ["name", "description", "run"],
  "page.shortcuts": ["keys", "description", "run"],
  "page.panes": ["id", "title", "render"],
  "settings.sections": ["title", "cat", "build"],
};

/** Draws a plugin's version of a part, or without it if Lit throws on that. */
const drawn = directive(
  class extends AsyncDirective {
    render(): unknown {
      return nothing;
    }
    override update(
      part: Part,
      [plugin, name, value, below]: [string, string, unknown, Below],
    ) {
      const place = part as lit.ChildPart;
      const parent = this as unknown as Directive & lit.ChildPart;
      try {
        setChildPartValue(place, value, parent);
      } catch (error) {
        setChildPartValue(place, nothing, parent);
        setChildPartValue(place, below(), parent);
        pluginFailed(plugin, name, error);
      }
      return lit.noChange;
    }
  },
) as unknown as (...args: [string, string, unknown, Below]) => DirectiveResult;
type Below = () => unknown;

function drawable(value: unknown): boolean {
  if (typeof value !== "object" || value === null)
    return value !== undefined && typeof value !== "function";
  return (
    "_$litType$" in value ||
    "_$litDirective$" in value ||
    value instanceof Node ||
    Symbol.iterator in value
  );
}

/** An item a plugin added, whose functions report what they throw. */
function guarded(plugin: string, part: string, item: Record<string, unknown>) {
  const lacks = ITEMS[part]?.find((key) => !item?.[key]);
  if (lacks) throw new Error(`An item has no ${lacks}.`);
  if (part === "page.panes")
    return pluginPane(
      plugin,
      running.get(plugin)!.stop.signal,
      item as unknown as Pane,
    );
  const copy = { ...item };
  for (const [key, run] of Object.entries(item))
    if (typeof run === "function")
      copy[key] = (...args: unknown[]) => {
        try {
          return run.apply(item, args) as unknown;
        } catch (error) {
          pluginFailed(plugin, `${part}, ${key}`, error);
          return undefined;
        }
      };
  return copy;
}

function accept(plugin: string, part: string, value: unknown, below: Below) {
  if (part === "file.view") {
    const check = (view: unknown) => {
      if (!view || typeof view !== "object")
        throw new Error("Return a file view, or {} for a preview.");
      const item = view as Record<string, unknown>;
      for (const key of ["focus", "offset", "find"])
        if (item[key] !== undefined && typeof item[key] !== "function")
          throw new Error(`The file view’s ${key} must be a function.`);
      return guarded(plugin, part, item);
    };
    return value instanceof Promise ? value.then(check) : check(value);
  }
  if (part === "message.link") {
    if (value === undefined) return;
    throw new Error("Change the link in place without returning a value.");
  }
  if (part === "composer.send") {
    if (value === null || typeof value === "string") return value;
    throw new Error("It must return the text, or null to send nothing.");
  }
  if (part in ITEMS) {
    if (!Array.isArray(value)) throw new Error("It must return a list.");
    const known = below() as unknown[];
    return value.map((item) =>
      known.includes(item) ? item : guarded(plugin, part, item),
    );
  }
  if (!Object.hasOwn(POINTS, part)) return value;
  if (!drawable(value))
    throw new Error(
      "It must return something to draw, such as html`…`, or `nothing` from lit.",
    );
  return drawn(plugin, part, value, below);
}

let repaintPage: () => void;
let frame = 0;
let hadLinkWrapper = false;
function repaint(): void {
  frame ||= requestAnimationFrame(() => {
    frame = 0;
    const links = wrappers("message.link").length > 0;
    if (links || hadLinkWrapper) clearReplyCache();
    hadLinkWrapper = links;
    repaintPage();
    const preview = document.getElementById("composer-preview");
    if (preview && (!pending.size || preview.nextElementSibling))
      preview.remove();
  });
}

function notice(text?: string): void {
  const host = document.getElementById("plugin-notice")!;
  host.hidden = !text;
  const open = () => {
    notice();
    window.dispatchEvent(
      new CustomEvent("recurse:open-settings", { detail: "plugins" }),
    );
  };
  render(
    text
      ? html`<div class="sidebar-notice-error" role="alert">
          <span>${text}</span>
          <button type="button" @click=${open}>Open Settings</button>
          <button type="button" aria-label="Dismiss" @click=${() => notice()}>
            ×
          </button>
        </div>`
      : nothing,
    host,
  );
}

const isWanted = ({ name, build }: PagePlugin) =>
  wanted.some((plugin) => plugin.name === name && plugin.build === build);

/** What was said about each build. It is stopped after three failures. */
const reported = new Map<string, Set<string>>();
/** Settings reads its list again after a change in this page. */
export const pagePlugins = { changed: (_started?: string) => {} };
function report(plugin: PagePlugin, where: string, cause: unknown): void {
  const { name, build } = plugin;
  const key = pageScript(plugin);
  const error = `${where}: ${cause instanceof Error ? cause.message : String(cause)}`;
  const said = reported.get(key) ?? new Set();
  if (guest || !isWanted(plugin)) return;
  if (said.has(error)) {
    if (isSkipped(name)) pagePlugins.changed();
    return;
  }
  reported.set(key, said.add(error));
  notice(`The plugin “${name}” has a problem. ${error}`);
  void call("POST /api/settings/plugins/own/error", {
    body: {
      name,
      build,
      error: error.slice(0, 2000),
      stack:
        cause instanceof Error && typeof cause.stack === "string"
          ? cause.stack.slice(0, 4000)
          : undefined,
    },
  })
    .then(() => pagePlugins.changed())
    .catch(() => {});
}

/** One that is skipped is stopped, and what it still throws changes nothing. */
function failed(name: string, where: string, cause: unknown): void {
  const run = running.get(name);
  if (!run || run.stop.signal.aborted || run.skipping) return;
  if (isSkipped(name)) {
    run.skipping = true;
    refreshViewers();
    const finish = () => {
      const { signal } = run.stop;
      if (signal.aborted || !canStopPanes(signal, finish)) return;
      run.stop.abort();
      repaint();
    };
    finish();
    if (!run.stop.signal.aborted) repaint();
  }
  report({ name, build: run.build }, where, cause);
}

let viewers = wrappers("file.view");
function refreshViewers() {
  const next = wrappers("file.view");
  if (
    next.length === viewers.length &&
    next.every(({ build }, i) => viewers[i]?.build === build)
  )
    return;
  viewers = next;
  window.dispatchEvent(new Event("recurse:file-viewers"));
}

function replace(name: string, wraps: NamedWrapper[]) {
  hadLinkWrapper ||= wraps.some(([part]) => part === "message.link");
  setWraps(
    name,
    wraps,
    new Set([...wanted.map((plugin) => plugin.name), ...running.keys()]),
  );
  refreshViewers();
}

let retryUpdate: () => void;
function canStop(name: string): boolean {
  const run = running.get(name);
  return !run || canStopPanes(run.stop.signal, retryUpdate);
}

function stop(name: string): void {
  running.get(name)?.stop.abort();
  running.delete(name);
  replace(name, []);
  pagePlugins.changed();
}

function installed<T>(work: Promise<T>) {
  return Promise.race([
    work,
    new Promise<never>((_, refuse) => {
      const late = new Error("It didn't start in 5 seconds.");
      setTimeout(refuse, START_MS, late);
    }),
  ]);
}

const settingsLoads = new Set<() => Promise<void>>();
let settingsRequested = false;
export async function loadSettingsPlugins() {
  settingsRequested = true;
  await Promise.all([...settingsLoads].map((load) => load()));
}

const retryScript = new Map<string, string>();
async function start(plugin: PagePlugin, key: string, replay?: () => void) {
  const { name, build } = plugin;
  const stopping = new AbortController();
  tabOwners.set(stopping.signal, name);
  const wraps: NamedWrapper[] = [];
  const api = pluginApi(name, request);
  const page: PluginWeb = {
    ...services(name, stopping.signal),
    api,
    provide: customPart,
    use: useContract(
      (contract) =>
        wanted.some((plugin) => plugin.contracts?.includes(contract.name)),
      (name, method, values) =>
        pluginApi(plugin.name, (path, init) =>
          request(path, { ...init, body: JSON.stringify(values) }),
        )("POST /plugins/{name}/{function}", {
          name,
          function: method,
        }),
    ),
    name,
    signal: stopping.signal,
    guardStop(check) {
      guardStop(stopping.signal, (retry) => {
        try {
          return check(retry);
        } catch (error) {
          pluginFailed(name, "guardStop", error);
          return false;
        }
      });
    },
    settings: plugin.settings ?? {},
    wrap: wrapsIn("web/", wraps),
    confirm: askToConfirm,
    fetch: (path, init) => {
      if (typeof path !== "string" && path.origin !== location.origin)
        throw new Error("Expected a URL on this instance.");
      const headers = new Headers(init?.headers);
      headers.set("x-recurse-plugin", name);
      return request(
        typeof path === "string" ? `/plugins/${name}${path}` : path.href,
        { ...init, headers },
      );
    },
    repaint,
    settingsBuilder: (load) => {
      let editor: Awaited<ReturnType<typeof load>> | null | undefined;
      const install = async () => {
        try {
          editor = await installed(load());
        } catch (error) {
          editor = null;
          if (!stopping.signal.aborted)
            report(plugin, "Couldn't load Settings", error);
        }
      };
      let started: Promise<void> | undefined;
      const prepare = () => (started ??= install());
      settingsLoads.add(prepare);
      stopping.signal.addEventListener("abort", () =>
        settingsLoads.delete(prepare),
      );
      if (settingsRequested) void prepare();
      return function build(body, remote, detail) {
        if (editor === undefined) {
          void prepare().then(() => {
            if (body.isConnected) build(body, remote, detail);
          });
          return false;
        }
        if (!editor) {
          body.textContent =
            "This editor couldn't load. Check your connection, then reload the page.";
          return false;
        }
        editor.default(body, page, remote, detail);
        return true;
      };
    },
    pasteSignInForm,
    copyText,
    remote: (label) => {
      const target = findBackend(label);
      if (!target) throw new Error("Remote not found");
      return {
        directUrl: target.directUrl,
        call: target.call,
        url: (path) => target.url(path),
        fetch: target.api,
      };
    },
  };
  try {
    const current = () =>
      !stopping.signal.aborted && isWanted(plugin) && canStop(name);
    const script = import(retryScript.get(key) ?? key) as Promise<{
      default(page: PluginWeb): unknown;
      recurseStyle?: string;
    }>;
    // Browsers remember failed imports, even after a plugin is turned back on.
    script.catch(() => retryScript.set(key, `${key}?retry=${Date.now()}`));
    await installed(
      script.then(({ default: run, recurseStyle }) => {
        if (!current()) return stopping.abort();
        if (recurseStyle) {
          const style = document.createElement("style");
          style.textContent = recurseStyle;
          document.getElementById("theme")!.before(style);
          stopping.signal.addEventListener("abort", () => style.remove());
        }
        return run(page);
      }),
    );
    if (!current()) return stopping.abort();
    running.get(name)?.stop.abort();
    running.set(name, { build, stop: stopping });
    replace(name, wraps);
    pagePlugins.changed(name);
    if (replay && wraps.some(([part]) => part === "message.link"))
      queueMicrotask(replay);
  } catch (error) {
    stopping.abort();
    if (isWanted(plugin) && canStop(name)) stop(name);
    report(plugin, "Couldn't load", error);
  }
}

/** In the page's head: src/web/plugin_page.ts. Without it, only this protection is missing. */
const { recurseOpening: opening } = globalThis as {
  recurseOpening?: {
    start(builds: string): void;
    done(): void;
    off(builds: string): string;
  };
};

const pending = new Set<string>();
const waiting = new Set<() => void>();
export function pluginsReady() {
  return pending.size
    ? new Promise<void>((resolve) => waiting.add(resolve))
    : undefined;
}
export const pluginsStarting = () => pending.size > 0;

export type Services = (
  name: string,
  signal: AbortSignal,
) => Pick<
  PluginWeb,
  | "agent"
  | "sideChats"
  | "refreshAgents"
  | "access"
  | "send"
  | "view"
  | "openImage"
  | "showChanges"
  | "attach"
  | "upload"
  | "pane"
  | "history"
  | "drafts"
>;
let services: Services;
/** Follow the user's plugins. `shown` settles once the open agent is drawn. */
export function startPlugins(
  shown: Promise<unknown>,
  draw: () => void,
  create: Services,
  replay?: () => void,
): void {
  services = create;
  repaintPage = draw;
  const ready = async (key: string) => {
    pending.delete(key);
    if (!pending.size) {
      for (const ready of waiting) ready();
      waiting.clear();
    }
    repaint();
    await shown;
    if (!pending.size && installedKey(wanted))
      requestAnimationFrame(() => setTimeout(() => opening?.done()));
  };
  const follow = (plugins: readonly PagePlugin[]) => {
    for (const plugin of plugins) {
      const previous = wanted.find(
        (p) => p.name === plugin.name && p.build === plugin.build,
      )?.settings;
      if (!previous || !plugin.settings || previous === plugin.settings)
        continue;
      for (const key of Object.keys(previous)) delete previous[key];
      Object.assign(previous, plugin.settings);
      Object.assign(plugin, { settings: previous });
      repaint();
    }
    wanted = plugins;
    if (!plugins.some((plugin) => plugin.composerStart))
      document.getElementById("composer-preview")?.remove();
    pagePlugins.changed();
    for (const name of running.keys())
      if (!plugins.some((plugin) => plugin.name === name) && canStop(name)) {
        stop(name);
        repaint();
      }
    for (const key of reported.keys())
      if (!plugins.some((p) => pageScript(p) === key)) {
        reported.delete(key);
        notice();
      }
    const builds = installedKey(plugins);
    if (!builds && !guest && document.cookie.includes("recurse_plugins=")) {
      opening?.done();
      document.cookie = "recurse_plugins=;path=/;max-age=0";
    }
    for (const plugin of plugins) {
      const { name, build } = plugin;
      const key = pageScript(plugin);
      if (running.get(name)?.build === build || pending.has(key)) continue;
      if (plugin.installed) opening?.start(builds);
      const why = plugin.installed && opening?.off(builds);
      if (why) {
        if (canStop(name)) stop(name);
        report(
          plugin,
          "Off in this browser",
          `${why}. Update or turn off the plugin that did it.`,
        );
        repaint();
      } else {
        pending.add(key);
        void start(plugin, key, replay).finally(() => ready(key));
      }
    }
  };
  retryUpdate = () => follow(wanted);
  if (
    !guest &&
    (!embedded ||
      parent.document.body.dataset.version === document.body.dataset.version)
  )
    (embedded ? parent : window).addEventListener(PLUGINS_CHANGED, (event) =>
      follow((event as CustomEvent<PagePlugin[]>).detail),
    );
  const thrown = (
    error: unknown,
    source = String((error as Error | undefined)?.stack),
  ) => {
    const [, name, build] =
      /\/static\/plugins\/([a-z0-9-]+)\/(\w+)\//.exec(source) ?? [];
    if (name && running.get(name)?.build === build)
      pluginFailed(name, "web.ts", error);
  };
  window.addEventListener("error", (event) =>
    thrown(event.error ?? event.message, event.filename),
  );
  window.addEventListener("unhandledrejection", (event) =>
    thrown(event.reason),
  );
  runPluginsWith({ during: (_plugin, run) => run(), failed, accept });
  Object.assign(globalThis, {
    recurseLit: lit,
    "lit/directives/repeat.js": repeat,
    "lit/directives/ref.js": ref,
    "lit/directives/guard.js": guard,
    "lit/directives/unsafe-html.js": unsafeHTML,
  });
  const named = document.getElementById(
    guest ? "guest-plugins" : "plugins",
  )?.textContent;
  if (named) follow(JSON.parse(named) as PagePlugin[]);
}
