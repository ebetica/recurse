// Wrappers see pane descriptions, never native lifecycle or storage hooks.
import {
  pluginFailed,
  point,
  wrappers,
  type Pane,
} from "../../src/shared/extension_points/index.js";
import { pluginBucket } from "../conversation-ui-state/index.js";
import type { PaneContext, PaneDef } from "../types.js";
import { setPaneLoading } from "./loading.js";
import { panePowerbar, renderPowerbarControls } from "./powerbar.js";

const definitions = new WeakMap<Pane, PaneDef>();
const lifetimes = new WeakMap<HTMLElement, AbortController>();
const guards = new WeakMap<AbortSignal, Set<(retry: () => void) => boolean>>();
export function guardStop(
  signal: AbortSignal,
  check: (retry: () => void) => boolean,
) {
  const checks = guards.get(signal) ?? new Set();
  checks.add(check);
  guards.set(signal, checks);
  return () => checks.delete(check);
}
export function canStopPanes(signal: AbortSignal, retry: () => void) {
  for (const guard of guards.get(signal) ?? []) if (!guard(retry)) return false;
  return true;
}
const drawn = new WeakSet<HTMLElement>();
const resumed = new WeakSet<HTMLElement>();
const context = ({ agentId, node }: PaneContext) => ({
  agentId,
  listed: !!node,
});

// Layouts, links and drafts saved before plugins had their own keys.
export const originalStore = "artifacts";
const stored = new Map([
  [
    originalStore,
    {
      panes: ["report"],
      selection: "artifacts.selection",
      drafts: "artifact.drafts",
      history: "artifactView",
      tabs: ["artifact"],
    },
  ],
  ["side-chats", { panes: ["side"], drafts: "side-bubble" }],
  ["files", { panes: ["explorer"], tabs: ["explorer"] }],
]);
export const storedKeys = (name: string) => stored.get(name);
export const pluginPaneId = (plugin: string, id: string) =>
  storedKeys(plugin)?.panes.includes(id) ? id : `plugin.${plugin}.${id}`;

export const paneTabSource = (plugin: string, local: string) =>
  storedKeys(plugin)?.tabs?.includes(local)
    ? local
    : `pane.${pluginPaneId(plugin, local)}`;

export function pluginPane(
  plugin: string,
  signal: AbortSignal,
  pane: Pane,
): Pane {
  const id = pluginPaneId(plugin, pane.id);
  if (
    typeof pane.id !== "string" ||
    !/^[a-zA-Z0-9_-]+$/.test(pane.id) ||
    id.length > 80 ||
    typeof pane.render !== "function" ||
    typeof pane.title !== "string"
  )
    throw new Error("Expected a pane id, title and render function.");
  const definition = paneDefinition(plugin, signal, pane, id);
  const description = {
    id,
    title: pane.title,
    icon: pane.icon,
    order: pane.order,
  };
  definitions.set(description, definition);
  return description;
}

