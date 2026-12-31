// A tool replay keeps the same task and id. Concurrent requests see earlier cards before asking again.
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { PluginServer, ToolCall } from "recurse/plugin";
import { questions, answered, listedQuestion, type Question } from "./contract";
import { requestPermissions } from "./permissions";
import { Answer, questionTask } from "./questions";

export default (plugin: PluginServer) => {
  const { provide, task, tasks, log } = plugin;
  const act = provide(answered, requestPermissions(plugin));
  const make = (agent: string) => questionTask(agent, tasks(agent), act, log);
  const answerQuestion = (agent: string, id: string, answer: string | null) =>
    tasks(agent).signal(
      (record) => {
        const question = listedQuestion(record);
        if (!question || question.id !== id) return false;
        if (answer !== null && !question.answers.includes(answer))
          throw Object.assign(new Error("choose one of the answers"), {
            status: 422,
          });
        return true;
      },
      Answer,
      "answer",
      { answer },
      answer !== null,
    );
  task(make, { open: listedQuestion, answer: answerQuestion });
  const list = async (agent: string) =>
    (await tasks(agent).list()).flatMap(
      ({ record }) => listedQuestion(record) ?? [],
    );
  const opening = new Map<string, Promise<void>>();
  const put = async (agent: string, question: Question, tool?: ToolCall) => {
    const { needs: _, ...fields } = question;
    for (const { record } of await tasks(agent).list()) {
      const open = listedQuestion(record);
      if (!open) continue;
      const { needs: _, ...input } = record.input as { needs?: string };
      if (isDeepStrictEqual(input, { ...fields, id: open.id })) return;
    }
    const key = tool?.key ?? "question";
    const id = tool
      ? await tool.api.memo(key, randomUUID(), tool.context)
      : randomUUID();
    const input = { ...question, id };
    if (tool)
      await tool.api.createTask(
        make(agent),
        input,
        { key, ownership: { kind: "conversation" }, background: true },
        tool.context,
      );
    else await tasks(agent).start(make(agent), input);
  };
  provide(questions, {
    ask: async (
      { agent, question, handler = { name: "", data: null }, ...fields },
      tool,
    ) => {
      const previous = opening.get(agent) ?? Promise.resolve();
      const pending = previous
        .catch(() => undefined)
        .then(() =>
          put(
            agent,
            {
              ...fields,
              question: question.replace(/\s+/g, " ").trim(),
              handler,
            },
            tool,
          ),
        );
      opening.set(agent, pending);
      try {
        await pending;
        return { ok: true };
      } finally {
        if (opening.get(agent) === pending) opening.delete(agent);
      }
    },
    list: async ({ agent }) => ({ questions: await list(agent) }),
    answer: async ({ agent, question: id, answer }) => {
      const ok = await answerQuestion(agent, id, answer);
      if (!ok)
        throw Object.assign(new Error("This question is already closed."), {
          status: 404,
        });
      return { ok };
    },
  });
};
