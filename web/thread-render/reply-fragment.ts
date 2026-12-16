// Build inert Doc markup before applying chat link, image and code policies.
import { lexMessageMarkdown } from "../../src/shared/markdown/index.js";
import { renderMarkdown } from "../markdown-fragment.js";

export function replyFragment(text: string): DocumentFragment {
  const { fragment } = renderMarkdown(text, lexMessageMarkdown);
  for (const pre of fragment.querySelectorAll("pre[data-params]")) {
    const language = pre.getAttribute("data-params")!.trim().split(/\s+/)[0];
    pre.removeAttribute("data-params");
    if (language) pre.querySelector("code")!.className = `language-${language}`;
  }
  return fragment;
}
