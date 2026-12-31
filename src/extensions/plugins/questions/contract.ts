// Names, inputs and stored task shape shared with question askers and the page.
import { part } from "recurse/plugin";
import type { OpenQuestion, Question } from "./methods";
export type { OpenQuestion, Question } from "./methods";
export { default as questions } from "./methods";

export const answered =
  part<
    (
      event: Question & { agent: string; id: string; answer: string },
    ) => Promise<string>
  >("questions.answered");
interface Control {
  readonly answer: string;
  readonly host?: string;
  readonly form?: unknown;
  readonly status: string;
  readonly action: string;
  readonly disabled: boolean;
  start(): Promise<boolean>;
  watch(): void;
  unwatch(): void;
}
export const control =
  part<
    (
      agent: string,
      question: OpenQuestion,
      paint: () => void,
    ) => Control | undefined
  >("questions.control");
export const QUESTION_TASK = "recurse.question";
/** The question a task holds while the user can still answer it. */
export function listedQuestion(task: {
  kind: string;
  input: unknown;
  state: { status: string; checkpoint?: unknown };
}): OpenQuestion | undefined {
  if (task.kind !== QUESTION_TASK || !(task.input as Question).handler) return;
  const { status, checkpoint } = task.state;
  const { phase, failures } = (checkpoint ?? {}) as {
    phase?: string;
    failures?: number;
  };
  if (phase !== "ask" && (status !== "sleeping" || failures)) return;
  const { handler: _, ...question } = task.input as Question & { id: string };
  return question;
}

export const ASKED = {
  output: [
    {
      type: "text" as const,
      text: "The user has the question. Go on with everything that doesn't depend on the answer, and end your turn only when nothing else is left. The answer arrives as a message, while you work or after.",
    },
  ],
};
