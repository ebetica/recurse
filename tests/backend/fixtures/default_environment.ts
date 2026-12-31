import { mkdtemp, readdir, stat } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type AssistantMessage,
  type ToolCall,
} from "@earendil-works/pi-ai";
import { buildApp, WebLogSink } from "../../../src/web/app";
import { until } from "./durable_host/host";
import { machineClient, serverIdentity } from "./environment";
import { seedPiModelList } from "../pi_model_list_fixture";
import { appWorld } from "../web_app_support";

export const TOKEN = "rmt_test-token-0123456789abcdef";
export const cleanup: (() => unknown)[] = [];

export async function runCleanup() {
  for (const step of cleanup.splice(0).reverse()) await step();
}

export const step = (
  name: string,
  args: ToolCall["arguments"],
): AssistantMessage =>
  fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });

const textOf = (content: unknown) =>
  typeof content === "string"
    ? content
    : (content as { text?: string }[]).map((part) => part.text ?? "").join("");

export const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  );

export async function serve(env: Record<string, string | undefined>) {
  const app = await buildApp({ env, sink: new WebLogSink(() => {}) });
  const faux = fauxProvider({ tokensPerSecond: 1_000_000 });
  const models = createModels();
  models.setProvider(faux.provider);
  app.instance.durable.deps.models = models;
  app.instance.durable.deps.settings = () => ["faux/faux-1", "off"];
  const running = await app.serve({ port: 0 });
  const stop = async () => {
    await running.close();
    await app.instance.shutdown();
  };
  cleanup.push(stop);
  await until(() => app.instance.lifecycle.readinessSnapshot().ready, 30_000);
  const turn = async (
    cid: string,
    answers: AssistantMessage[],
    text = "work",
  ) => {
    const results: string[] = [];
    faux.setResponses([
      ...answers.map((answer) => (context: { messages: unknown[] }) => {
        const last = context.messages.findLast(
          (message) => (message as { role: string }).role !== "system",
        ) as { role: string; content: unknown };
        if (last.role === "toolResult") results.push(textOf(last.content));
        return answer;
      }),
      (context: { messages: unknown[] }) => {
        results.push(
          textOf((context.messages.at(-1) as { content: unknown }).content),
        );
        return fauxAssistantMessage("done");
      },
    ]);
    await app.instance.durable.send(cid, text, `r${Date.now()}`);
    await until(
      () =>
        app.instance.durable.metadata(cid).status === "idle" &&
        results.length === answers.length,
      30_000,
    );
    return results;
  };
  return { app, running, stop, turn };
}

export async function serveWithDefault(address: string) {
  const { root, env } = appWorld();
  seedPiModelList(join(root, "data", "config"));
  const setup = await serve(env);
  await fetch(`${setup.running.url}/api/v1/environments`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ label: "m1", address, token: TOKEN }),
  });
  const serverId = await serverIdentity(setup.app.instance.durable);
  await setup.stop();
  const app = await serve({ ...env, RECURSE_DEFAULT_ENVIRONMENT: "m1" });
  await until(async () => {
    const overview = (await (
      await fetch(`${app.running.url}/api/v1/environments`)
    ).json()) as { environments: { label: string; status: string }[] };
    return overview.environments.some(
      (row) => row.label === "m1" && row.status === "connected",
    );
  }, 30000);
  return {
    app,
    get client() {
      return machineClient(app.app.instance.durable, "m1");
    },
    env,
    root,
    serverId,
  };
}

export async function filesUnder(
  dir: string,
  suffix: string,
): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(dir, {
    recursive: true,
    withFileTypes: true,
  }).catch(() => []))
    if (entry.isFile() && entry.name.endsWith(suffix))
      found.push(join(entry.parentPath, entry.name));
  return found;
}

export async function spawnEnvironment(extra: Record<string, string>) {
  const environmentDir = await mkdtemp(join(tmpdir(), "default-environment-"));
  const probe = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: { data() {} },
  });
  const port = String(probe.port);
  probe.stop(true);
  const child = Bun.spawn(
    [
      process.execPath,
      "src/plugin_command.ts",
      "serve",
      "--port",
      port,
      "--host",
      "127.0.0.1",
      "--data",
      environmentDir,
    ],
    {
      stdout: "pipe",
      stderr: "inherit",
      env: { ...process.env, ...extra, RECURSE_ENVIRONMENT_TOKEN: TOKEN },
    },
  );
  cleanup.push(() => {
    child.kill("SIGCONT");
    child.kill("SIGKILL");
  });
  const reader = child.stdout.getReader();
  let printed = "";
  while (!/Address: \S+/u.test(printed)) {
    const { value, done } = await reader.read();
    if (done) break;
    printed += new TextDecoder().decode(value);
  }
  const address = printed
    .match(/Address: (\S+)/u)![1]!
    .replace(hostname(), "127.0.0.1");
  return { child, address, environmentDir };
}
