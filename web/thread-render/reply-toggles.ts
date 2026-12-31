// Keeps the sections a reader opened or closed in a reply when that reply's
// HTML is rebuilt, as it is when a streamed reply is stored.

interface Choice {
  reply: string;
  index: number;
  /** Keeps its `open` state after it leaves the page. */
  section: HTMLDetailsElement;
}
const choices = new Map<string, Choice>();

const sections = (reply: Element) =>
  reply.querySelectorAll<HTMLDetailsElement>("details.doc-toggle");
const label = (section: HTMLDetailsElement) =>
  section.querySelector("summary")?.textContent;

/** Remember the section whose summary was clicked; keys click it too. */
export function rememberReplyToggle(target: Element): void {
  const section = target.closest("summary")?.parentElement;
  const reply = target.closest<HTMLElement>("[data-reply-key]");
  if (!reply || !section?.matches("details.doc-toggle")) return;
  const key = reply.dataset.replyKey!;
  const toggled = section as HTMLDetailsElement;
  const index = [...sections(reply)].indexOf(toggled);
  choices.set(`${index}:${key}`, { reply: key, index, section: toggled });
}

/** Call after rendering the thread. */
export function restoreReplyToggles(thread: Element): void {
  for (const choice of choices.values()) {
    if (choice.section.isConnected) continue;
    const reply = thread.querySelector(
      `[data-reply-key="${CSS.escape(choice.reply)}"]`,
    );
    const rebuilt = reply && sections(reply)[choice.index];
    if (!rebuilt || label(rebuilt) !== label(choice.section)) continue;
    rebuilt.open = choice.section.open;
    choice.section = rebuilt;
  }
}

export function forgetReplyToggles(): void {
  choices.clear();
}
