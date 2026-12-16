// A failed reply's note: a refusal with Resend, or a blocked prompt with
// Remove from context; the caller owns composer and conversation actions.
// Durable omits refused turns from later model requests, and blocked prompts
// on request (src/agents/durable/refusals.ts).
import { html, nothing, type TemplateResult } from "lit";
import type { MessageEntry } from "../types.js";

const sentence = (text: string) => (/[.!?]$/.test(text) ? text : `${text}.`);

let removable: { entry: MessageEntry; remove: () => Promise<boolean> } | null =
  null;

/** The newest reply whose blocked prompt the operator may remove, if any. */
export function setRemovableReply(
  entry: MessageEntry | null,
  remove: (entry: MessageEntry) => Promise<boolean>,
): void {
  removable = entry && { entry, remove: () => remove(entry) };
}

export function refusedNoteT(
  entry: MessageEntry,
  full: string,
  resendText: (text: string) => void,
): TemplateResult {
  const text = entry.refused_text?.replace(/^\[recurse-origin: [^\]]*\]\n/, "");
  return html`<div
    class="error-note refused-note"
    data-theme-protected="reply-refusal"
    role="note"
    title=${full}
  >
    <span>${sentence(entry.error || "The provider refused this turn")}</span>
    ${text
      ? html`<button
          class="btn sm refused-resend"
          type="button"
          @click=${() => resendText(text)}
        >
          Resend
        </button>`
      : nothing}
  </div>`;
}

export function errorNoteT(entry: MessageEntry, full: string): TemplateResult {
  const reason = `${entry.error}${
    (entry.error_attempts ?? 1) > 1 ? ` (${entry.error_attempts} attempts)` : ""
  }`;
  const remove = removable?.entry === entry ? removable.remove : null;
  if (!remove)
    return html`<div
      class="error-note"
      data-theme-protected="reply-error"
      title=${full}
    >
      ${reason}
    </div>`;
  return html`<div
    class="error-note blocked-note"
    data-theme-protected="reply-error"
    title=${full}
  >
    <span>${reason}</span>
    <button
      class="btn sm blocked-remove"
      type="button"
      @click=${async (event: Event) => {
        const button = event.currentTarget as HTMLButtonElement;
        button.disabled = true;
        if (!(await remove())) button.disabled = false;
      }}
    >
      Remove from context
    </button>
  </div>`;
}
