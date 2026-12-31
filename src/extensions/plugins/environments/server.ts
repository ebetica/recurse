// Connect paired computers and reserve machines launched for new agents.
import { join } from "node:path";
import type { PluginServer, Points } from "recurse/plugin";
import { withFileLock } from "recurse/files";
import {
  asConnection,
  ConfiguredEnvironments,
  type EnvironmentClient,
} from "./index";
import { registerEnvironmentRoutes } from "./routes";

type Place = ReturnType<Points["environments"]>[number];
function configured(
  source: ConfiguredEnvironments,
  label: string,
  client?: EnvironmentClient,
): Place {
  return {
    label,
    launcher: source.launcherOf(label),
    pairing: client?.pairing,
    ready: () => source.ready(label),
    state() {
      const state = client?.state;
      if (state?.state !== "connected")
        return {
          connected: false,
          connecting: state?.state === "connecting",
          canStart: source.canStart(label),
          reason: !state
            ? "not started"
            : state.state === "connecting"
              ? "connecting"
              : state.reason,
        };
      const { data, agents, install } = state.welcome;
      return { connected: true, data, agents, install, session: state.welcome };
    },
    connection: (agent, token) =>
      asConnection(client!.connection(agent, token)),
    release: (agent) => client?.release(agent),
    // A reply, even “not ours”, settles recovery. A lost reply does not.
    stopGroup: async (pgid, agent) => {
      await client!.stopGroup(pgid, agent);
      return true;
    },
  };
}

function supply(source: ConfiguredEnvironments, wrap: PluginServer["wrap"]) {
  const cache = new WeakMap<EnvironmentClient, Place>();
  wrap("environments", (next) => (recovery) => {
    const list = [...next(recovery)];
    if (recovery && source.removed(recovery.label)) recovery.removed();
    for (const label of source.places()) {
      const client = source.has(label) ? source.client(label) : undefined;
      const place =
        (client && cache.get(client)) || configured(source, label, client);
      if (client) cache.set(client, place);
      list.push(place);
    }
    return list;
  });
  wrap("environment.exists", (next) => async (spec) => {
    if (source.launcherOf(spec)) return source.exists(spec);
    return (await source.exists(spec)) || next(spec);
  });
  wrap("environment.place", (next) => async (spec, agent, settled) => {
    if (
      source.launcherOf(spec) ||
      (spec.startsWith("new:") && (await source.exists(spec)))
    ) {
      void settled.then(() => source.settle(agent));
      return source.place(spec, agent);
    }
    return next(spec, agent, settled);
  });
}

export default async function (plugin: PluginServer) {
  const { agentDir, signal, agents, environmentsChanged } = plugin;
  const file = join(agentDir, "machines.json");
  await withFileLock(file, async () => {
    signal.throwIfAborted();
    const source = await ConfiguredEnvironments.load(agentDir, {
      supplier: plugin.environmentSupplier,
      onRequest: plugin.agentRequest,
      onConnected: environmentsChanged,
      liveAgents: () => agents()?.map((row) => row.id) ?? null,
      placed: (label) =>
        agents()
          ?.filter((row) => row.id !== "_home" && row.environment === label)
          .map((row) => row.id)
          .sort() ?? [],
      launchers: {
        env: plugin.instanceEnv,
        dir: join(agentDir, "launchers"),
        connection: async () => {
          const local = await plugin.connection("local");
          if (!local) throw new Error("Local connection unavailable");
          return local.connection;
        },
      },
      log: plugin.log,
      worktreeMembership: () =>
        agents()?.filter((row) => row.id !== "_home") ?? null,
    });
    if (signal.aborted) {
      source.close();
      return;
    }
    signal.addEventListener(
      "abort",
      () => {
        if (signal.reason === "server shutdown") source.close();
        else plugin.waitUntil(withFileLock(file, () => source.shutdown()));
      },
      { once: true },
    );
    source.onChange(environmentsChanged);
    supply(source, plugin.wrap);
    registerEnvironmentRoutes(plugin.route, source);
    plugin.on("agent.cleanup", ({ agent }) => source.reap(agent));
    plugin.on("agent.deleted", () => {
      source.sweepWorktrees();
      source.stopUnused();
    });
    plugin.on("agent.finished", () => source.stopUnused());
  });
}
