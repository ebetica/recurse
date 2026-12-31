import { pluginApi } from "../durable_host/plugin_api";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels, fauxProvider } from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { setSafetyReviewOff } from "../../../../src/safety/durable";
import { buildInstance, type Instance } from "../../../../src/agents/instance";
import { Config } from "../../../../src/config";
import { retire, sweep } from "../../../../src/utils/trash";
import { until } from "../durable_host/host";
import { seedPiModelList } from "../../pi_model_list_fixture";

const roots: string[] = [];
const live: Instance[] = [];
export async function closeInstances() {
  while (live.length) await live.pop()!.shutdown();
  const trash = join(tmpdir(), `instance-test-trash-${process.pid}`);
  for (const root of roots) retire(root, trash);
  sweep(trash, roots.length);
  roots.length = 0;
}

export function repositories({ config: { paths }, durable }: Instance) {
  return {
    artifactsDir: paths.ARTIFACTS_DIR,
    trashDir: paths.TRASH_DIR,
    home: () => durable.home(),
  };
}

export function world() {
  const root = mkdtempSync(join(tmpdir(), "instance-test-"));
  roots.push(root);
  const target = join(root, "target");
  mkdirSync(target);
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env))
    if (v !== undefined && k !== "RECURSE_SELF_DEPLOY") env[k] = v;
  Object.assign(env, {
    CHAT_DATA_DIR: join(root, "data"),
    HOME: join(root, "home"),
    RECURSE_HOME: join(root, "settings"),
    CHAT_REPO_URL: target,
    PI_BG_SHELL: "0",
  });
  delete env.PI_CODING_AGENT_DIR;
  delete env.RECURSE_SAFETY_DIR;
  return { root, env };
}

export async function build(
  env: Record<string, string>,
  { config = new Config({ env }), logs = [] as string[] } = {},
): Promise<Instance> {
  const instance = await buildInstance({
    config,
    sink: {
      write: (r) =>
        void logs.push(
          [r.name, r.message, r.exception].filter(Boolean).join(" "),
        ),
    },
  });
  instance.durable.deps.pluginApi = pluginApi;
  live.push(instance);
  return instance;
}

export async function ready(instance: Instance, ms = 30_000) {
  await instance.start();
  await until(() => instance.lifecycle.readinessSnapshot().ready, ms);
}

export async function buildFaux(env: Record<string, string>) {
  seedPiModelList(join(env.CHAT_DATA_DIR!, "config"));
  const logs: string[] = [];
  const faux = fauxProvider({ tokensPerSecond: 20_000 });
  const models = createModels();
  models.setProvider(faux.provider);
  const create = async () => {
    const instance = await build(env, { logs });
    instance.durable.deps.models = models;
    instance.durable.deps.settings = () => ["faux/faux-1", "off"];
    return instance;
  };
  return { instance: await create(), faux, logs, rebuild: create };
}

export async function reviewOff(instance: Instance, cid: string) {
  const { rev } = instance.conversations.writeSafety(
    cid,
    true,
    Date.now() / 1000,
  )!;
  const opened = await instance.durable.open(cid);
  await setSafetyReviewOff(opened.conversation, true, BACKGROUND_CONTEXT, rev);
  return opened;
}
