// Hosts without the page still dispatch plugin requests through the real v1 handlers.
import type { DurableHost } from "../../../../src/agents/durable/host";
import { createConfig } from "../../../../src/config";
import { PushNotifications } from "../../../../src/push_notifications";
import { registerEffortLevelsRead } from "../../../../src/web/settings";
import { registerSettings } from "../../../../src/web/api_v1/settings";
import { settingsAccess } from "../../../../src/web/route_audience";
import { registerShowFiles } from "../../../../src/web/api_v1/files";
import { inProcess } from "../../../../src/web/api_v1/plugins";
import type { Resources } from "../../../../src/web/api_v1/resources";
import {
  agentReads,
  registerAgentRead,
} from "../../../../src/web/api_v1/routes";
import {
  callerPermissions,
  readableBy,
} from "../../../../src/web/permission_checks";
import { type Exchange, Router } from "../../../../src/web/router";

export function pluginApi(durable: DurableHost) {
  const router = new Router();
  const { config, load } = durable.deps;
  const resources: Resources = {
    durable,
    get config() {
      if (!config) throw new Error("This host has no Settings");
      return config;
    },
    load,
    requireReady: () => {},
    readable: (ex) => readableBy(ex, load),
    caller: (ex) => callerPermissions(ex, load),
    launcherOf: (label) => durable.places.launcherOf(label),
  };
  const visible = (ex: Exchange, id: string) =>
    resources.readable(ex)?.(id) === false ? null : load(id);
  registerShowFiles(router, resources);
  registerAgentRead(router, agentReads(durable), visible);
  const settings =
    config ??
    createConfig({
      env: { ...process.env, CHAT_DATA_DIR: durable.deps.dataDir },
    });
  registerEffortLevelsRead(router, settings);
  registerSettings(router, {
    config: settings,
    sidebar: durable.deps.sidebarScript!,
    notifications: new PushNotifications({
      directory: async () => durable.deps.piAgentDir,
      spawn: () => {},
      log: (event, fields) => durable.deps.log(event, fields),
    }),
    mutate: (work) => work(),
    access: (ex) => settingsAccess(ex, undefined, settings),
  });
  return inProcess(router);
}
