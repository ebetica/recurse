import { mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { retire } from "../../../../src/utils/trash";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { type Fixture, type Routes } from "../fixture";

const SERVE = resolve(import.meta.dir, "../../../../src/plugin_command.ts");

const demoLauncher = (state: string) => `
const state = ${JSON.stringify(state)};
export async function start(input) {
  const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = listener.port;
  listener.stop(true);
  const serve = Bun.spawn(
    [process.execPath, ${JSON.stringify(SERVE)},"serve", "--plain", "--port", String(port), "--data", state + "/" + input.name],
    { env: { ...process.env, RECURSE_ENVIRONMENT_TOKEN: input.token, RECURSE_ENVIRONMENT_TOKEN_ONCE: "1" }, detached: true, stdio: ["ignore", "ignore", "ignore"] },
  );
  serve.unref();
  await Bun.write(state + "/" + input.name + ".pid", String(serve.pid));
  return { address: "http://127.0.0.1:" + port };
}
export async function stop(input) {
  const pid = Number(await Bun.file(state + "/" + input.name + ".pid").text().catch(() => "0"));
  if (pid) try { process.kill(-pid, "SIGKILL"); } catch {}
}
`;

const brokenLauncher = `
export async function start() { throw new Error("no capacity in us-east"); }
export async function stop() {}
`;

export function routes(fx: Fixture): Routes {
  const { instance, rootAgentId } = fx;
  const { script, sayDurable } = fx.agents;
  let state: string | null = null;
  const run = async (cid: string, title: string, launcher: string) => {
    await instance.create.create({
      cid,
      title,
      parent: rootAgentId(),
      environment: `new:${launcher}`,
    });
    script(cid);
    await sayDurable(cid, "Show the working folder", "Done.", [
      fauxAssistantMessage([fauxToolCall("bash", { command: "pwd" })], {
        stopReason: "toolUse",
      }),
    ]);
  };
  return {
    "environment-picture": async ({ label, move }) => {
      const cid = "picture-move";
      const show = () =>
        sayDurable(cid, "Show the picture", "![plot](picture.svg)");
      if (move) {
        await sayDurable(cid, "Move here", "Moved", [
          fauxAssistantMessage(
            [fauxToolCall("chdir", { directory: ".", environment: "local" })],
            { stopReason: "toolUse" },
          ),
        ]);
      } else if (label) {
        await instance.create.create({
          cid,
          title: "Pictures",
          environment: String(label),
        });
        const picture = (environment: string, width: number) =>
          fauxToolCall("write", {
            environment,
            path: "picture.svg",
            content: `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="20"/>`,
          });
        await sayDurable(cid, "Publish the picture", "Published", [
          fauxAssistantMessage(
            [picture(String(label), 20), picture("local", 40)],
            { stopReason: "toolUse" },
          ),
          fauxAssistantMessage(
            [fauxToolCall("publish", { paths: ["picture.svg"] })],
            { stopReason: "toolUse" },
          ),
        ]);
        await show();
      } else await show();
      return { cid };
    },
    "seed-launched": async () => {
      state = await mkdtemp(join(tmpdir(), "browser-launched-"));
      const dir = join(process.env.PI_CODING_AGENT_DIR!, "launchers");
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "demo.ts"), demoLauncher(state));
      await writeFile(join(dir, "broken.ts"), brokenLauncher);
      await run("launched-demo", "Build box", "demo");
      await run("launched-broken", "Release check", "broken");
      return { demo: "demo-launched-demo", broken: "broken-launched-broken" };
    },
    "stop-launched": async () => {
      if (state === null) return {};
      for (const file of await readdir(state))
        if (file.endsWith(".pid"))
          try {
            process.kill(
              -Number(await readFile(join(state, file), "utf8")),
              "SIGKILL",
            );
          } catch {}
      retire(state, join(tmpdir(), ".trash"));
      state = null;
      return {};
    },
  };
}
