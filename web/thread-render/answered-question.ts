// The line an answered question leaves in the thread.
import { html, nothing, type TemplateResult } from "lit";

/** The message an answer becomes (src/extensions/plugins/questions/questions.ts). */
const ANSWERED = /^Your question: (.+)\n(?:Detail: (.+)\n)?Answer: ([\s\S]+)$/u;

export function answeredQuestion(text: string): TemplateResult | null {
  const [, question, detail, answer] = ANSWERED.exec(text) ?? [];
  return question && answer
    ? html`<span class="question-answered" title=${detail ?? nothing}
        >${question} <strong>${answer}</strong></span
      >`
    : null;
}
