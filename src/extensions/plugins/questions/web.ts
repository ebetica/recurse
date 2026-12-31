// Cards for a conversation's open questions, docked above the message box.
import { html, nothing, render } from "lit";
import { guard } from "lit/directives/guard.js";
import { ref } from "lit/directives/ref.js";
import { repeat } from "lit/directives/repeat.js";
import type { PluginWeb } from "recurse/plugin";
import { control, type OpenQuestion } from "./contract";

const STYLES: Record<string, string> = {
  "Allow once": "primary",
  Deny: "danger",
};

function card(
  agent: string,
  question: OpenQuestion,
  blocked: string,
  make: NonNullable<typeof control.type>,
  request: PluginWeb["fetch"],
) {
  const title = `question-${agent}-${question.id}`;
  let sending = "";
  let error = "";
  let node: HTMLElement;
  const moved = () => !!node.closest("#question-dock.moved");
  const send = async (answer: string) => {
    if (sending || moved()) return;
    sending = answer;
    error = "";
    paint();
    try {
      const response = await request(
        new URL(
          `/api/conversations/${encodeURIComponent(agent)}/answer`,
          location.origin,
        ),
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ question: question.id, answer }),
          signal: AbortSignal.timeout(30_000),
        },
      );
      if (response.ok) return;
      const { detail } = (await response.json()) as { detail?: unknown };
      error = typeof detail === "string" ? detail : "Try again.";
    } catch {
      error = "Check your connection and try again.";
    }
    sending = "";
    error = `Couldn’t send your answer. ${error}`;
    paint();
  };
  const signIn = blocked ? undefined : make(agent, question, () => paint());
  const answers = signIn
    ? question.answers.filter((answer) => answer !== signIn.answer)
    : question.answers;
  const paint = () => {
    const status =
      blocked ||
      error ||
      (sending && `Sending: ${sending}…`) ||
      signIn?.status ||
      "";
    render(
      html`<div role="group" aria-labelledby=${title}>
          <strong id=${title}>${question.question}</strong>
          ${question.detail
            ? html`<ul class="question-detail">
                ${question.detail
                  .split("\n")
                  .map((item) => html`<li>${item}</li>`)}
              </ul>`
            : nothing}
          ${question.reason
            ? html`<div>The agent’s reason: ${question.reason}</div>`
            : nothing}
          ${signIn?.host ? html`<bdi>${signIn.host}</bdi>` : nothing}
        </div>
        ${signIn?.form ?? nothing}
        ${blocked
          ? nothing
          : html`<div class="question-answers">
              ${answers.map(
                (answer) =>
                  html`<button
                    type="button"
                    class="btn ${STYLES[answer] ?? ""}"
                    ?disabled=${!!sending}
                    @click=${() => send(answer)}
                  >
                    ${answer}
                  </button>`,
              )}
              ${signIn && !signIn.form
                ? html`<button
                    type="button"
                    class="btn primary"
                    ?disabled=${!!sending || signIn.disabled}
                    @click=${async () => {
                      if (moved()) return;
                      if (await signIn.start()) await send(signIn.answer);
                    }}
                  >
                    ${signIn.action}
                  </button>`
                : nothing}
            </div>`}
        <div role="status">${status}</div>`,
      node,
    );
  };
  return guard(
    [agent, question.id, blocked, signIn?.constructor],
    () =>
      html`<div
        class="question-card ${question.signInTo ? "sign-in" : ""}"
        data-theme-protected=${question.signInTo
          ? "service-sign-in"
          : "question"}
        ${ref((element) => {
          if (!element) return signIn?.unwatch();
          node = element as HTMLElement;
          paint();
          signIn?.watch();
        })}
      ></div>`,
  );
}

export default ({ provide, wrap, fetch }: PluginWeb) => {
  const make = provide(control, () => undefined);
  wrap("composer.cards", (next) => (agent, view) => {
    const { questions, remote, directUrl, guest } = view;
    const blocked = remote
      ? `Answer on ${remote}’s own page: ${directUrl}`
      : guest
        ? "Only the owner can answer this."
        : "";

    const cards = repeat(
      questions,
      ({ id }) => `${agent}:${id}`,
      (question) => card(agent, question, blocked, make, fetch),
    );
    return [next(agent, view), cards];
  });
};
