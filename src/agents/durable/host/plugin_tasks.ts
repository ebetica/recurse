// Pi owns task storage, scheduling and retries. Task signals share the agent's
// admission order with clear, so a stale id can't reach a new conversation.
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { TaskInspection, TaskId } from "@earendil-works/pi-durable";
import type { AgentTasks, PluginServer } from "../../../plugin";
import type { OpenQuestion } from "../../../shared/conversation_view";
import { taskQuestions } from "../../../extensions/plugins/own";
import type { Opened } from "./open";
import type { DurableHost } from "./host";
import { answerRequest } from "../../../shared/message_origins";
import { syncAgent } from "./send";

/** Keep waiting records across plugin changes, without calling plugins on every page read. */
export function questionTasks(host: DurableHost, opened: Opened) {
  const waiting = new Map<TaskId, TaskInspection["record"]>();
  const listed = new Map<
    TaskId,
    {
      card: OpenQuestion;
      hidden: boolean;
      answer: NonNullable<Parameters<PluginServer["task"]>[1]>["answer"];
    }
  >();
  const update = (record: TaskInspection["record"]) => {
    if (!record.background) return;
    const { id, state } = record;
    const asks = taskQuestions(opened.registry.snapshot().task(record.kind));
    const question = asks?.open(record);
    if (question || state.status === "sleeping") waiting.set(id, record);
    else waiting.delete(id);
    if (!asks || !question) {
      listed.delete(id);
      return;
    }
    const { needs, ...card } = question;
    const hidden = !!needs && !host.ownPlugins?.titleOf(needs);
    listed.set(id, { card, hidden, answer: asks.answer });
    return card;
  };
  return {
    listed,
    update,
    refresh() {
      if (!opened.parent) opened.activity.pluginsChanged();
      if (!waiting.size) return false;
      for (const record of waiting.values()) update(record);
      return true;
    },
  };
}

export function pluginTasks(host: DurableHost, cid: string): AgentTasks {
  const open = () => {
    const record = host.deps.load(cid, ["backend", "side_of"]);
    if (!host.owns(record))
      throw Object.assign(new Error("Agent not found"), { status: 404 });
    if (record?.side_of)
      throw Object.assign(new Error("Choose a main conversation."), {
        status: 422,
      });
    return host.open(cid);
  };
  return {
    list: async () => (await (await open()).harness.inspect(context)).tasks,
    start: (task, input) =>
      host.serial(cid, async () => {
        const { conversation } = await open();
        await conversation.commit(async (tx) => {
          await tx.createTask(task, input, {
            ownership: { kind: "conversation" },
            background: true,
          });
        }, context);
      }),
    signal: async (select, token, key, value, admit) => {
      return host.serial(cid, async () => {
        const { harness, conversation } = await open();
        if (host.owners.get(cid)?.clear) return false;
        const found = (await harness.inspect(context)).tasks.find(
          ({ record }) => select(record),
        );
        if (!found) return false;
        if (admit) {
          await host.deps.admitReply?.(cid);
          await syncAgent(host, cid, harness, conversation);
        }
        return (
          (await harness.signal(
            found.record.id,
            token,
            key,
            value,
            context,
          )) === "delivered"
        );
      });
    },
    allow: async (id, added, duration) => {
      const opened = await host.owners.get(cid)?.current;
      if (!opened) throw new Error("Agent closed before the answer arrived.");
      if (!["once", "always", "tree"].includes(duration))
        throw new Error("Unknown permission duration.");
      const { tasks } = await opened.harness.inspect(context);
      const registry = opened.registry.snapshot();
      if (
        !tasks.some(
          ({ record }) =>
            record.conversationId === opened.conversation.id &&
            record.state.status !== "terminal" &&
            taskQuestions(registry.task(record.kind)),
        )
      )
        throw new Error("No unfinished question for this agent.");
      await opened.permissionAnswer(id, added, duration, context);
    },
    reply: async (id, text) => {
      if ((await host.deps.answered!(cid, answerRequest(id), text)) === null)
        throw new Error("the agent did not take the answer");
    },
  };
}
