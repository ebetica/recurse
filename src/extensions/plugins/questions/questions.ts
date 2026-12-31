// Recurse's own questions for the user. An open one is its own Pi task: it holds no run,
// survives restarts, and Pi keeps only the first answer it is sent.

import {
  awaitWithContext,
  withAbortSignal,
} from "@earendil-works/chord/context";
import { defineSignal, defineTask } from "@earendil-works/pi-durable";
import { nullable, obj, str } from "@earendil-works/pi-schema";
import type { AgentTasks, PluginServer } from "recurse/plugin";
import { QUESTION_TASK, type Question, type answered } from "./contract";

/** Open, because signals stored by an earlier version have a field more. */
export const Answer = defineSignal({
  name: "recurse.question.answer",
  version: 1,
  schema: obj({ answer: nullable(str()) }, { open: true }),
});
const KEY = "answer";
const RETRY_MAX_MS = 60_000;

/** The message an answer becomes; the thread shows it as one line (web.ts). */
const answerText = ({ question, detail }: Question, answer: string) =>
  `Your question: ${question}\n${detail ? `Detail: ${detail.replaceAll("\n", "; ")}\n` : ""}Answer: ${answer}`;

/** An earlier version let agents ask questions of their own, without a handler. */
const withdrawn = (question: Partial<Question>) => !question.handler;

export function questionTask(
  agent: string,
  host: AgentTasks,
  act: NonNullable<typeof answered.type>,
  log: PluginServer["log"],
) {
  return defineTask<
    Question & { id: string },
    { phase: "ask" } | { phase: "answered"; failures: number },
    null
  >({
    name: QUESTION_TASK,
    version: 1,
    initial: () => ({ phase: "ask" }),
    phases: {
      ask: (_task, runtime, context) =>
        runtime.commit(
          () => ({
            status: "sleeping",
            signals: [Answer.key(KEY)],
            checkpoint: { phase: "answered", failures: 0 },
          }),
          context,
        ),
      answered: async ({ input, state: { checkpoint } }, runtime, context) => {
        const state = await runtime.readSignal(Answer, KEY, context);
        const answer = state?.kind === "value" ? state.value.answer : null;
        const { id } = input;
        const deliver = async (answer: string) => {
          const outcome = await act({ ...input, agent, answer });
          await host.reply(
            id,
            answerText(input, answer) + (outcome ? "\n" + outcome : ""),
          );
        };
        try {
          // A clear waits for this task, and the message for the clear.
          if (answer !== null && !withdrawn(input))
            await awaitWithContext(
              deliver(answer),
              withAbortSignal(runtime.signal, context),
            );
        } catch (error) {
          if (runtime.signal.aborted) throw error;
          log("durable_answer_failed", {
            cid: agent,
            question: id,
            error: String(error),
          });
          const failures = checkpoint.failures + 1;
          return runtime.sleepUntil(
            runtime.now() + Math.min(RETRY_MAX_MS, 500 * 2 ** failures),
            { phase: "answered", failures },
            context,
          );
        }
        await runtime.commit(
          () => ({
            status: "terminal",
            outcome: { status: "completed", result: null },
          }),
          context,
        );
      },
    },
    abort: (_task, runtime, context) =>
      runtime.commit(
        () => ({ status: "terminal", outcome: { status: "aborted" } }),
        context,
      ),
  });
}
