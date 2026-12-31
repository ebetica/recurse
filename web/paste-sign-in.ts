// Paste-back sign-in for MCP servers and Claude/ChatGPT subscriptions: a link
// opens the sign-in page in a new tab (a direct tap, never pop-up blocked); the
// user pastes the unreachable redirect page's address (or a code) and submits.

import type { PasteSignIn } from "../src/shared/plugin.js";

export function pasteSignInForm(options: PasteSignIn): HTMLFormElement {
  const form = document.createElement("form");
  form.className = "item paste-sign-in";
  const open = document.createElement("a");
  open.className = "btn";
  open.href = options.url;
  open.target = "_blank";
  open.rel = "noopener noreferrer";
  open.textContent = `Open ${options.name} sign-in`;
  const hint = document.createElement("p");
  hint.className = "hint";
  hint.textContent = options.redirectUrl
    ? `After approving, your browser shows an unreachable ${options.redirectUrl} page. Paste that page's full address here.`
    : `Paste the code from the ${options.name} sign-in page here.`;
  const answer = document.createElement("input");
  answer.className = "text-field";
  answer.required = true;
  answer.autocomplete = "off";
  answer.spellcheck = false;
  answer.value = options.answer ?? "";
  answer.oninput = () => options.onInput?.(answer.value);
  answer.setAttribute(
    "aria-label",
    options.redirectUrl
      ? `Address after signing in to ${options.name}`
      : "Sign-in code",
  );
  const finish = document.createElement("button");
  finish.className = "btn";
  finish.type = "submit";
  finish.textContent = "Finish sign-in";
  finish.disabled = !!options.busy;
  form.onsubmit = (event) => {
    event.preventDefault();
    options.onSubmit(answer.value.trim());
  };
  form.append(open, hint, answer, finish);
  return form;
}
