// One Settings check at a time; each open agent and its side conversations
// share their script connections until idle. OAuth notices survive a restart.
import { join } from "node:path";
import { section } from "@earendil-works/pi-durable";
import type { Agent, PluginServer } from "recurse/plugin";
import { CodemodeJournalDoc } from "recurse/mcp-server";
import { TaskSet } from "recurse/utils";
import { answered, ASKED, questions } from "recurse/questions";
import { mcp } from "./contract";
import { McpServers } from "./mcp";
import { McpChecks } from "./mcp_checks";
import { MCP_FILE_NAME } from "./mcp_config";
import { deliverMcpSignIns } from "./mcp_sign_in";
import { registerMcpServerRoutes } from "./routes";
import { operations } from "./operations";
import {
  SIGN_IN_HANDLER,
  SIGNED_IN,
  signInAnswered,
  signInQuestion,
} from "./sign_in_question";

export default function (plugin: PluginServer) {
  const { agentDir, signal, waitUntil, wrap, use, providerFetch, log } = plugin;
  const configPath = join(agentDir, MCP_FILE_NAME);
  const tasks = new TaskSet(() => log("mcp_check_failed", {}));
  const checks = new McpChecks({
    configPath,
    temporaryRoot: plugin.instanceDir,
    trashDir: plugin.trashDir,
    env: Object.fromEntries(
      Object.entries(plugin.instanceEnv).flatMap(([key, value]) =>
        value === undefined ? [] : [[key, value]],
      ),
    ),
    tasks,
    signal,
    providerFetch,
  });
  signal.addEventListener("abort", () => waitUntil(tasks.drain()));
  const resume = (name?: string) =>
    deliverMcpSignIns(
      configPath,
      name,
      (server) => checks.check(server),
      async (server) => {
        const cards = use(questions);
        if (signal.aborted || !cards) return false;
        const { agents: waiting, complete } = plugin.withQuestions();
        const attempts = await Promise.allSettled(
          waiting.map(async (agent) => {
            const open = await cards.list({ agent });
            for (const question of open.questions)
              if (!signal.aborted && question.signInTo === server)
                await cards.answer({
                  agent,
                  question: question.id,
                  answer: SIGNED_IN,
                });
          }),
        );
        for (const attempt of attempts)
          if (attempt.status === "rejected") throw attempt.reason;
        return !signal.aborted && complete;
      },
      () => log("mcp_sign_in_notice_failed", {}),
    );
  plugin.on("agents.ready", () => resume());
  const methods = operations({
    agentDir,
    checks,
    mutate: plugin.mutate,
    notice: (name) => waitUntil(resume(name)),
  });
  plugin.provide(mcp, methods);
  registerMcpServerRoutes(plugin.route, methods);
  wrap(
    answered,
    (next) => (event) =>
      event.handler.name === SIGN_IN_HANDLER
        ? signInAnswered(event.handler.data, event.answer)
        : next(event),
  );

  const available = new WeakMap<
    Agent,
    Awaited<ReturnType<McpServers["tools"]>>
  >();
  const sessions = new Map<string, McpServers>();
  wrap("agent.open", (next) => async (agent) => {
    await next(agent);
    if (agent.signal.aborted || signal.aborted) return;
    const cid = agent.id;
    const servers = new McpServers({
      configPath,
      scope: agent.scope,
      environment: agent.scope,
      report: () => log("durable_mcp_report", { cid }),
      status: (server, state, reason) =>
        log("durable_mcp_status", { cid, server, state, reason }),
      providerFetch,
    });
    sessions.set(cid, servers);
    const close = () => {
      if (sessions.get(cid) === servers) sessions.delete(cid);
      available.delete(agent);
      const closing = servers.close();
      agent.waitUntil(closing);
      waitUntil(closing);
    };
    signal.addEventListener("abort", close, {
      once: true,
      signal: agent.signal,
    });
    agent.signal.addEventListener("abort", close, { once: true, signal });
    plugin.scripts(agent, {
      prepare: async (code) => {
        available.set(agent, await servers.tools(code));
      },
      idle: () => servers.close(),
      finish: async (result, { api, context }) => {
        if (!servers.needsSignIn()) return;
        const cards = use(questions);
        if (!cards) return;
        const journal = await api.snapshot(
          CodemodeJournalDoc,
          api.taskId,
          context,
        );
        const lookups: string[] = [];
        for (const { global } of journal?.entries ?? []) {
          if (global?.name !== "api" || !Array.isArray(global.args)) continue;
          for (const arg of global.args) {
            const name =
              arg && typeof arg === "object" && "namespace" in arg
                ? arg.namespace
                : arg;
            if (typeof name === "string") lookups.push(name);
          }
        }
        const requests = servers.signInRequests(result, lookups);
        if (!requests.length) return;
        for (const server of requests)
          await cards.ask(
            { agent: cid, ...signInQuestion(server) },
            { api, context, key: `sign-in ${encodeURIComponent(server)}` },
          );
        return {
          ...result,
          output: [
            ...(result.output ?? []),
            {
              type: "text",
              text: `\nMCP sign-in requested for ${requests.join(", ")}.`,
            },
            ...ASKED.output,
          ],
        };
      },
    });
  });
  wrap("agent.tools", (next) => (agent) => [
    ...next(agent),
    ...(available.get(agent) ?? []),
  ]);
  wrap("agent.prompt", (next) => (agent) => [
    ...next(agent),
    section(
      "mcp_servers",
      async () => (await sessions.get(agent.id)?.section()) || undefined,
      { tag: true },
    ),
  ]);
  wrap("tool.call", (next) => async (call, agent) => {
    const changed = await next(call, agent);
    if (call.name !== "codemode" || call.parent || !call.result) return changed;
    const unavailable = await sessions.get(agent.root)?.unavailable();
    if (!unavailable) return changed;
    const result = changed?.result ?? call.result;
    return {
      ...changed,
      result: {
        ...result,
        output: [
          ...(result.output ?? []),
          { type: "text", text: `\n${unavailable}` },
        ],
      },
    };
  });
}
