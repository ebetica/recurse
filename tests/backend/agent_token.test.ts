import { expect, test } from "bun:test";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { LiveDoc } from "@earendil-works/pi-durable";
import { setSafetyReviewOff } from "../../src/extensions/core/safety/durable";
import { buildApp, WebLogSink } from "../../src/web/app";
import {
  agentTokenIn,
  agentTokenPath,
  ensureAgentToken,
} from "../../src/auth/agent_token";
import { until } from "./fixtures/durable_host/host";
import { seedPiModelList } from "./pi_model_list_fixture";
import { appWorld } from "./web_app_support";

test("an agent's tools act as that agent with its own token", async () => {
  const { root, env } = appWorld({ password: true });
  seedPiModelList(join(root, "data", "config"));
  const data = env.CHAT_DATA_DIR!;
  const app = await buildApp({ env, sink: new WebLogSink(() => {}) });
  const faux = fauxProvider({ tokensPerSecond: 1_000_000 });
  const tool = resolve(import.meta.dir, "../../tools/subagent.ts");
  const models = createModels();
  models.setProvider(faux.provider);
  app.instance.durable.deps.models = models;
  app.instance.durable.deps.settings = () => ["faux/faux-1", "off"];
  const running = await app.serve({ port: 0 });
  const readAgentToken = async (dir: string, cid: string) =>
    agentTokenIn(
      await readFile(agentTokenPath(dir, cid), "utf8").catch(() => ""),
      cid,
    );
  try {
    await until(() => app.instance.lifecycle.readinessSnapshot().ready);
    const { token: operatorToken } = await Bun.file(
      join(data, "server.json"),
    ).json();
    await writeFile(
      join(data, "server.json"),
      JSON.stringify({
        token: operatorToken,
        port: Number(new URL(running.url).port),
      }),
    );
    const peer = String(
      (await app.instance.create.create({ title: "Peer", muted: true })).id,
    );
    const sender = String(
      (await app.instance.create.create({ title: "Sender", muted: true })).id,
    );
    const opened = await app.instance.durable.open(sender);
    await setSafetyReviewOff(opened.conversation, true, BACKGROUND_CONTEXT);
    await app.instance.durable.open(peer);
    const minted = await ensureAgentToken(data, sender);
    const release = join(root, "release");
    faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("bash", {
            command: `printf 'echo=%s\\n' "$(printf '%s' ${minted} | rev | rev)"; while [ ! -f ${release} ]; do sleep 0.05; done; bun ${tool} send ${peer} "hello-from-sender"`,
          }),
        ],
        { stopReason: "toolUse" },
      ),
      ...Array.from({ length: 4 }, () => fauxAssistantMessage("done")),
    ]);
    const sent = await fetch(
      `${running.url}/api/v1/agents/${sender}/messages`,
      {
        method: "POST",
        headers: {
          "x-loopback-token": String(operatorToken),
          "x-recurse-bundled-tool": "subagent",
          "content-type": "application/json",
        },
        body: JSON.stringify({ text: "go" }),
      },
    );
    expect(sent.status).toBe(200);
    const live = async () =>
      JSON.stringify(
        await opened.harness.snapshot(
          LiveDoc,
          opened.conversation.id,
          BACKGROUND_CONTEXT,
        ),
      );
    await until(async () => (await live()).includes("echo=[redacted]"));
    expect(await live()).not.toContain(minted);
    await writeFile(release, "go");
    const transcript = (cid: string) =>
      readFile(
        join(data, "conversations", cid, "durable", "transcript.txt"),
        "utf8",
      ).catch(() => "");
    await until(async () =>
      (await transcript(peer)).includes("hello-from-sender"),
    );
    expect(await transcript(peer)).toContain(`[recurse-from: ${sender}]`);
    await until(
      async () =>
        app.instance.durable.metadata(sender).status === "idle" &&
        (await transcript(sender)).includes("echo=[redacted]"),
    );
    expect(await readAgentToken(data, sender)).toBe(minted);
    expect(minted).toStartWith("rat_");
    const output = (await transcript(sender))
      .split("tool result bash")
      .slice(1)
      .join("");
    expect(output).not.toContain(minted);

    const call = (headers: Record<string, string>) =>
      fetch(`${running.url}/api/subagent-tool/conversations`, {
        headers: { "x-recurse-bundled-tool": "subagent", ...headers },
      });
    expect((await call({ "x-loopback-token": minted })).status).toBe(200);
    const forged = await call({
      "x-loopback-token": minted,
      "x-recurse-agent": peer,
    });
    expect(forged.status).toBe(403);
    expect(await forged.json()).toEqual({
      detail: "x-recurse-agent does not match the agent token",
    });
    const borrowed = await call({
      "x-loopback-token": String(operatorToken),
      "x-recurse-agent": sender,
    });
    expect(borrowed.status).toBe(403);
    expect(
      (await call({ "x-loopback-token": String(operatorToken) })).status,
    ).toBe(200);

    const reaped = await fetch(`${running.url}/api/conversations/${sender}`, {
      method: "DELETE",
      headers: {
        "x-loopback-token": String(operatorToken),
        "x-recurse-bundled-tool": "subagent",
      },
    });
    expect(reaped.status).toBeLessThan(300);
    await until(async () => (await readAgentToken(data, sender)) === null);
    const revoked = await call({ "x-loopback-token": minted });
    expect(revoked.status).toBe(401);
    expect(await revoked.json()).toEqual({
      detail: "invalid or revoked agent token",
    });
  } finally {
    await running.close();
    await app.instance.shutdown();
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);