function paneDefinition(
  plugin: string,
  signal: AbortSignal,
  pane: Pane,
  id: string,
): PaneDef {
  const selection = id === pane.id && storedKeys(plugin)?.selection;
  const stateKey = selection || id.replace(":", ".");
  function safely<T>(
    where: string,
    run: () => T,
    failure?: () => void,
  ): T | undefined {
    const failed = (error: unknown) => {
      if (!signal.aborted) pluginFailed(plugin, `page.panes, ${where}`, error);
      failure?.();
    };
    try {
      const value = run();
      if (value instanceof Promise) void value.catch(failed);
      else return value;
    } catch (error) {
      failed(error);
    }
    return undefined;
  }
  function canLeave(body: HTMLElement, retry: () => void) {
    return (
      !pane.guardClose ||
      safely("guardClose", () => pane.guardClose!(body, retry, true)) === true
    );
  }
  function draw(
    method: "render" | "refresh",
    body: HTMLElement,
    ctx: PaneContext,
  ) {
    if (method === "render") lifetimes.set(body, new AbortController());
    else if (!drawn.has(body)) return;
    const lifetime = lifetimes.get(body)!;
    if (method === "render" && pane.guardClose) {
      const remove = guardStop(signal, (retry) => canLeave(body, retry));
      lifetime.signal.addEventListener("abort", remove, { once: true });
    }
    safely(
      method,
      () => {
        const result: unknown = pane[method]?.(body, {
          ...context(ctx),
          signal: lifetime.signal,
          resumed: resumed.delete(body),
          controls(content, namesItem) {
            const slot = panePowerbar(body).querySelector<HTMLElement>(
              ".pane-powerbar-controls",
            )!;
            safely("controls", () =>
              renderPowerbarControls(body, content, namesItem),
            );
            return slot;
          },
          loading: (busy) => setPaneLoading(body, busy),
        });
        if (method === "render") {
          if (result instanceof Promise)
            return result.then(() => drawn.add(body));
          drawn.add(body);
        }
        return result;
      },
      () => {
        if (method !== "render" || lifetime.signal.aborted) return;
        setPaneLoading(body, false);
        if (!canLeave(body, () => {})) return;
        body.textContent = `“${plugin}” couldn’t draw this pane.`;
      },
    );
  }
  const { remember, find, keep, newest } = pane;
  return {
    id,
    title: pane.title,
    icon: pane.icon,
    order: pane.order,
    tabSource: pane.tab && paneTabSource(plugin, pane.id),
    tab:
      pane.tab &&
      ((key, tabId) =>
        safely("tab", () => {
          const item = pane.tab!(key);
          if (!item) return null;
          if (
            typeof item.title !== "string" ||
            typeof item.render !== "function"
          )
            throw new Error("Expected a tab title and render function.");
          return paneDefinition(
            plugin,
            signal,
            { ...item, id: pane.id },
            tabId,
          );
        }) ?? null),
    plugin: signal,
    visit: (agent) => safely("visit", () => pane.visit?.(agent)),
    render: (body, ctx) => draw("render", body, ctx),
    refresh: (body, ctx) => draw("refresh", body, ctx),
    available:
      pane.available &&
      ((ctx) => safely("available", () => pane.available!(context(ctx)))),
    badge: (ctx) => safely("badge", () => pane.badge?.(context(ctx))),
    attention: () => !!safely("attention", () => pane.attention?.()),
    navigate: (body, command) =>
      !!safely("navigate", () => pane.navigate?.(body, command)),
    guardClose:
      pane.guardClose &&
      ((body, retry) =>
        safely("guardClose", () => pane.guardClose!(body, retry)) === true),
    leave: (body) => safely("leave", () => pane.leave?.(body)),
    notifyOnly: pane.notifyOnly,
    autoOpenGeneration:
      newest && ((ctx) => safely("newest", () => newest(context(ctx)))),
    finder: find && {
      kind: pane.kind || pane.title,
      items: () =>
        safely("find", () =>
          find().map((item) => ({
            key: item.key,
            name: item.name,
            open: () => safely("open", () => item.open()),
          })),
        ) ?? [],
    },
    cache: {
      version: 1,
      keepConnected: !!keep,
      key: (ctx) => safely("keep", () => keep?.(context(ctx))) ?? null,
      resume: (body) => resumed.add(body),
      dispose: (body) => lifetimes.get(body)?.abort(),
    },
    viewState: remember && {
      version: remember.version,
      key: stateKey,
      storageSlot: selection ? 0 : pluginBucket(stateKey),
      retention: remember.persist ? "local" : "session",
      defaultValue: () => undefined,
      parse: (value) => value,
      serialize: (value) => value,
      capture: (body, ctx) =>
        drawn.has(body)
          ? safely("save", () => remember.save(body, context(ctx)))
          : undefined,
      restore: (body, ctx, value) =>
        drawn.has(body) &&
        safely("restore", () =>
          remember.restore(
            body,
            context(ctx),
            value as Parameters<typeof remember.restore>[2],
          ),
        ),
    },
  };
}

export function paneList(registry: PaneDef[]) {
  const wrapped = point("page.panes", () =>
    registry.map((def) => {
      const pane = { id: def.id, title: def.title ?? def.id, icon: def.icon };
      definitions.set(pane, def);
      return pane;
    }),
  );
  return () => {
    if (!wrappers("page.panes").length) return registry;
    const list: PaneDef[] = [];
    for (const pane of wrapped()) {
      const def = definitions.get(pane);
      if (!def || list.some((p) => p.id === def.id)) continue;
      list.push(def);
    }
    return list;
  };
}
