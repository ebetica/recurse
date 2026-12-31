// Run what a loaded plugin registered: its functions, event listeners and routes.
import type {
  FinishedScope,
  Maintenance,
  OpenAgent,
  PluginEvent,
} from "../../../plugin";
import type { BrowserRequest } from "../../../shared/browser_request";
import { pluginAddresses, pluginOffMessage, sources } from "../index";
import { callMethod, type Loaded } from "./load";
import { text } from "./state";

export class PluginCalls {
  constructor(
    private readonly loaded: ReadonlyMap<string, Loaded>,
    private readonly on: (name: string) => boolean,
    private readonly failed: (
      name: string,
      where: string,
      error: unknown,
    ) => void,
  ) {}

  async call(
    name: string,
    method: string,
    values: unknown,
    options?: Parameters<typeof callMethod>[3],
  ) {
    const loaded = this.loaded.get(name);
    if (!loaded) {
      const plugin = sources.get(name);
      if (plugin && !this.on(name))
        throw Object.assign(new Error(pluginOffMessage(plugin.title)), {
          status: 409,
        });
    }
    return callMethod(loaded, method, values, options);
  }

  async environmentSources(agent: string) {
    const live = new Set<string>();
    for (const [name, plugin] of this.loaded) {
      if (plugin.stop.skipped) continue;
      if (plugin.wraps.some(([part]) => part === "agent.start"))
        live.add("plugin:" + name);
      if (plugin.environmentSources) {
        try {
          for (const source of await plugin.stop.invoke(
            plugin.environmentSources,
            agent,
          ))
            live.add(source);
        } catch (error) {
          if (!plugin.stop.signal.aborted)
            this.failed(name, "Environment sources", error);
        }
      }
    }
    return live;
  }
  // A reconnect can land while the previous build is still doing the same work.
  private readonly maintaining = new Map<string, Promise<void>>();
  maintenance(event: Maintenance) {
    if (event.type === "agent.cleanup") return this.runMaintenance(event);
    const key =
      event.type === "server.ready"
        ? event.type
        : `${event.type}:${event.environment}`;
    const pending = this.maintaining.get(key);
    if (pending) return pending;
    const run = this.runMaintenance(event).finally(() =>
      this.maintaining.delete(key),
    );
    this.maintaining.set(key, run);
    return run;
  }
  private async runMaintenance(event: Maintenance) {
    const pending: Promise<unknown>[] = [];
    await this.notify({
      ...event,
      waitUntil(work) {
        pending.push(work);
        void work.catch(() => {});
      },
    });
    for (const result of await Promise.allSettled(pending))
      if (result.status === "rejected") throw result.reason;
  }
  async notify(event: PluginEvent, agent?: FinishedScope) {
    const work: Promise<void>[] = [];
    for (const [name, plugin] of this.loaded) {
      if (plugin.stop.skipped) continue;
      const { signal } = plugin.stop;
      const scope = <T extends Pick<OpenAgent, "waitUntil">>(target: T) => ({
        ...target,
        waitUntil: (work: Promise<unknown>) =>
          target.waitUntil(plugin.stop.untilStopped(work)),
      });
      for (const listener of plugin.listeners.get(event.type) ?? [])
        work.push(
          plugin.stop
            .invoke(
              listener,
              "waitUntil" in event ? scope(event) : event,
              agent && scope(agent),
            )
            .catch((error: unknown) => {
              if (!signal.aborted) this.failed(name, event.type, error);
            }),
        );
    }
    await Promise.all(work);
  }

  address(key: string, request: (signal: AbortSignal) => BrowserRequest) {
    const name = pluginAddresses.get(key)?.name;
    const plugin = name ? this.loaded.get(name) : undefined;
    const handler = plugin?.addresses.get(key);
    const unavailable = () =>
      Response.json(
        {
          detail:
            name && !this.on(name)
              ? pluginOffMessage(sources.get(name)!.title)
              : "Plugin unavailable",
        },
        { status: 503 },
      );
    if (!plugin || !handler) return unavailable();
    const { signal } = plugin.stop;
    return plugin.stop
      .invoke(handler, request(signal))
      .catch((error: unknown) => {
        if (signal.aborted) return unavailable();
        throw error;
      });
  }

  /** Answer a request for one of the plugin's own routes, or null. */
  async handle(
    name: string,
    path: string,
    request: Request,
  ): Promise<Response | null> {
    const route = `${request.method} ${path}`;
    const plugin = this.loaded.get(name);
    const handler = plugin?.routes.get(route);
    if (!plugin || !handler) return null;
    try {
      const response = await plugin.stop.invoke(handler, request, path);
      if (!(response instanceof Response))
        throw new Error("Return a Response.");
      return response;
    } catch (error) {
      if (!plugin.stop.signal.aborted) this.failed(name, route, error);
      return Response.json(
        { detail: `${name}: ${text(error)}` },
        { status: 500 },
      );
    }
  }
}
